/**
 * Starlight Theia Gateway (porta 3100)
 *
 * Responsabilidades dentro do container `starlight_<wsId>_ide_app_<serviceId>` (imagem `starlight-theia`):
 * 1. Configura o terminal padrão do Theia para `/usr/local/bin/starlight-theia-shell`
 *    (que conecta diretamente à cópia do container do serviço).
 * 2. Inicia o backend do Eclipse Theia em 127.0.0.1:3000 abrindo o workdir do serviço.
 * 3. Valida o token interno `X-Starlight-Ide-Token` do proxy do painel.
 * 4. Faz proxy HTTP + WebSocket removendo o prefixo `/ide/:serviceId` para o Theia.
 * 5. Controla o ciclo de vida sob demanda: encerra após 5 minutos sem WebSockets ativos,
 *    parando também o container cópia do terminal (`starlight_<wsId>_ide_<serviceId>`).
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";

const GATEWAY_PORT = Number(process.env.IDE_PORT || "3100");
const THEIA_PORT = 3000;
const IDE_INTERNAL_TOKEN = (process.env.IDE_INTERNAL_TOKEN || "").trim();
const DOCKER_SOCKET = process.env.DOCKER_SOCKET || "/var/run/docker.sock";
const MODIFIED_SHELL_PATH = "/usr/local/bin/starlight-theia-shell";
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60 * 1000;

function parseIdleTimeoutMs() {
  const raw = Number(process.env.IDE_IDLE_TIMEOUT_MS || "");
  if (Number.isFinite(raw) && raw >= 1000) return Math.floor(raw);
  return DEFAULT_IDLE_TIMEOUT_MS;
}

const IDLE_TIMEOUT_MS = parseIdleTimeoutMs();

function loadServiceSpec() {
  try {
    const raw = (process.env.IDE_SERVICE_SPEC_JSON || "").trim();
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

const serviceSpec = loadServiceSpec();
const containerWorkDir = (serviceSpec && serviceSpec.containerWorkDir) || "/home/container";
const terminalCopyContainerName =
  serviceSpec && serviceSpec.workspaceId && serviceSpec.id
    ? `starlight_${serviceSpec.workspaceId}_ide_${serviceSpec.id}`
    : "";

function safeTokenEquals(a, b) {
  if (!a || !b) return false;
  const ha = crypto.createHash("sha256").update(a, "utf8").digest();
  const hb = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(ha, hb);
}

function isInternalAuthorized(req) {
  if (!IDE_INTERNAL_TOKEN) return true;
  const raw = req.headers["x-starlight-ide-token"];
  const token = Array.isArray(raw) ? raw[0] : raw || "";
  return safeTokenEquals(String(token), IDE_INTERNAL_TOKEN);
}

function writeTheiaTerminalSettings() {
  const settings = {
    "terminal.integrated.defaultProfile.linux": "Container do Serviço",
    "terminal.integrated.profiles.linux": {
      "Container do Serviço": {
        path: MODIFIED_SHELL_PATH,
        icon: "terminal-linux",
      },
    },
    "terminal.integrated.automationProfile.linux": {
      path: MODIFIED_SHELL_PATH,
    },
    "terminal.integrated.shell.linux": MODIFIED_SHELL_PATH,
    "terminal.integrated.shellIntegration.enabled": false,
  };

  const configDirs = [
    process.env.THEIA_CONFIG_DIR || "/home/theia/.theia-ide",
    "/home/theia/.theia",
    "/root/.theia-ide",
    "/root/.theia",
  ];

  for (const dir of configDirs) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, "settings.json");
      let merged = settings;
      if (fs.existsSync(file)) {
        try {
          const existing = JSON.parse(fs.readFileSync(file, "utf8"));
          if (existing && typeof existing === "object") {
            merged = { ...existing, ...settings };
          }
        } catch {
          // sobrescreve JSON corrompido
        }
      }
      fs.writeFileSync(file, JSON.stringify(merged, null, 2) + "\n", "utf8");
    } catch {
      // ignora diretórios não graváveis
    }
  }
}

function stopTerminalCopyContainer() {
  if (!terminalCopyContainerName) return Promise.resolve();
  return new Promise((resolve) => {
    const req = http.request(
      {
        socketPath: DOCKER_SOCKET,
        path: `/containers/${encodeURIComponent(terminalCopyContainerName)}/stop?t=3`,
        method: "POST",
        headers: { Host: "docker" },
        timeout: 5000,
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve());
      }
    );
    req.on("error", () => resolve());
    req.on("timeout", () => {
      req.destroy();
      resolve();
    });
    req.end();
  });
}

function checkTheiaReady() {
  return new Promise((resolve) => {
    const req = http.get(
      {
        hostname: "127.0.0.1",
        port: THEIA_PORT,
        path: "/",
        timeout: 1200,
      },
      (res) => {
        res.resume();
        resolve((res.statusCode || 500) < 500);
      }
    );
    req.on("error", () => resolve(false));
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
  });
}

function parseIdePrefix(rawUrl) {
  const m = /^(\/ide\/[^/?#]+)(\/.*)?$/i.exec(rawUrl || "");
  if (!m) {
    return { prefix: "", rest: rawUrl || "/", exactWithoutSlash: false };
  }
  const prefix = m[1];
  const after = rawUrl.slice(prefix.length);
  if (!after || after.startsWith("?")) {
    return { prefix, rest: "/" + after, exactWithoutSlash: true, query: after };
  }
  return { prefix, rest: after, exactWithoutSlash: false };
}

function startTheiaProcess() {
  writeTheiaTerminalSettings();
  fs.mkdirSync(containerWorkDir, { recursive: true });

  const theiaMain = "/home/theia/applications/browser/lib/backend/main.js";
  const child = spawn(
    process.execPath,
    [theiaMain, containerWorkDir, "--hostname=127.0.0.1", `--port=${THEIA_PORT}`],
    {
      cwd: "/home/theia/applications/browser",
      env: {
        ...process.env,
        SHELL: MODIFIED_SHELL_PATH,
        THEIA_SHELL: MODIFIED_SHELL_PATH,
        THEIA_CONFIG_DIR: process.env.THEIA_CONFIG_DIR || "/home/theia/.theia-ide",
        THEIA_WEBVIEW_EXTERNAL_ENDPOINT: "{{hostname}}",
      },
      stdio: ["ignore", "pipe", "pipe"],
    }
  );

  child.stdout.on("data", (d) => process.stdout.write(d));
  child.stderr.on("data", (d) => process.stderr.write(d));
  return child;
}

const theiaChild = startTheiaProcess();

let activeWsCount = 0;
let idleTimer = null;
let shuttingDown = false;

async function gracefulShutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  console.log(`[starlight-theia] Encerrando (${reason})...`);
  try {
    server.close();
  } catch {
    // ignore
  }
  try {
    if (theiaChild && !theiaChild.killed) {
      theiaChild.kill("SIGTERM");
    }
  } catch {
    // ignore
  }
  await stopTerminalCopyContainer();
  process.exit(0);
}

function reconcileIdleTimer() {
  if (shuttingDown) return;
  if (activeWsCount > 0) {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    return;
  }
  if (idleTimer) {
    clearTimeout(idleTimer);
  }
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (activeWsCount === 0) {
      void gracefulShutdown("idle timeout");
    }
  }, IDLE_TIMEOUT_MS);
  idleTimer.unref();
}

theiaChild.on("exit", (code) => {
  if (!shuttingDown) {
    console.error(`[starlight-theia] Processo Theia encerrou inesperadamente (code=${code}).`);
    void gracefulShutdown("theia exited");
  }
});

const server = http.createServer(async (req, res) => {
  const url = req.url || "/";

  if (url === "/healthz") {
    const ready = await checkTheiaReady();
    if (ready) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, role: "starlight-theia" }));
    } else {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, starting: true }));
    }
    return;
  }

  if (!isInternalAuthorized(req)) {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "Acesso direto não autorizado ao container Theia." }));
    return;
  }

  reconcileIdleTimer();

  const parsed = parseIdePrefix(url);
  if (parsed.exactWithoutSlash) {
    const location = `${parsed.prefix}/${parsed.query || ""}`;
    res.writeHead(302, { Location: location, "Cache-Control": "no-store" });
    res.end();
    return;
  }

  const headers = { ...req.headers };
  delete headers["connection"];
  delete headers["x-starlight-ide-token"];
  headers["host"] = `127.0.0.1:${THEIA_PORT}`;
  headers["origin"] = `http://127.0.0.1:${THEIA_PORT}`;

  const upstreamReq = http.request(
    {
      hostname: "127.0.0.1",
      port: THEIA_PORT,
      path: parsed.rest,
      method: req.method,
      headers,
    },
    (upstreamRes) => {
      const outHeaders = { ...upstreamRes.headers };
      delete outHeaders["transfer-encoding"];
      if (
        parsed.prefix &&
        typeof outHeaders.location === "string" &&
        outHeaders.location.startsWith("/") &&
        !outHeaders.location.startsWith(parsed.prefix + "/")
      ) {
        outHeaders.location = `${parsed.prefix}${outHeaders.location}`;
      }
      res.writeHead(upstreamRes.statusCode || 502, outHeaders);
      upstreamRes.pipe(res);
    }
  );

  upstreamReq.on("error", (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { "Content-Type": "text/plain" });
      res.end(`Theia upstream error: ${err.message}`);
    }
  });

  req.on("aborted", () => upstreamReq.destroy());
  req.pipe(upstreamReq);
});

server.on("upgrade", (req, socket, head) => {
  if (!isInternalAuthorized(req)) {
    socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }

  const parsed = parseIdePrefix(req.url || "/");
  activeWsCount++;
  reconcileIdleTimer();

  let released = false;
  const releaseWs = () => {
    if (released) return;
    released = true;
    activeWsCount = Math.max(0, activeWsCount - 1);
    reconcileIdleTimer();
  };

  const upstream = net.connect(THEIA_PORT, "127.0.0.1", () => {
    const lines = [`${req.method || "GET"} ${parsed.rest} HTTP/1.1`];
    const rawHeaders = req.rawHeaders || [];
    for (let i = 0; i < rawHeaders.length; i += 2) {
      const name = rawHeaders[i];
      const value = rawHeaders[i + 1];
      const lower = name.toLowerCase();
      if (
        lower === "host" ||
        lower === "origin" ||
        lower === "x-starlight-ide-token" ||
        lower === "x-starlight-ide-user"
      ) {
        continue;
      }
      lines.push(`${name}: ${value}`);
    }
    lines.push(`Host: 127.0.0.1:${THEIA_PORT}`);
    lines.push(`Origin: http://127.0.0.1:${THEIA_PORT}`);
    lines.push("", "");

    upstream.write(lines.join("\r\n"));
    if (head && head.length > 0) {
      upstream.write(head);
    }

    upstream.pipe(socket);
    socket.pipe(upstream);
  });

  upstream.on("error", () => {
    releaseWs();
    try {
      socket.destroy();
    } catch {
      // ignore
    }
  });
  socket.on("error", () => {
    releaseWs();
    upstream.destroy();
  });
  socket.on("close", () => {
    releaseWs();
    upstream.destroy();
  });
  upstream.on("close", () => {
    releaseWs();
    socket.destroy();
  });
});

process.on("SIGTERM", () => void gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => void gracefulShutdown("SIGINT"));

server.listen(GATEWAY_PORT, "0.0.0.0", () => {
  console.log(
    `[starlight-theia] Gateway escutando em 0.0.0.0:${GATEWAY_PORT} -> Theia 127.0.0.1:${THEIA_PORT} (workdir: ${containerWorkDir})`
  );
  reconcileIdleTimer();
});
