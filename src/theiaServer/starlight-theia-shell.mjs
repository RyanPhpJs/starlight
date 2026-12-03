#!/usr/bin/env node
/**
 * Starlight Theia Modified Terminal Shell (sem acesso a docker.sock)
 *
 * Executado pelo PTY integrado do Eclipse Theia (THEIA_SHELL / SHELL / defaultProfile).
 * Conecta exclusivamente ao Unix domain socket dedicado gerenciado pelo PAINEL
 * (`/run/starlight-terminal/bridge.sock`), que cria/anexa ao container cópia do serviço
 * e repassa apenas leitura/escrita/resize de terminal.
 */
import net from "node:net";
import path from "node:path";

const BRIDGE_SOCK =
  process.env.IDE_TERMINAL_BRIDGE_SOCK || "/run/starlight-terminal/bridge.sock";
const BRIDGE_TOKEN = (process.env.IDE_TERMINAL_BRIDGE_TOKEN || "").trim();

function loadContainerWorkDir() {
  try {
    const raw = (process.env.IDE_SERVICE_SPEC_JSON || "").trim();
    if (!raw) return "/home/container";
    const spec = JSON.parse(raw);
    return (spec && spec.containerWorkDir) || "/home/container";
  } catch {
    return "/home/container";
  }
}

function parseShellCommand(argv) {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-c" || arg === "-lc" || arg === "-ic" || arg === "-cl" || arg === "-ci") {
      if (i + 1 < argv.length) {
        return argv[i + 1];
      }
      return "";
    }
  }
  return undefined;
}

function resolveTargetWorkDir(containerWorkDir) {
  const cwd = process.cwd();
  const normRoot = path.posix.normalize(containerWorkDir || "/home/container").replace(/\/+$/, "");
  const normCwd = path.posix.normalize(cwd).replace(/\/+$/, "");
  if (normCwd === normRoot || normCwd.startsWith(normRoot + "/")) {
    return normCwd;
  }
  return normRoot;
}

function sendFrame(socket, payload) {
  if (socket.destroyed || !socket.writable) return;
  try {
    socket.write(JSON.stringify(payload) + "\n", "utf8");
  } catch {
    // ignore
  }
}

async function main() {
  if (!BRIDGE_TOKEN) {
    throw new Error("IDE_TERMINAL_BRIDGE_TOKEN não configurado.");
  }

  const containerWorkDir = loadContainerWorkDir();
  const targetWorkDir = resolveTargetWorkDir(containerWorkDir);
  const command = parseShellCommand(process.argv.slice(2));
  const isTty = Boolean(process.stdout.isTTY && process.stdin.isTTY);
  const cols = Number(process.stdout.columns || process.env.COLUMNS || 80);
  const rows = Number(process.stdout.rows || process.env.LINES || 24);

  const socket = await new Promise((resolve, reject) => {
    const sock = net.connect(BRIDGE_SOCK, () => {
      sock.off("error", onConnectErr);
      resolve(sock);
    });
    const onConnectErr = (err) => reject(err);
    sock.once("error", onConnectErr);
  });

  if (isTty && typeof process.stdin.setRawMode === "function") {
    try {
      process.stdin.setRawMode(true);
    } catch {
      // ignore
    }
  }
  process.stdin.resume();

  let exitCode = 0;
  let lineBuf = "";
  let cleanedUp = false;

  const onStdinData = (chunk) => {
    if (!chunk || chunk.length === 0) return;
    sendFrame(socket, {
      type: "input",
      data: Buffer.from(chunk).toString("base64"),
    });
  };

  const onStdinEnd = () => {
    if (!isTty) {
      sendFrame(socket, { type: "eof" });
    }
  };

  const onResize = () => {
    const nextCols = Number(process.stdout.columns || process.env.COLUMNS || 80);
    const nextRows = Number(process.stdout.rows || process.env.LINES || 24);
    if (nextCols > 0 && nextRows > 0) {
      sendFrame(socket, { type: "resize", cols: nextCols, rows: nextRows });
    }
  };

  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    process.stdin.off("data", onStdinData);
    process.stdin.off("end", onStdinEnd);
    process.stdout.off("resize", onResize);
    process.off("SIGWINCH", onResize);
    if (isTty && typeof process.stdin.setRawMode === "function") {
      try {
        process.stdin.setRawMode(false);
      } catch {
        // ignore
      }
    }
    try {
      process.stdin.pause();
    } catch {
      // ignore
    }
  };

  process.stdin.on("data", onStdinData);
  process.stdin.on("end", onStdinEnd);
  if (isTty) {
    process.stdout.on("resize", onResize);
    process.on("SIGWINCH", onResize);
  }

  sendFrame(socket, {
    type: "open",
    token: BRIDGE_TOKEN,
    cwd: targetWorkDir,
    cols,
    rows,
    tty: isTty,
    term: process.env.TERM || "xterm-256color",
    ...(command !== undefined ? { command } : {}),
  });

  await new Promise((resolve) => {
    const finish = () => {
      cleanup();
      resolve();
    };

    socket.on("data", (chunk) => {
      lineBuf += chunk.toString("utf8");
      let nlIdx;
      while ((nlIdx = lineBuf.indexOf("\n")) !== -1) {
        const line = lineBuf.slice(0, nlIdx).trim();
        lineBuf = lineBuf.slice(nlIdx + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.type === "stdout" && typeof msg.data === "string") {
          process.stdout.write(Buffer.from(msg.data, "base64"));
        } else if (msg.type === "stderr" && typeof msg.data === "string") {
          process.stderr.write(Buffer.from(msg.data, "base64"));
        } else if (msg.type === "exit") {
          exitCode = typeof msg.code === "number" ? msg.code : 0;
          socket.end();
          finish();
          return;
        } else if (msg.type === "error") {
          process.stderr.write(
            `[starlight-theia-shell] ${msg.message || "Erro no terminal bridge."}\n`
          );
          exitCode = 1;
          socket.end();
          finish();
          return;
        }
      }
    });

    socket.once("close", finish);
    socket.once("end", finish);
    socket.once("error", () => {
      exitCode = 1;
      finish();
    });
  });

  process.exit(exitCode);
}

main().catch((err) => {
  process.stderr.write(
    `[starlight-theia-shell] Erro ao conectar no terminal mediado pelo painel: ${err?.message || err}\n`
  );
  process.exit(1);
});
