import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { PassThrough, type Duplex } from "node:stream";
import { getAppServiceContainerSpecByServiceId } from "./appServices";
import { ROOT_DIR } from "./config";
import {
  ensureIdeShellContainer,
  notifyExternalIdeActivityChanged,
  setExternalIdeActivityCounter,
  touchIdeSessionActivity,
} from "./ideTerminal";
import { registerShutdownHook } from "./processManager";
import { docker } from "./workspaces";

export const IDE_SOCKETS_ROOT_DIR = path.join(ROOT_DIR, "data", "ide-sockets");
export const CONTAINER_TERMINAL_BRIDGE_DIR = "/run/starlight-terminal";
export const CONTAINER_TERMINAL_BRIDGE_SOCK = `${CONTAINER_TERMINAL_BRIDGE_DIR}/bridge.sock`;

const MAX_LINE_BYTES = 1024 * 1024; // 1 MiB por frame NDJSON
const OPEN_HANDSHAKE_TIMEOUT_MS = 10_000;

interface BridgeServerEntry {
  serviceId: string;
  hostSocketDir: string;
  hostSocketPath: string;
  token: string;
  server: net.Server;
  activeSockets: Set<net.Socket>;
}

const bridgesByService = new Map<string, BridgeServerEntry>();

function safeTokenEquals(a: string, b: string): boolean {
  if (!a || !b) return false;
  const ha = crypto.createHash("sha256").update(a, "utf8").digest();
  const hb = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(ha, hb);
}

function sendFrame(socket: net.Socket, payload: Record<string, unknown>): void {
  if (socket.destroyed || !socket.writable) return;
  try {
    socket.write(JSON.stringify(payload) + "\n", "utf8");
  } catch {
    // ignore
  }
}

function resolveSafeBridgeCwd(rawCwd: unknown, containerWorkDir: string): string {
  const normRoot = path.posix
    .normalize(containerWorkDir || "/home/container")
    .replace(/\/+$/, "") || "/";
  if (typeof rawCwd !== "string" || !rawCwd.trim() || rawCwd.includes("\0")) {
    return normRoot;
  }
  const normCwd = path.posix.normalize(rawCwd.trim()).replace(/\/+$/, "") || "/";
  if (normCwd === normRoot || normCwd.startsWith(normRoot + "/")) {
    return normCwd;
  }
  return normRoot;
}

function buildSafeShellCmd(rawCommand: unknown): string[] {
  if (typeof rawCommand === "string") {
    return ["/bin/sh", "-c", rawCommand];
  }
  return [
    "/bin/sh",
    "-c",
    "if [ -x /bin/bash ]; then exec /bin/bash -i; elif command -v bash >/dev/null 2>&1; then exec bash -i; else exec /bin/sh -i; fi",
  ];
}

function sanitizeTermValue(raw: unknown): string {
  if (typeof raw !== "string") return "xterm-256color";
  const cleaned = raw.trim().slice(0, 64);
  return /^[a-zA-Z0-9._+-]+$/.test(cleaned) ? cleaned : "xterm-256color";
}

function handleBridgeClient(entry: BridgeServerEntry, socket: net.Socket): void {
  entry.activeSockets.add(socket);
  let closed = false;
  let opened = false;
  let isTty = true;
  let execInstance: any = null;
  let execStream: Duplex | null = null;
  let lineBuf = "";

  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearTimeout(handshakeTimer);
    entry.activeSockets.delete(socket);
    if (execStream) {
      try {
        execStream.destroy();
      } catch {
        // ignore
      }
      execStream = null;
    }
    if (!socket.destroyed) {
      try {
        socket.end();
      } catch {
        // ignore
      }
    }
    notifyExternalIdeActivityChanged(entry.serviceId);
  };

  const handshakeTimer = setTimeout(() => {
    if (!opened && !closed) {
      sendFrame(socket, { type: "error", message: "Timeout aguardando handshake do terminal." });
      cleanup();
    }
  }, OPEN_HANDSHAKE_TIMEOUT_MS);
  handshakeTimer.unref();

  const processMessage = async (msg: any) => {
    if (closed || !msg || typeof msg !== "object") return;

    if (!opened) {
      if (msg.type !== "open") {
        sendFrame(socket, { type: "error", message: "Frame inicial deve ser 'open'." });
        cleanup();
        return;
      }

      const providedToken = typeof msg.token === "string" ? msg.token : "";
      if (!safeTokenEquals(providedToken, entry.token)) {
        sendFrame(socket, { type: "error", message: "Token do terminal bridge inválido." });
        cleanup();
        return;
      }

      opened = true;
      clearTimeout(handshakeTimer);
      touchIdeSessionActivity(entry.serviceId);
      notifyExternalIdeActivityChanged(entry.serviceId);

      isTty = Boolean(msg.tty);
      const cols = Math.max(10, Math.min(400, Number(msg.cols) || 80));
      const rows = Math.max(4, Math.min(200, Number(msg.rows) || 24));
      const term = sanitizeTermValue(msg.term);
      const cmd = buildSafeShellCmd(typeof msg.command === "string" ? msg.command : undefined);

      try {
        const spec = getAppServiceContainerSpecByServiceId(entry.serviceId);
        const containerInfo = await ensureIdeShellContainer(entry.serviceId);
        if (closed) return;

        const targetWorkDir = resolveSafeBridgeCwd(msg.cwd, spec.containerWorkDir);
        const container = docker.getContainer(containerInfo.containerName);

        const execEnv = [`TERM=${term}`, "COLORTERM=truecolor"];
        if (isTty) {
          execEnv.push(`COLUMNS=${cols}`, `LINES=${rows}`);
        }

        const exec = await container.exec({
          Cmd: cmd,
          AttachStdin: true,
          AttachStdout: true,
          AttachStderr: true,
          Tty: isTty,
          WorkingDir: targetWorkDir,
          Env: execEnv,
        });

        if (closed) return;
        execInstance = exec;

        const stream: Duplex = await exec.start({
          hijack: true,
          stdin: true,
          Tty: isTty,
        });

        if (closed) {
          try {
            stream.destroy();
          } catch {
            // ignore
          }
          return;
        }

        execStream = stream;

        if (isTty) {
          await exec.resize({ w: cols, h: rows }).catch(() => {});
        }

        sendFrame(socket, { type: "ready" });

        if (isTty) {
          stream.on("data", (chunk: Buffer) => {
            if (closed || !chunk.length) return;
            touchIdeSessionActivity(entry.serviceId);
            sendFrame(socket, { type: "stdout", data: chunk.toString("base64") });
          });
        } else {
          const stdoutPass = new PassThrough();
          const stderrPass = new PassThrough();
          docker.modem.demuxStream(stream, stdoutPass, stderrPass);

          stdoutPass.on("data", (chunk: Buffer) => {
            if (closed || !chunk.length) return;
            touchIdeSessionActivity(entry.serviceId);
            sendFrame(socket, { type: "stdout", data: chunk.toString("base64") });
          });
          stderrPass.on("data", (chunk: Buffer) => {
            if (closed || !chunk.length) return;
            touchIdeSessionActivity(entry.serviceId);
            sendFrame(socket, { type: "stderr", data: chunk.toString("base64") });
          });
        }

        const finishExec = async () => {
          if (closed) return;
          let exitCode = 0;
          try {
            const inspectData = await exec.inspect();
            if (typeof inspectData?.ExitCode === "number") {
              exitCode = inspectData.ExitCode;
            }
          } catch {
            // ignore
          }
          sendFrame(socket, { type: "exit", code: exitCode });
          cleanup();
        };

        stream.once("end", () => void finishExec());
        stream.once("close", () => void finishExec());
        stream.once("error", (err: any) => {
          if (!closed) {
            sendFrame(socket, {
              type: "error",
              message: err?.message || "Erro na stream do terminal.",
            });
            cleanup();
          }
        });
      } catch (err: any) {
        if (!closed) {
          sendFrame(socket, {
            type: "error",
            message: err?.message || "Falha ao abrir terminal no container do serviço.",
          });
          cleanup();
        }
      }
      return;
    }

    // Já autenticado e aberto: aceita apenas escrita (input), resize e eof
    if (msg.type === "input" && typeof msg.data === "string") {
      if (execStream && !closed) {
        touchIdeSessionActivity(entry.serviceId);
        try {
          const buf = Buffer.from(msg.data, "base64");
          if (buf.length > 0) {
            execStream.write(buf);
          }
        } catch {
          // ignore
        }
      }
      return;
    }

    if (msg.type === "resize" && isTty && execInstance && !closed) {
      const cols = Math.max(10, Math.min(400, Number(msg.cols) || 80));
      const rows = Math.max(4, Math.min(200, Number(msg.rows) || 24));
      execInstance.resize({ w: cols, h: rows }).catch(() => {});
      return;
    }

    if (msg.type === "eof" && !isTty && execStream && !closed) {
      try {
        execStream.end();
      } catch {
        // ignore
      }
    }
  };

  socket.on("data", (chunk: Buffer) => {
    if (closed) return;
    lineBuf += chunk.toString("utf8");
    if (lineBuf.length > MAX_LINE_BYTES) {
      sendFrame(socket, { type: "error", message: "Frame excede limite permitido." });
      cleanup();
      return;
    }
    let nlIdx: number;
    while ((nlIdx = lineBuf.indexOf("\n")) !== -1) {
      const line = lineBuf.slice(0, nlIdx).trim();
      lineBuf = lineBuf.slice(nlIdx + 1);
      if (!line) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        sendFrame(socket, { type: "error", message: "Frame JSON inválido." });
        cleanup();
        return;
      }
      void processMessage(parsed);
    }
  });

  socket.on("error", () => cleanup());
  socket.on("close", () => cleanup());
}

setExternalIdeActivityCounter((serviceId: string) => {
  const entry = bridgesByService.get(serviceId);
  return entry ? entry.activeSockets.size : 0;
});

/**
 * Garante um servidor Unix domain socket dedicado no PAINEL para o serviço `serviceId`,
 * permitindo que o container isolado da IDE (ex.: Theia) envie/receba apenas I/O de terminal
 * sem ter acesso ao `/var/run/docker.sock`.
 */
export async function ensureIdeTerminalBridge(
  serviceId: string,
  preferredToken?: string
): Promise<{
  hostSocketDir: string;
  hostSocketPath: string;
  containerSocketDir: string;
  containerSocketPath: string;
  token: string;
}> {
  const existing = bridgesByService.get(serviceId);
  if (existing && existing.server.listening && fs.existsSync(existing.hostSocketPath)) {
    if (!preferredToken || safeTokenEquals(preferredToken, existing.token)) {
      return {
        hostSocketDir: existing.hostSocketDir,
        hostSocketPath: existing.hostSocketPath,
        containerSocketDir: CONTAINER_TERMINAL_BRIDGE_DIR,
        containerSocketPath: CONTAINER_TERMINAL_BRIDGE_SOCK,
        token: existing.token,
      };
    }
    await closeIdeTerminalBridge(serviceId);
  }

  const safeId = serviceId.replace(/[^a-zA-Z0-9_-]/g, "");
  if (!safeId) {
    throw new Error("serviceId inválido para terminal bridge.");
  }

  const hostSocketDir = path.join(IDE_SOCKETS_ROOT_DIR, safeId);
  const hostSocketPath = path.join(hostSocketDir, "bridge.sock");

  await fsp.mkdir(IDE_SOCKETS_ROOT_DIR, { recursive: true, mode: 0o755 });
  await fsp.mkdir(hostSocketDir, { recursive: true, mode: 0o755 });
  await fsp.chmod(hostSocketDir, 0o755).catch(() => {});
  await fsp.unlink(hostSocketPath).catch(() => {});

  const token =
    preferredToken && /^[a-f0-9]{64}$/i.test(preferredToken)
      ? preferredToken
      : crypto.randomBytes(32).toString("hex");

  const entry: BridgeServerEntry = {
    serviceId,
    hostSocketDir,
    hostSocketPath,
    token,
    server: null as unknown as net.Server,
    activeSockets: new Set<net.Socket>(),
  };

  const server = net.createServer((socket) => {
    handleBridgeClient(entry, socket);
  });
  entry.server = server;

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    server.once("error", onError);
    server.listen(hostSocketPath, () => {
      server.off("error", onError);
      resolve();
    });
  });

  // Permite conexão do usuário não-root `theia` dentro do container (a segurança é garantida
  // pelo bind-mount exclusivo por serviço + token aleatório de 256 bits)
  await fsp.chmod(hostSocketPath, 0o666).catch(() => {});

  bridgesByService.set(serviceId, entry);

  return {
    hostSocketDir,
    hostSocketPath,
    containerSocketDir: CONTAINER_TERMINAL_BRIDGE_DIR,
    containerSocketPath: CONTAINER_TERMINAL_BRIDGE_SOCK,
    token,
  };
}

export async function closeIdeTerminalBridge(serviceId: string): Promise<void> {
  const entry = bridgesByService.get(serviceId);
  if (!entry) return;
  bridgesByService.delete(serviceId);

  for (const sock of entry.activeSockets) {
    try {
      sock.destroy();
    } catch {
      // ignore
    }
  }
  entry.activeSockets.clear();

  await new Promise<void>((resolve) => {
    try {
      entry.server.close(() => resolve());
    } catch {
      resolve();
    }
    setTimeout(resolve, 300).unref();
  });

  await fsp.unlink(entry.hostSocketPath).catch(() => {});
  await fsp.rmdir(entry.hostSocketDir).catch(() => {});
}

export async function closeAllIdeTerminalBridges(): Promise<void> {
  const ids = Array.from(bridgesByService.keys());
  await Promise.all(ids.map((id) => closeIdeTerminalBridge(id).catch(() => {})));
}

registerShutdownHook(async () => {
  await closeAllIdeTerminalBridges();
});
