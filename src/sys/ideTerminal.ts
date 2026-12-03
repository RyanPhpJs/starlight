import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import type http from "node:http";
import type { IncomingMessage } from "node:http";
import type https from "node:https";
import path from "node:path";
import type { Duplex } from "node:stream";
import type { RequestHandler } from "express";
import { WebSocket, WebSocketServer } from "ws";
import {
  getAppServiceContainerSpecByServiceId,
  type AppServiceContainerSpec,
} from "./appServices";
import { ROOT_DIR } from "./config";
import { resolveSafeServicePath } from "./fileManager";
import {
  getActiveLspSessionCount,
  setIdeContainerEnsurer,
  setLspActivityListener,
  setLspConnectionChangeListener,
  terminateLspProcessesForService,
} from "./lspManager";
import { registerShutdownHook } from "./processManager";
import { docker, DOCKER_SOCKET_PATH } from "./workspaces";
import { validateWebSocketOrigin } from "./wsOrigin";

export const DEFAULT_IDE_IDLE_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutos

let currentIdleTimeoutMs = (() => {
  const envMs = Number(process.env.IDE_IDLE_TIMEOUT_MS || "0");
  return Number.isFinite(envMs) && envMs >= 500 ? envMs : DEFAULT_IDE_IDLE_TIMEOUT_MS;
})();

let ideIdleSelfShutdownHook: ((serviceId: string) => void | Promise<void>) | null = null;

export function setIdeIdleSelfShutdownHook(
  hook: ((serviceId: string) => void | Promise<void>) | null
): void {
  ideIdleSelfShutdownHook = hook;
}

export function getIdeIdleTimeoutMs(): number {
  return currentIdleTimeoutMs;
}

/** Permite ajustar o timeout em testes automatizados. */
export function setIdeIdleTimeoutMs(ms: number): void {
  if (Number.isFinite(ms) && ms >= 500) {
    currentIdleTimeoutMs = ms;
  }
}

export function ideShellContainerName(workspaceId: string, serviceId: string): string {
  return `starlight_${workspaceId}_ide_${serviceId}`;
}

export function getIdeLspReadOnlyBinds(workspaceLspDir: string): string[] {
  const binds: string[] = [];

  // LSPs instalados por padrão: data/lsp -> /opt/starlight-lsp/default:ro
  const defaultLspDir =
    process.env.IDE_HOST_DEFAULT_LSP_DIR?.trim() || path.join(ROOT_DIR, "data", "lsp");
  if (fs.existsSync(defaultLspDir)) {
    binds.push(`${defaultLspDir}:/opt/starlight-lsp/default:ro`);
  }

  // LSPs instalados pela IDE neste workspace: workspaces/[workspaceId]/lsp -> /opt/starlight-lsp/workspace:ro
  if (workspaceLspDir && fs.existsSync(workspaceLspDir)) {
    binds.push(`${workspaceLspDir}:/opt/starlight-lsp/workspace:ro`);
  }

  // Fallback read-only do binário node (apenas se estivermos no host ou se IDE_HOST_NODE_PATH for informado)
  const hostNodePath =
    process.env.IDE_HOST_NODE_PATH?.trim() ||
    (process.env.IDE_RUNNING_IN_CONTAINER === "1" ? "" : process.execPath);
  if (hostNodePath && fs.existsSync(hostNodePath)) {
    binds.push(`${hostNodePath}:/opt/starlight-lsp/bin/node:ro`);
  }

  return binds;
}

function computeIdeConfigHash(spec: AppServiceContainerSpec, lspBinds: string[]): string {
  const payload = {
    image: spec.image,
    workDir: spec.workDir,
    containerWorkDir: spec.containerWorkDir,
    env: spec.env,
    networkName: spec.networkName,
    lspBinds,
    lspMountVersion: 3,
  };
  return crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 16);
}

async function inspectContainerOptional(name: string): Promise<any | null> {
  try {
    return await docker.getContainer(name).inspect();
  } catch (err: any) {
    if (err?.statusCode === 404) return null;
    throw err;
  }
}

async function ensureImageAvailableViaDockerode(imageRef: string): Promise<void> {
  try {
    await docker.getImage(imageRef).inspect();
    return;
  } catch (err: any) {
    if (err?.statusCode !== 404) throw err;
  }

  await new Promise<void>((resolve, reject) => {
    docker.pull(imageRef, (pullErr: any, stream: any) => {
      if (pullErr) {
        reject(pullErr);
        return;
      }
      docker.modem.followProgress(stream, (doneErr: any) => {
        if (doneErr) reject(doneErr);
        else resolve();
      });
    });
  });
}

async function networkExists(networkName: string): Promise<boolean> {
  if (!networkName) return false;
  try {
    await docker.getNetwork(networkName).inspect();
    return true;
  } catch {
    return false;
  }
}

// ===========================================================
// Gerenciamento de Sessão / Heartbeat (timeout de 5 minutos)
// ===========================================================

interface IdeSessionState {
  serviceId: string;
  workspaceId: string;
  containerName: string;
  lastActivityAt: number;
  timer: NodeJS.Timeout | null;
}

interface ActiveTerminalSession {
  serviceId: string;
  ws: WebSocket;
  close: (reason?: string) => void;
}

const ideSessions = new Map<string, IdeSessionState>();
const activeTerminalsByService = new Map<string, Set<ActiveTerminalSession>>();
const ensuringContainers = new Map<string, Promise<IdeShellContainerInfo>>();

// Watchdog destacado que sobrevive a SIGKILL (kill -9) no processo do painel
// e desliga automaticamente os containers da IDE via socket Docker
const WATCHDOG_SCRIPT_PATH = path.join(ROOT_DIR, "scripts", "ide-watchdog.mjs");
let watchdogProc: ChildProcess | null = null;
const watchedIdeContainers = new Set<string>();

function ensureIdeWatchdog(): ChildProcess | null {
  if (watchdogProc && !watchdogProc.killed && watchdogProc.exitCode === null) {
    return watchdogProc;
  }
  if (!fs.existsSync(WATCHDOG_SCRIPT_PATH)) return null;

  const dockerSocket = DOCKER_SOCKET_PATH;
  const child = spawn(
    process.execPath,
    [WATCHDOG_SCRIPT_PATH, String(process.pid), dockerSocket],
    {
      detached: true,
      stdio: ["pipe", "ignore", "ignore"],
      env: { ...process.env },
    }
  );
  child.unref();

  child.once("exit", () => {
    if (watchdogProc === child) {
      watchdogProc = null;
    }
  });
  child.once("error", () => {
    if (watchdogProc === child) {
      watchdogProc = null;
    }
  });

  watchdogProc = child;

  // Reenvia containers já vigiados caso o watchdog tenha sido reiniciado
  for (const name of watchedIdeContainers) {
    try {
      child.stdin?.write(`WATCH ${name}\n`);
    } catch {
      // ignora
    }
  }

  return child;
}

function watchdogWatchContainer(containerName: string): void {
  watchedIdeContainers.add(containerName);
  const wd = ensureIdeWatchdog();
  if (wd?.stdin?.writable) {
    try {
      wd.stdin.write(`WATCH ${containerName}\n`);
    } catch {
      // ignora
    }
  }
}

function watchdogUnwatchContainer(containerName: string): void {
  watchedIdeContainers.delete(containerName);
  if (watchdogProc?.stdin?.writable) {
    try {
      watchdogProc.stdin.write(`UNWATCH ${containerName}\n`);
    } catch {
      // ignora
    }
  }
}

function disarmIdeWatchdog(): void {
  watchedIdeContainers.clear();
  if (watchdogProc?.stdin?.writable) {
    try {
      watchdogProc.stdin.write("DISARM\n");
      watchdogProc.stdin.end();
    } catch {
      // ignora
    }
  }
  watchdogProc = null;
}

export interface IdeShellContainerInfo {
  containerName: string;
  containerId: string;
  image: string;
  containerWorkDir: string;
  running: boolean;
}

const activeSessionWsByService = new Map<string, Set<WebSocket>>();
let externalWsCountProvider: ((serviceId: string) => number) | null = null;
let externalIdleCleanupHook: ((serviceId: string) => void) | null = null;
let externalActivityCounter: ((serviceId: string) => number) | null = null;

export function registerIdeExternalWsHooks(hooks: {
  getActiveCount: (serviceId: string) => number;
  onIdleTerminate: (serviceId: string) => void;
}): void {
  externalWsCountProvider = hooks.getActiveCount;
  externalIdleCleanupHook = hooks.onIdleTerminate;
}

export function setExternalIdeActivityCounter(
  counter: ((serviceId: string) => number) | null
): void {
  externalActivityCounter = counter;
}

export function notifyExternalIdeActivityChanged(serviceId: string): void {
  const session = ensureIdeSessionRecord(serviceId);
  if (!session) return;
  session.lastActivityAt = Date.now();
  if (getActiveIdeWebSocketCount(serviceId) > 0) {
    if (session.timer) {
      clearTimeout(session.timer);
      session.timer = null;
    }
  } else {
    scheduleIdleTimer(session);
  }
}

export function getActiveIdeWebSocketCount(serviceId: string): number {
  const termCount = activeTerminalsByService.get(serviceId)?.size || 0;
  const sessionCount = activeSessionWsByService.get(serviceId)?.size || 0;
  const lspCount = getActiveLspSessionCount(serviceId);
  const extCount = externalWsCountProvider ? externalWsCountProvider(serviceId) : 0;
  const bridgeCount = externalActivityCounter ? externalActivityCounter(serviceId) : 0;
  return termCount + sessionCount + lspCount + extCount + bridgeCount;
}

function closeAllPresenceSessionsForService(serviceId: string, reason?: string): number {
  const set = activeSessionWsByService.get(serviceId);
  if (!set || set.size === 0) return 0;
  let count = 0;
  for (const ws of Array.from(set)) {
    count++;
    try {
      ws.close(1000, reason || "IDE session closed");
    } catch {
      try {
        ws.terminate();
      } catch {
        // ignora
      }
    }
  }
  activeSessionWsByService.delete(serviceId);
  return count;
}

function closeAllTerminalSessionsForService(serviceId: string, reason?: string): number {
  const set = activeTerminalsByService.get(serviceId);
  if (!set || set.size === 0) return 0;

  let count = 0;
  for (const session of Array.from(set)) {
    count++;
    session.close(reason);
  }
  activeTerminalsByService.delete(serviceId);
  return count;
}

export async function stopIdeShellContainer(serviceId: string): Promise<boolean> {
  // Containers isolados da IDE não montam docker.sock; o desligamento do container shell é feito pelo painel.
  if (process.env.IDE_RUNNING_IN_CONTAINER === "1") {
    return false;
  }

  let containerName: string | null = null;
  const existingState = ideSessions.get(serviceId);
  if (existingState) {
    containerName = existingState.containerName;
  } else {
    try {
      const spec = getAppServiceContainerSpecByServiceId(serviceId);
      containerName = ideShellContainerName(spec.workspaceId, spec.id);
    } catch {
      return false;
    }
  }

  if (!containerName) return false;

  const info = await inspectContainerOptional(containerName).catch(() => null);
  if (!info || !info.State?.Running) {
    return false;
  }

  try {
    await docker.getContainer(containerName).stop({ t: 2 });
    watchdogUnwatchContainer(containerName);
    return true;
  } catch (err: any) {
    watchdogUnwatchContainer(containerName);
    if (err?.statusCode === 304 || err?.statusCode === 404) {
      return false;
    }
    return false;
  }
}

async function handleIdeSessionIdleExpired(serviceId: string): Promise<void> {
  const session = ideSessions.get(serviceId);
  if (!session) return;

  // Se houver qualquer WebSocket conectado (LSP, Terminal ou Sessão da IDE), nunca encerra!
  if (getActiveIdeWebSocketCount(serviceId) > 0) {
    if (session.timer) {
      clearTimeout(session.timer);
      session.timer = null;
    }
    return;
  }

  const idleForMs = Date.now() - session.lastActivityAt;
  if (idleForMs + 200 < currentIdleTimeoutMs) {
    // Atividade chegou quase junto do disparo; reagenda
    scheduleIdleTimer(session);
    return;
  }

  if (session.timer) {
    clearTimeout(session.timer);
    session.timer = null;
  }
  ideSessions.delete(serviceId);

  console.log(
    `[ide] Sessão ${serviceId} ficou offline por ${Math.round(currentIdleTimeoutMs / 1000)}s sem nenhuma conexão WebSocket. Finalizando subprocessos LSP e desligando container ${session.containerName}...`
  );

  // 1. Encerra todas as sessões de terminal ativas desse serviço
  closeAllTerminalSessionsForService(serviceId, "IDE offline por 5 minutos");

  // 2. Encerra todos os subprocessos LSP vinculados a esse serviço
  terminateLspProcessesForService(serviceId);

  // 2b. Encerra agentes ACP vinculados a esse serviço
  if (externalIdleCleanupHook) {
    try {
      externalIdleCleanupHook(serviceId);
    } catch {
      // ignora
    }
  }

  // 3. Desliga o container do terminal da IDE via dockerode
  await stopIdeShellContainer(serviceId);

  // 4. Quando rodando dentro do container dedicado starlight-ide, encerra o próprio servidor IDE
  if (ideIdleSelfShutdownHook) {
    try {
      await ideIdleSelfShutdownHook(serviceId);
    } catch {
      // ignora
    }
  }
}

function scheduleIdleTimer(session: IdeSessionState): void {
  if (session.timer) {
    clearTimeout(session.timer);
    session.timer = null;
  }
  // Não arma timer de desligamento enquanto houver WebSocket conectado
  if (getActiveIdeWebSocketCount(session.serviceId) > 0) {
    return;
  }
  const timer = setTimeout(() => {
    void handleIdeSessionIdleExpired(session.serviceId);
  }, currentIdleTimeoutMs);
  timer.unref();
  session.timer = timer;
}

function ensureIdeSessionRecord(serviceId: string): IdeSessionState | null {
  let session = ideSessions.get(serviceId);
  if (!session) {
    try {
      const spec = getAppServiceContainerSpecByServiceId(serviceId);
      session = {
        serviceId: spec.id,
        workspaceId: spec.workspaceId,
        containerName: ideShellContainerName(spec.workspaceId, spec.id),
        lastActivityAt: Date.now(),
        timer: null,
      };
      ideSessions.set(spec.id, session);
    } catch {
      return null;
    }
  }
  return session;
}

export function reconcileIdeIdleTimer(serviceId: string): void {
  const activeWs = getActiveIdeWebSocketCount(serviceId);
  const session = ideSessions.get(serviceId) || (activeWs > 0 ? ensureIdeSessionRecord(serviceId) : null);
  if (!session) return;

  session.lastActivityAt = Date.now();
  if (activeWs > 0) {
    // Há conexão WebSocket ativa: cancela qualquer timer de desligamento
    if (session.timer) {
      clearTimeout(session.timer);
      session.timer = null;
    }
  } else {
    // Sem nenhuma conexão WebSocket: inicia contagem de 5 minutos offline
    scheduleIdleTimer(session);
  }
}

export function touchIdeSessionActivity(serviceId: string): {
  serviceId: string;
  containerName: string;
  lastActivityAt: number;
  idleTimeoutMs: number;
} {
  let session = ideSessions.get(serviceId);
  if (!session) {
    const spec = getAppServiceContainerSpecByServiceId(serviceId);
    session = {
      serviceId: spec.id,
      workspaceId: spec.workspaceId,
      containerName: ideShellContainerName(spec.workspaceId, spec.id),
      lastActivityAt: Date.now(),
      timer: null,
    };
    ideSessions.set(spec.id, session);
  } else {
    session.lastActivityAt = Date.now();
  }

  if (getActiveIdeWebSocketCount(session.serviceId) > 0) {
    if (session.timer) {
      clearTimeout(session.timer);
      session.timer = null;
    }
  } else {
    scheduleIdleTimer(session);
  }

  return {
    serviceId: session.serviceId,
    containerName: session.containerName,
    lastActivityAt: session.lastActivityAt,
    idleTimeoutMs: currentIdleTimeoutMs,
  };
}

// Conecta atividade e estado de conexão WebSocket dos servidores LSP ao timer de 5 minutos offline da IDE
setLspActivityListener((serviceId) => {
  try {
    touchIdeSessionActivity(serviceId);
  } catch {
    // ignora se serviço foi removido
  }
});

setLspConnectionChangeListener((serviceId) => {
  try {
    reconcileIdeIdleTimer(serviceId);
  } catch {
    // ignora
  }
});

// Permite que o lspManager inicie/garanta o container isolado da IDE sem dependência circular
setIdeContainerEnsurer((serviceId) => ensureIdeShellContainer(serviceId));

// ===========================================================
// Criação / Inicialização do Container Shell da IDE (dockerode)
// ===========================================================

export async function ensureIdeShellContainer(
  serviceId: string
): Promise<IdeShellContainerInfo> {
  if (process.env.IDE_RUNNING_IN_CONTAINER === "1") {
    throw new Error(
      "O container isolado da IDE não possui acesso ao Docker; o terminal deve ser mediado pelo painel."
    );
  }
  touchIdeSessionActivity(serviceId);

  const pending = ensuringContainers.get(serviceId);
  if (pending) return pending;

  const task = (async (): Promise<IdeShellContainerInfo> => {
    const spec = getAppServiceContainerSpecByServiceId(serviceId);
    const containerName = ideShellContainerName(spec.workspaceId, spec.id);
    const hostWorkDir = process.env.IDE_HOST_WORK_DIR?.trim() || spec.workDir;

    await fsp.mkdir(spec.workDir, { recursive: true });

    // O container do terminal é uma cópia limpa do container do serviço com o workDir montado;
    // LSP/Formatação/ACP rodam no container dedicado da IDE (sem docker.sock).
    const lspBinds: string[] = [];
    const expectedHash = computeIdeConfigHash({ ...spec, workDir: hostWorkDir }, lspBinds);

    const existing = await inspectContainerOptional(containerName);
    if (existing) {
      const existingHash = existing.Config?.Labels?.["starlight.ideConfigHash"] || "";
      if (existingHash === expectedHash) {
        if (!existing.State?.Running) {
          await docker.getContainer(containerName).start();
        }
        watchdogWatchContainer(containerName);
        touchIdeSessionActivity(spec.id);
        return {
          containerName,
          containerId: String(existing.Id || "").slice(0, 12),
          image: spec.image,
          containerWorkDir: spec.containerWorkDir,
          running: true,
        };
      }

      // Configuração do serviço mudou (imagem, env ou workdir): recria container shell da IDE
      try {
        await docker.getContainer(containerName).remove({ force: true });
      } catch (err: any) {
        if (err?.statusCode !== 404) throw err;
      }
    }

    await ensureImageAvailableViaDockerode(spec.image);

    const envList = spec.env.map((e) => `${e.key}=${e.value}`);
    const hasTerm = spec.env.some((e) => e.key.toUpperCase() === "TERM");
    if (!hasTerm) {
      envList.push("TERM=xterm-256color");
    }
    envList.push("COLORTERM=truecolor");

    const hasNetwork = await networkExists(spec.networkName);

    const createOpts: Record<string, any> = {
      name: containerName,
      Image: spec.image,
      // Sobrescreve qualquer ENTRYPOINT/CMD padrão da aplicação para executar apenas um shell
      Entrypoint: [],
      Cmd: [
        "/bin/sh",
        "-c",
        "trap 'exit 0' TERM INT; while true; do sleep 60 & wait $!; done",
      ],
      WorkingDir: spec.containerWorkDir,
      Env: envList,
      Labels: {
        "starlight.role": "ide-terminal",
        "starlight.workspace": spec.workspaceId,
        "starlight.service": spec.id,
        "starlight.ideConfigHash": expectedHash,
      },
      OpenStdin: true,
      StdinOnce: false,
      Tty: true,
      HostConfig: {
        Binds: [`${hostWorkDir}:${spec.containerWorkDir}`, ...lspBinds],
        RestartPolicy: { Name: "no" },
      },
    };

    if (hasNetwork) {
      createOpts.NetworkingConfig = {
        EndpointsConfig: {
          [spec.networkName]: {},
        },
      };
    }

    const container = await docker.createContainer(createOpts);
    await container.start();

    watchdogWatchContainer(containerName);
    const startedInfo = await container.inspect();
    touchIdeSessionActivity(spec.id);

    return {
      containerName,
      containerId: String(startedInfo.Id || container.id || "").slice(0, 12),
      image: spec.image,
      containerWorkDir: spec.containerWorkDir,
      running: true,
    };
  })().finally(() => {
    ensuringContainers.delete(serviceId);
  });

  ensuringContainers.set(serviceId, task);
  return task;
}

// ===========================================================
// WebSocket PTY do Terminal da IDE (/ws/ide/:serviceId/terminal)
// ===========================================================

const TERMINAL_WS_PATH_REGEX = /^\/ws\/ide\/([^/]+)\/terminal$/i;
const SESSION_WS_PATH_REGEX = /^\/ws\/ide\/([^/]+)\/session$/i;

function attachNativeWsKeepalive(ws: WebSocket, onDead: () => void): () => void {
  let missedPongs = 0;
  const onPong = () => {
    missedPongs = 0;
  };
  ws.on("pong", onPong);
  const timer = setInterval(() => {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (missedPongs >= 2) {
      try {
        ws.terminate();
      } catch {
        // ignora
      }
      onDead();
      return;
    }
    missedPongs++;
    try {
      ws.ping();
    } catch {
      // ignora
    }
  }, 30000);
  timer.unref();
  return () => {
    clearInterval(timer);
    ws.off("pong", onPong);
  };
}

function bridgeIdeSessionWebSocket(ws: WebSocket, serviceId: string): void {
  let closed = false;
  let stopKeepalive: (() => void) | null = null;

  let set = activeSessionWsByService.get(serviceId);
  if (!set) {
    set = new Set();
    activeSessionWsByService.set(serviceId, set);
  }
  set.add(ws);
  reconcileIdeIdleTimer(serviceId);

  function cleanup(): void {
    if (closed) return;
    closed = true;
    if (stopKeepalive) {
      stopKeepalive();
      stopKeepalive = null;
    }
    const s = activeSessionWsByService.get(serviceId);
    if (s) {
      s.delete(ws);
      if (s.size === 0) activeSessionWsByService.delete(serviceId);
    }
    reconcileIdeIdleTimer(serviceId);
  }

  stopKeepalive = attachNativeWsKeepalive(ws, cleanup);
  ws.on("close", cleanup);
  ws.on("error", cleanup);
}

function rejectUpgrade(socket: Duplex, statusLine: string): void {
  try {
    socket.write(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\n\r\n`);
  } catch {
    // ignora
  }
  socket.destroy();
}

function sendJsonSafe(ws: WebSocket, payload: unknown): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(payload));
  } catch {
    // ignora
  }
}

async function bridgeTerminalWebSocket(
  ws: WebSocket,
  serviceId: string,
  queryPath: string | undefined,
  initialCols: number,
  initialRows: number
): Promise<void> {
  let closed = false;
  let execStream: any = null;
  let execInstance: any = null;
  let sessionEntry: ActiveTerminalSession | null = null;
  let stopKeepalive: (() => void) | null = null;

  function cleanup(reason?: string): void {
    if (closed) return;
    closed = true;

    if (stopKeepalive) {
      stopKeepalive();
      stopKeepalive = null;
    }

    if (sessionEntry) {
      const set = activeTerminalsByService.get(serviceId);
      if (set) {
        set.delete(sessionEntry);
        if (set.size === 0) activeTerminalsByService.delete(serviceId);
      }
      reconcileIdeIdleTimer(serviceId);
    }

    if (execStream) {
      try {
        execStream.write("\u0003\nexit\n");
      } catch {
        // ignora
      }
      try {
        execStream.end();
      } catch {
        // ignora
      }
      try {
        execStream.destroy();
      } catch {
        // ignora
      }
      execStream = null;
    }

    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      try {
        ws.close(1000, reason || "Terminal encerrado");
      } catch {
        try {
          ws.terminate();
        } catch {
          // ignora
        }
      }
    }
  }

  sessionEntry = {
    serviceId,
    ws,
    close: (reason?: string) => cleanup(reason),
  };

  let serviceSet = activeTerminalsByService.get(serviceId);
  if (!serviceSet) {
    serviceSet = new Set();
    activeTerminalsByService.set(serviceId, serviceSet);
  }
  serviceSet.add(sessionEntry);
  reconcileIdeIdleTimer(serviceId);
  stopKeepalive = attachNativeWsKeepalive(ws, () => cleanup("Terminal WebSocket sem resposta"));

  ws.on("close", () => cleanup());
  ws.on("error", () => cleanup());

  // Mensagens recebidas antes do shell conectar (como ping ou resize)
  let pendingCols = Math.max(20, Math.min(300, initialCols || 100));
  let pendingRows = Math.max(5, Math.min(120, initialRows || 28));

  ws.on("message", (rawData) => {
    try {
      touchIdeSessionActivity(serviceId);
    } catch {
      // ignora
    }

    let text: string;
    try {
      text =
        typeof rawData === "string"
          ? rawData
          : Buffer.isBuffer(rawData)
            ? rawData.toString("utf8")
            : Buffer.concat(rawData as Buffer[]).toString("utf8");
    } catch {
      return;
    }

    let msg: any;
    try {
      msg = JSON.parse(text);
    } catch {
      // Fallback: texto puro direto no stdin
      if (execStream && !closed) {
        try {
          execStream.write(text);
        } catch {
          // ignora
        }
      }
      return;
    }

    if (!msg || typeof msg !== "object") return;

    if (msg.type === "ping") {
      sendJsonSafe(ws, { type: "pong", ts: Date.now() });
      return;
    }

    if (msg.type === "input" && typeof msg.data === "string") {
      if (execStream && !closed) {
        try {
          execStream.write(msg.data);
        } catch {
          // ignora
        }
      }
      return;
    }

    if (msg.type === "resize") {
      const cols = Math.max(20, Math.min(300, Number(msg.cols) || pendingCols));
      const rows = Math.max(5, Math.min(120, Number(msg.rows) || pendingRows));
      pendingCols = cols;
      pendingRows = rows;
      if (execInstance && !closed) {
        execInstance.resize({ w: cols, h: rows }).catch(() => {});
      }
    }
  });

  try {
    sendJsonSafe(ws, {
      type: "status",
      status: "starting",
      message: "Iniciando container shell da IDE...",
    });

    const spec = getAppServiceContainerSpecByServiceId(serviceId);
    const resolvedDir = resolveSafeServicePath(spec, queryPath);
    const containerInfo = await ensureIdeShellContainer(serviceId);
    if (closed) return;

    const container = docker.getContainer(containerInfo.containerName);

    // Inicia shell interativo (bash se disponível, senão sh) no diretório aberto na IDE
    const exec = await container.exec({
      Cmd: [
        "/bin/sh",
        "-c",
        "if command -v bash >/dev/null 2>&1; then exec bash -i; else exec sh -i; fi",
      ],
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      Tty: true,
      WorkingDir: resolvedDir.displayPath,
      Env: ["TERM=xterm-256color", "COLORTERM=truecolor"],
    });

    if (closed) return;
    execInstance = exec;

    const stream = await exec.start({
      hijack: true,
      stdin: true,
      Tty: true,
    });

    if (closed) {
      try {
        stream.destroy();
      } catch {
        // ignora
      }
      return;
    }

    execStream = stream;

    await exec.resize({ w: pendingCols, h: pendingRows }).catch(() => {});

    sendJsonSafe(ws, {
      type: "status",
      status: "ready",
      containerName: containerInfo.containerName,
      cwd: resolvedDir.displayPath,
    });

    stream.on("data", (chunk: Buffer) => {
      if (closed) return;
      sendJsonSafe(ws, { type: "output", data: chunk.toString("utf8") });
    });

    stream.on("end", () => {
      if (!closed) {
        sendJsonSafe(ws, {
          type: "status",
          status: "exited",
          message: "Sessão do shell encerrada.",
        });
        cleanup("Shell encerrado");
      }
    });

    stream.on("error", (err: any) => {
      if (!closed) {
        sendJsonSafe(ws, {
          type: "error",
          message: err?.message || "Erro na stream do terminal.",
        });
        cleanup("Erro no terminal");
      }
    });
  } catch (err: any) {
    if (!closed) {
      sendJsonSafe(ws, {
        type: "error",
        message:
          err?.json?.message ||
          err?.message ||
          "Falha ao conectar no container shell da IDE.",
      });
      cleanup("Falha ao iniciar terminal");
    }
  }
}

/**
 * Cria um handler WebSocket no processo do PAINEL para `/ws/ide/:serviceId/terminal`.
 * O painel gerencia o container cópia do serviço via Docker e repassa apenas leitura/escrita/resize
 * ao cliente, eliminando a necessidade de montar `docker.sock` dentro do container Starlight IDE.
 */
export function createPanelTerminalUpgradeHandler(): {
  handleUpgrade: (
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    rawServiceId: string
  ) => void;
  close: () => void;
} {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });

  const handleUpgrade = (
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    rawServiceId: string
  ) => {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url || "/", "https://localhost");
    } catch {
      rejectUpgrade(socket, "400 Bad Request");
      return;
    }

    const queryPath = parsedUrl.searchParams.get("path") || undefined;
    const cols = parseInt(parsedUrl.searchParams.get("cols") || "100", 10);
    const rows = parseInt(parsedUrl.searchParams.get("rows") || "28", 10);

    let serviceId: string;
    try {
      const spec = getAppServiceContainerSpecByServiceId(rawServiceId);
      serviceId = spec.id;
    } catch {
      rejectUpgrade(socket, "404 Not Found");
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      void bridgeTerminalWebSocket(ws, serviceId, queryPath, cols, rows);
    });
  };

  const close = () => {
    for (const client of wss.clients) {
      try {
        client.terminate();
      } catch {
        // ignora
      }
    }
    try {
      wss.close();
    } catch {
      // ignora
    }
  };

  registerShutdownHook(async () => {
    close();
    const activeServiceIds = Array.from(ideSessions.keys());
    for (const sid of activeServiceIds) {
      const s = ideSessions.get(sid);
      if (s?.timer) clearTimeout(s.timer);
      closeAllTerminalSessionsForService(sid, "Painel encerrado");
    }
    ideSessions.clear();
    await Promise.all(
      activeServiceIds.map((sid) => stopIdeShellContainer(sid).catch(() => false))
    );
    disarmIdeWatchdog();
  });

  return { handleUpgrade, close };
}

export function attachIdeTerminalWebSocketServer(
  server: http.Server | https.Server,
  sessionMiddleware: RequestHandler
): void {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url || "/", "https://localhost");
    } catch {
      return;
    }

    const termMatch = TERMINAL_WS_PATH_REGEX.exec(parsedUrl.pathname);
    const sessionMatch = !termMatch ? SESSION_WS_PATH_REGEX.exec(parsedUrl.pathname) : null;
    if (!termMatch && !sessionMatch) {
      return;
    }

    // Dentro do container isolado da IDE (sem docker.sock), apenas o WebSocket de presença
    // `/session` é tratado localmente; `/terminal` é atendido diretamente pelo painel.
    if (termMatch && process.env.IDE_RUNNING_IN_CONTAINER === "1") {
      rejectUpgrade(socket, "403 Forbidden");
      return;
    }

    let rawServiceId: string;
    try {
      rawServiceId = decodeURIComponent((termMatch || sessionMatch)![1]);
    } catch {
      rejectUpgrade(socket, "400 Bad Request");
      return;
    }

    const queryPath = parsedUrl.searchParams.get("path") || undefined;
    const cols = parseInt(parsedUrl.searchParams.get("cols") || "100", 10);
    const rows = parseInt(parsedUrl.searchParams.get("rows") || "28", 10);

    const dummyRes = {
      getHeader: () => undefined,
      setHeader: () => dummyRes,
      removeHeader: () => undefined,
      end: () => undefined,
      writeHead: () => dummyRes,
    } as any;

    sessionMiddleware(req as any, dummyRes, () => {
      const sess = (req as any).session;
      if (!sess || sess.authenticated !== true || !sess.user) {
        rejectUpgrade(socket, "401 Unauthorized");
        return;
      }

      const originCheck = validateWebSocketOrigin(req, {
        trustForwardedHost: process.env.IDE_RUNNING_IN_CONTAINER === "1",
      });
      if (!originCheck.ok) {
        rejectUpgrade(socket, "403 Forbidden");
        return;
      }

      let serviceId: string;
      try {
        const spec = getAppServiceContainerSpecByServiceId(rawServiceId);
        serviceId = spec.id;
      } catch {
        rejectUpgrade(socket, "404 Not Found");
        return;
      }

      wss.handleUpgrade(req, socket, head, (ws) => {
        if (sessionMatch) {
          bridgeIdeSessionWebSocket(ws, serviceId);
        } else {
          void bridgeTerminalWebSocket(ws, serviceId, queryPath, cols, rows);
        }
      });
    });
  });

  // No shutdown do painel (Ctrl+C / SIGTERM), fecha todos os terminais e limpa timers
  const shutdownTerminals = async () => {
    for (const client of wss.clients) {
      try {
        client.terminate();
      } catch {
        // ignora
      }
    }
    try {
      wss.close();
    } catch {
      // ignora
    }

    const activeServiceIds = Array.from(ideSessions.keys());
    for (const sid of activeServiceIds) {
      const s = ideSessions.get(sid);
      if (s?.timer) clearTimeout(s.timer);
      closeAllTerminalSessionsForService(sid, "Painel encerrado");
      closeAllPresenceSessionsForService(sid, "Painel encerrado");
    }
    ideSessions.clear();

    await Promise.all(
      activeServiceIds.map((sid) => stopIdeShellContainer(sid).catch(() => false))
    );
    disarmIdeWatchdog();
  };

  server.on("close", () => {
    for (const s of ideSessions.values()) {
      if (s.timer) clearTimeout(s.timer);
    }
    for (const client of wss.clients) {
      try {
        client.terminate();
      } catch {
        // ignora
      }
    }
    try {
      wss.close();
    } catch {
      // ignora
    }
  });

  registerShutdownHook(shutdownTerminals);
}
