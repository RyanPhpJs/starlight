import {
  AGENT_METHODS,
  CLIENT_METHODS,
  PROTOCOL_VERSION,
  client as createAcpClientApp,
  ndJsonStream,
  type ClientConnection,
  type ContentBlock,
  type CreateTerminalRequest,
  type KillTerminalRequest,
  type PermissionOption,
  type ReadTextFileRequest,
  type ReleaseTerminalRequest,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
  type TerminalOutputRequest,
  type WaitForTerminalExitRequest,
  type WriteTextFileRequest,
} from "@agentclientprotocol/sdk";
import { RouteError } from "@app/router";
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import type http from "node:http";
import type { IncomingMessage } from "node:http";
import type https from "node:https";
import path from "node:path";
import { PassThrough, type Duplex } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { RequestHandler } from "express";
import { WebSocket, WebSocketServer } from "ws";
import {
  DEFAULT_CONTAINER_WORKDIR,
  findAppServiceFastMetaByServiceId,
  type AppServiceFastMeta,
} from "./appServices";
import {
  readServiceTextFile,
  resolveSafeServicePath,
  writeServiceTextFile,
} from "./fileManager";
import { getWorkspaceLlmConfig, probeIdeLlmModels } from "./ideChat";
import {
  ensureIdeShellContainer,
  reconcileIdeIdleTimer,
  registerIdeExternalWsHooks,
  touchIdeSessionActivity,
} from "./ideTerminal";
import { registerShutdownHook } from "./processManager";
import { docker, getWorkspaceLspDir } from "./workspaces";
import { validateWebSocketOrigin } from "./wsOrigin";

// ===========================================================
// Tipos e Presets de Agentes ACP
// ===========================================================

export interface IdeAcpAgentPreset {
  id: string;
  name: string;
  command: string;
  description: string;
}

export const IDE_ACP_AGENT_PRESETS: IdeAcpAgentPreset[] = [
  {
    id: "antigravity",
    name: "Antigravity (agy acp)",
    command: "agy acp",
    description: "Agente Antigravity via Agent Client Protocol (requer `agy` instalado no container).",
  },
  {
    id: "claude-code",
    name: "Claude Code ACP",
    command: "npx -y @zed-industries/claude-code-acp",
    description: "Adaptador oficial ACP para Claude Code (defina ANTHROPIC_API_KEY nas variáveis).",
  },
  {
    id: "gemini-cli",
    name: "Gemini CLI (ACP)",
    command: "gemini --experimental-acp",
    description: "Google Gemini CLI em modo ACP stdio (requer `gemini` no container).",
  },
  {
    id: "opencode",
    name: "OpenCode (ACP)",
    command: "opencode acp",
    description: "Agente OpenCode falando ACP sobre stdio dentro do container.",
  },
  {
    id: "codex",
    name: "Codex ACP",
    command: "npx -y @zed-industries/codex-acp",
    description: "Adaptador ACP para OpenAI Codex CLI (defina OPENAI_API_KEY).",
  },
  {
    id: "local-llm-acp",
    name: "Agente ACP Local (llama / OpenAI)",
    command: "node /opt/starlight-lsp/default/tools/acp-local-agent.mjs",
    description:
      "Agente ACP embutido na IDE que roda no container usando seu servidor llama/Ollama (ACP_LLM_BASE_URL).",
  },
  {
    id: "custom",
    name: "Comando ACP Personalizado",
    command: "",
    description: "Qualquer binário ou script compatível com ACP v1 sobre stdio dentro do container.",
  },
];

export interface IdeAcpConfig {
  selectedPresetId: string;
  command: string;
  envVars: Record<string, string>;
  autoApproveReadFs: boolean;
}

export const DEFAULT_IDE_ACP_CONFIG: IdeAcpConfig = {
  selectedPresetId: "antigravity",
  command: "agy acp",
  envVars: {},
  autoApproveReadFs: true,
};

export interface IdeAcpToolCallItem {
  toolCallId: string;
  title: string;
  kind: string;
  status: string;
  locations?: Array<{ path: string; line?: number }>;
  rawInput?: unknown;
  rawOutput?: unknown;
  contentText?: string;
}

export interface IdeAcpPlanEntry {
  content: string;
  priority: string;
  status: string;
}

export interface IdeAcpPermissionRequestItem {
  requestId: string;
  sessionId: string;
  acpSessionId: string;
  toolCallId: string;
  title: string;
  kind: string;
  rawInput?: unknown;
  options: Array<{
    optionId: string;
    name: string;
    kind: string;
  }>;
  status: "pending" | "resolved" | "cancelled";
  selectedOptionId?: string;
  createdAt: number;
}

export interface IdeAcpAttachedFileInput {
  relativePath: string;
  name: string;
  content: string;
}

export interface IdeAcpMessage {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  thought?: string;
  attachedFiles?: Array<{ relativePath: string; name: string }>;
  toolCalls?: IdeAcpToolCallItem[];
  plan?: IdeAcpPlanEntry[];
  stopReason?: string;
  createdAt: number;
}

export interface IdeAcpSessionRecord {
  id: string;
  acpSessionId?: string;
  title: string;
  agentName?: string;
  agentVersion?: string;
  command: string;
  createdAt: number;
  updatedAt: number;
  messages: IdeAcpMessage[];
}

export interface IdeAcpRuntimeStatus {
  state: "disconnected" | "connecting" | "ready" | "busy" | "error";
  agentName: string | null;
  agentVersion: string | null;
  command: string;
  error: string | null;
  stderrTail: string;
  activeLocalSessionId: string | null;
  pendingPermissions: IdeAcpPermissionRequestItem[];
}

const MAX_SESSIONS_PER_SERVICE = 30;
const MAX_MESSAGES_PER_SESSION = 150;
const MAX_TERMINAL_BUFFER_BYTES = 128 * 1024;
const MAX_ATTACHED_FILE_CHARS = 24000;

// ===========================================================
// Persistência de Configuração e Múltiplas Sessões ACP
// ===========================================================

export function sanitizeAcpConfig(raw: unknown): IdeAcpConfig {
  const input = (raw && typeof raw === "object" ? raw : {}) as Record<string, any>;
  const presetId =
    typeof input.selectedPresetId === "string" &&
    IDE_ACP_AGENT_PRESETS.some((p) => p.id === input.selectedPresetId)
      ? input.selectedPresetId
      : DEFAULT_IDE_ACP_CONFIG.selectedPresetId;

  const preset = IDE_ACP_AGENT_PRESETS.find((p) => p.id === presetId);
  const rawCmd = typeof input.command === "string" ? input.command.trim() : "";
  const command = (rawCmd || preset?.command || DEFAULT_IDE_ACP_CONFIG.command).slice(0, 600);

  const envVars: Record<string, string> = {};
  if (input.envVars && typeof input.envVars === "object" && !Array.isArray(input.envVars)) {
    const entries = Object.entries(input.envVars as Record<string, unknown>).slice(0, 40);
    for (const [k, v] of entries) {
      const key = String(k || "").trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key)) continue;
      envVars[key] = String(v ?? "").slice(0, 2000);
    }
  }

  return {
    selectedPresetId: presetId,
    command,
    envVars,
    autoApproveReadFs:
      typeof input.autoApproveReadFs === "boolean"
        ? input.autoApproveReadFs
        : DEFAULT_IDE_ACP_CONFIG.autoApproveReadFs,
  };
}

function acpConfigPath(workspaceId: string): string {
  return path.join(getWorkspaceLspDir(workspaceId), "acp.json");
}

function acpSessionsPath(workspaceId: string, serviceId: string): string {
  const safeSvc = serviceId.replace(/[^a-zA-Z0-9_-]/g, "");
  return path.join(getWorkspaceLspDir(workspaceId), `acp-sessions-${safeSvc}.json`);
}

export function getWorkspaceAcpConfig(workspaceId: string): IdeAcpConfig {
  try {
    const file = acpConfigPath(workspaceId);
    if (!fs.existsSync(file)) return { ...DEFAULT_IDE_ACP_CONFIG, envVars: {} };
    return sanitizeAcpConfig(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch {
    return { ...DEFAULT_IDE_ACP_CONFIG, envVars: {} };
  }
}

export async function saveWorkspaceAcpConfig(
  workspaceId: string,
  raw: unknown
): Promise<IdeAcpConfig> {
  const cfg = sanitizeAcpConfig(raw);
  const dir = getWorkspaceLspDir(workspaceId);
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(acpConfigPath(workspaceId), JSON.stringify(cfg, null, 2) + "\n", "utf8");
  return cfg;
}

function readAcpSessionsSync(workspaceId: string, serviceId: string): IdeAcpSessionRecord[] {
  try {
    const file = acpSessionsPath(workspaceId, serviceId);
    if (!fs.existsSync(file)) return [];
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((s) => s && typeof s.id === "string" && Array.isArray(s.messages))
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  } catch {
    return [];
  }
}

async function writeAcpSessions(
  workspaceId: string,
  serviceId: string,
  sessions: IdeAcpSessionRecord[]
): Promise<void> {
  const dir = getWorkspaceLspDir(workspaceId);
  await fsp.mkdir(dir, { recursive: true });
  const trimmed = sessions
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .slice(0, MAX_SESSIONS_PER_SERVICE)
    .map((s) => ({
      ...s,
      messages: s.messages.slice(-MAX_MESSAGES_PER_SESSION),
    }));
  await fsp.writeFile(
    acpSessionsPath(workspaceId, serviceId),
    JSON.stringify(trimmed, null, 2) + "\n",
    "utf8"
  );
}

export function listIdeAcpSessions(workspaceId: string, serviceId: string): IdeAcpSessionRecord[] {
  return readAcpSessionsSync(workspaceId, serviceId);
}

export async function createIdeAcpSession(
  workspaceId: string,
  serviceId: string,
  rawTitle?: string
): Promise<IdeAcpSessionRecord> {
  const config = getWorkspaceAcpConfig(workspaceId);
  const sessions = readAcpSessionsSync(workspaceId, serviceId);
  const now = Date.now();
  const title =
    (typeof rawTitle === "string" && rawTitle.trim().slice(0, 80)) ||
    `Agente ${sessions.length + 1}`;
  const rec: IdeAcpSessionRecord = {
    id: crypto.randomBytes(8).toString("hex"),
    title,
    command: config.command,
    createdAt: now,
    updatedAt: now,
    messages: [],
  };
  await writeAcpSessions(workspaceId, serviceId, [rec, ...sessions]);
  return rec;
}

export async function renameIdeAcpSession(
  workspaceId: string,
  serviceId: string,
  sessionId: string,
  rawTitle: string
): Promise<IdeAcpSessionRecord> {
  const title = (rawTitle || "").trim().slice(0, 80);
  if (!title) throw new RouteError(400, "Informe um título válido.");
  const sessions = readAcpSessionsSync(workspaceId, serviceId);
  const found = sessions.find((s) => s.id === sessionId);
  if (!found) throw new RouteError(404, "Sessão ACP não encontrada.");
  found.title = title;
  found.updatedAt = Date.now();
  await writeAcpSessions(workspaceId, serviceId, sessions);
  return found;
}

export async function deleteIdeAcpSession(
  workspaceId: string,
  serviceId: string,
  sessionId: string
): Promise<IdeAcpSessionRecord[]> {
  const sessions = readAcpSessionsSync(workspaceId, serviceId);
  const next = sessions.filter((s) => s.id !== sessionId);
  await writeAcpSessions(workspaceId, serviceId, next);
  return next;
}

// ===========================================================
// Gerenciador de Terminais ACP (executando no Container da IDE)
// ===========================================================

interface AcpManagedTerminal {
  id: string;
  command: string;
  output: string;
  truncated: boolean;
  outputByteLimit: number;
  exited: boolean;
  exitCode: number | null;
  signal: string | null;
  stream: Duplex | null;
  exitPromise: Promise<{ exitCode: number | null; signal: string | null }>;
}

function containerPathToRelative(meta: AppServiceFastMeta, rawPath: string): string {
  const root = (meta.containerWorkDir || DEFAULT_CONTAINER_WORKDIR).replace(/\/+$/, "");
  let clean = (rawPath || "").trim();
  if (clean.startsWith("file://")) {
    try {
      clean = fileURLToPath(clean);
    } catch {
      // ignora
    }
  }
  clean = clean.replace(/\\/g, "/");
  if (!clean) return "";
  if (clean === root || clean === root + "/") return "";
  if (clean.startsWith(root + "/")) {
    return clean.slice(root.length + 1);
  }
  if (clean.startsWith("/")) {
    throw new RouteError(403, `Acesso negado fora do workdir do container: ${rawPath}`);
  }
  return clean;
}

function extractToolContentText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content as any[]) {
    if (!item || typeof item !== "object") continue;
    if (item.type === "content" && item.content && typeof item.content.text === "string") {
      parts.push(item.content.text);
    } else if (item.type === "diff" && typeof item.path === "string") {
      parts.push(`[diff] ${item.path}`);
    } else if (item.type === "terminal" && typeof item.terminalId === "string") {
      parts.push(`[terminal: ${item.terminalId}]`);
    } else if (typeof item.text === "string") {
      parts.push(item.text);
    }
  }
  return parts.join("\n").slice(0, 4000);
}

// ===========================================================
// Runtime ACP Ativo por Serviço (Container + @agentclientprotocol/sdk)
// ===========================================================

interface PendingPermissionDeferred {
  item: IdeAcpPermissionRequestItem;
  resolve: (resp: RequestPermissionResponse) => void;
}

interface ActiveAcpRuntime {
  serviceId: string;
  workspaceId: string;
  command: string;
  state: "connecting" | "ready" | "busy" | "error";
  agentName: string | null;
  agentVersion: string | null;
  error: string | null;
  stderrTail: string;
  execStream: Duplex | null;
  connection: ClientConnection | null;
  activeLocalSessionId: string | null;
  activeAssistantMessageId: string | null;
  pendingPermissions: Map<string, PendingPermissionDeferred>;
  terminals: Map<string, AcpManagedTerminal>;
  disposed: boolean;
  dispose: (reason?: string) => void;
}

const activeRuntimeByService = new Map<string, ActiveAcpRuntime>();
const activeAcpWsByService = new Map<string, Set<WebSocket>>();
let acpWsChangeListener: ((serviceId: string) => void) | null = null;

export function setAcpWsChangeListener(listener: ((serviceId: string) => void) | null): void {
  acpWsChangeListener = listener;
}

export function getActiveAcpWebSocketCount(serviceId: string): number {
  return activeAcpWsByService.get(serviceId)?.size || 0;
}

registerIdeExternalWsHooks({
  getActiveCount: (serviceId) => getActiveAcpWebSocketCount(serviceId),
  onIdleTerminate: (serviceId) => {
    terminateAcpRuntimeForService(serviceId, "IDE offline por 5 minutos");
  },
});

setAcpWsChangeListener((serviceId) => {
  try {
    reconcileIdeIdleTimer(serviceId);
  } catch {
    // ignora
  }
});

function broadcastAcpEvent(serviceId: string, event: Record<string, unknown>): void {
  const clients = activeAcpWsByService.get(serviceId);
  if (!clients || clients.size === 0) return;
  const serialized = JSON.stringify(event);
  for (const ws of Array.from(clients)) {
    if (ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(serialized);
      } catch {
        // ignora erro de socket fechando
      }
    }
  }
}

export function getIdeAcpRuntimeStatus(serviceId: string, workspaceId: string): IdeAcpRuntimeStatus {
  const rt = activeRuntimeByService.get(serviceId);
  const cfg = getWorkspaceAcpConfig(workspaceId);
  if (!rt) {
    return {
      state: "disconnected",
      agentName: null,
      agentVersion: null,
      command: cfg.command,
      error: null,
      stderrTail: "",
      activeLocalSessionId: null,
      pendingPermissions: [],
    };
  }
  return {
    state: rt.state,
    agentName: rt.agentName,
    agentVersion: rt.agentVersion,
    command: rt.command,
    error: rt.error,
    stderrTail: rt.stderrTail,
    activeLocalSessionId: rt.activeLocalSessionId,
    pendingPermissions: Array.from(rt.pendingPermissions.values()).map((p) => p.item),
  };
}

export function terminateAcpRuntimeForService(serviceId: string, reason?: string): boolean {
  const rt = activeRuntimeByService.get(serviceId);
  if (!rt) return false;
  rt.dispose(reason || "Agente ACP encerrado");
  return true;
}

async function createContainerTerminalForAcp(
  meta: AppServiceFastMeta,
  rt: ActiveAcpRuntime,
  params: CreateTerminalRequest
): Promise<AcpManagedTerminal> {
  const termId = `term_${crypto.randomBytes(6).toString("hex")}`;
  const inIdeContainer = process.env.IDE_RUNNING_IN_CONTAINER === "1";
  const containerInfo = inIdeContainer ? null : await ensureIdeShellContainer(meta.id);
  const relCwd = params.cwd ? containerPathToRelative(meta, params.cwd) : "";
  const resolvedCwd = resolveSafeServicePath(meta, relCwd);

  const quotedArgs = Array.isArray(params.args)
    ? params.args.map((a) => `'${String(a).replace(/'/g, "'\\''")}'`).join(" ")
    : "";
  const fullCmd = quotedArgs
    ? `'${String(params.command).replace(/'/g, "'\\''")}' ${quotedArgs}`
    : String(params.command);

  const envList: string[] = ["NO_COLOR=1", "TERM=dumb"];
  if (Array.isArray(params.env)) {
    for (const ev of params.env) {
      if (ev && typeof ev.name === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(ev.name)) {
        envList.push(`${ev.name}=${String(ev.value ?? "")}`);
      }
    }
  }

  const byteLimit = Math.min(
    MAX_TERMINAL_BUFFER_BYTES,
    Math.max(4096, Number(params.outputByteLimit) || MAX_TERMINAL_BUFFER_BYTES)
  );

  let resolveExit!: (v: { exitCode: number | null; signal: string | null }) => void;
  const exitPromise = new Promise<{ exitCode: number | null; signal: string | null }>((r) => {
    resolveExit = r;
  });

  if (process.env.IDE_RUNNING_IN_CONTAINER === "1") {
    const cwdDir = fs.existsSync(resolvedCwd.fullPath) ? resolvedCwd.fullPath : meta.workDir;
    const childEnv: Record<string, string> = {
      ...(process.env as Record<string, string>),
      NO_COLOR: "1",
      TERM: "dumb",
    };
    if (Array.isArray(params.env)) {
      for (const ev of params.env) {
        if (ev && typeof ev.name === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(ev.name)) {
          childEnv[ev.name] = String(ev.value ?? "");
        }
      }
    }

    const child = spawn("/bin/sh", ["-c", fullCmd], {
      cwd: cwdDir,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const killProxyStream = new PassThrough();
    const origDestroy = killProxyStream.destroy.bind(killProxyStream);
    killProxyStream.destroy = ((err?: Error) => {
      try {
        if (child.exitCode === null) child.kill("SIGKILL");
      } catch {
        // ignore
      }
      return origDestroy(err);
    }) as any;

    const managed: AcpManagedTerminal = {
      id: termId,
      command: fullCmd,
      output: "",
      truncated: false,
      outputByteLimit: byteLimit,
      exited: false,
      exitCode: null,
      signal: null,
      stream: killProxyStream,
      exitPromise,
    };

    const appendOut = (chunk: Buffer) => {
      const str = chunk.toString("utf8");
      const combined = managed.output + str;
      if (Buffer.byteLength(combined, "utf8") > managed.outputByteLimit) {
        managed.output = combined.slice(-managed.outputByteLimit);
        managed.truncated = true;
      } else {
        managed.output = combined;
      }
    };
    child.stdout.on("data", appendOut);
    child.stderr.on("data", appendOut);
    child.on("close", (code, sig) => {
      if (managed.exited) return;
      managed.exited = true;
      managed.exitCode = typeof code === "number" ? code : 0;
      managed.signal = sig || null;
      resolveExit({ exitCode: managed.exitCode, signal: managed.signal });
    });
    child.on("error", () => {
      if (managed.exited) return;
      managed.exited = true;
      managed.exitCode = 1;
      resolveExit({ exitCode: 1, signal: null });
    });

    rt.terminals.set(termId, managed);
    return managed;
  }

  const container = docker.getContainer(containerInfo!.containerName);
  const exec = await container.exec({
    Cmd: ["/bin/sh", "-c", fullCmd],
    AttachStdin: false,
    AttachStdout: true,
    AttachStderr: true,
    Tty: false,
    WorkingDir: resolvedCwd.displayPath,
    Env: envList,
  });

  const stream: Duplex = await exec.start({ hijack: true, stdin: false, Tty: false });
  const stdoutPass = new PassThrough();
  const stderrPass = new PassThrough();
  docker.modem.demuxStream(stream, stdoutPass, stderrPass);

  const managed: AcpManagedTerminal = {
    id: termId,
    command: fullCmd,
    output: "",
    truncated: false,
    outputByteLimit: byteLimit,
    exited: false,
    exitCode: null,
    signal: null,
    stream,
    exitPromise,
  };

  const appendOut = (chunk: Buffer) => {
    const str = chunk.toString("utf8");
    const combined = managed.output + str;
    if (Buffer.byteLength(combined, "utf8") > managed.outputByteLimit) {
      managed.output = combined.slice(-managed.outputByteLimit);
      managed.truncated = true;
    } else {
      managed.output = combined;
    }
  };
  stdoutPass.on("data", appendOut);
  stderrPass.on("data", appendOut);

  const finalize = async () => {
    if (managed.exited) return;
    managed.exited = true;
    try {
      const inspect = await exec.inspect();
      managed.exitCode = typeof inspect?.ExitCode === "number" ? inspect.ExitCode : 0;
    } catch {
      managed.exitCode = 0;
    }
    resolveExit({ exitCode: managed.exitCode, signal: managed.signal });
  };

  stream.on("end", () => {
    void finalize();
  });
  stream.on("close", () => {
    void finalize();
  });
  stream.on("error", () => {
    void finalize();
  });

  rt.terminals.set(termId, managed);
  return managed;
}

async function ensureActiveAcpRuntime(serviceId: string): Promise<ActiveAcpRuntime> {
  const meta = findAppServiceFastMetaByServiceId(serviceId);
  const config = getWorkspaceAcpConfig(meta.workspaceId);
  const existing = activeRuntimeByService.get(meta.id);

  if (existing && !existing.disposed && existing.command === config.command && existing.state !== "error") {
    return existing;
  }
  if (existing) {
    existing.dispose("Reiniciando agente ACP com nova configuração");
  }

  if (!config.command.trim()) {
    throw new RouteError(400, "Configure o comando do agente ACP antes de conectar.");
  }

  touchIdeSessionActivity(meta.id);
  const inIdeContainer = process.env.IDE_RUNNING_IN_CONTAINER === "1";
  const containerInfo = inIdeContainer
    ? {
        containerName: "",
        containerId: "",
        image: "",
        containerWorkDir: meta.containerWorkDir,
        running: true,
      }
    : await ensureIdeShellContainer(meta.id);

  const rt: ActiveAcpRuntime = {
    serviceId: meta.id,
    workspaceId: meta.workspaceId,
    command: config.command,
    state: "connecting",
    agentName: null,
    agentVersion: null,
    error: null,
    stderrTail: "",
    execStream: null,
    connection: null,
    activeLocalSessionId: null,
    activeAssistantMessageId: null,
    pendingPermissions: new Map(),
    terminals: new Map(),
    disposed: false,
    dispose: (reason?: string) => {
      if (rt.disposed) return;
      rt.disposed = true;
      if (activeRuntimeByService.get(meta.id) === rt) {
        activeRuntimeByService.delete(meta.id);
      }
      for (const [, pending] of rt.pendingPermissions) {
        pending.item.status = "cancelled";
        try {
          pending.resolve({ outcome: { outcome: "cancelled" } });
        } catch {
          // ignora
        }
      }
      rt.pendingPermissions.clear();
      for (const [, term] of rt.terminals) {
        try {
          term.stream?.destroy();
        } catch {
          // ignora
        }
      }
      rt.terminals.clear();
      try {
        rt.connection?.close(reason);
      } catch {
        // ignora
      }
      try {
        rt.execStream?.end();
        rt.execStream?.destroy();
      } catch {
        // ignora
      }
      rt.execStream = null;
      rt.connection = null;
      broadcastAcpEvent(meta.id, {
        type: "status",
        status: getIdeAcpRuntimeStatus(meta.id, meta.workspaceId),
      });
    },
  };

  activeRuntimeByService.set(meta.id, rt);
  broadcastAcpEvent(meta.id, {
    type: "status",
    status: getIdeAcpRuntimeStatus(meta.id, meta.workspaceId),
  });

  // Monta ambiente seguro no container (inclui fallback de PATH com /opt/starlight-lsp/bin)
  const containerEnv: string[] = [
    "NO_COLOR=1",
    "TERM=dumb",
    `STARLIGHT_WORKDIR=${containerInfo.containerWorkDir}`,
  ];
  for (const [k, v] of Object.entries(config.envVars || {})) {
    containerEnv.push(`${k}=${v}`);
  }

  // Wrapper sh para garantir node fallback em PATH sem alterar o comando do usuário
  const wrappedCmd = `export PATH="$PATH:/opt/starlight-lsp/bin"; exec ${config.command}`;

  let execStream: Duplex;
  const stdoutPass = new PassThrough();
  const stderrPass = new PassThrough();
  let localAcpChild: ChildProcess | null = null;

  if (process.env.IDE_RUNNING_IN_CONTAINER === "1") {
    try {
      const childEnv: Record<string, string> = {
        ...(process.env as Record<string, string>),
        NO_COLOR: "1",
        TERM: "dumb",
        STARLIGHT_WORKDIR: containerInfo.containerWorkDir,
      };
      for (const [k, v] of Object.entries(config.envVars || {})) {
        childEnv[k] = v;
      }
      const child = spawn("/bin/sh", ["-c", wrappedCmd], {
        cwd: fs.existsSync(containerInfo.containerWorkDir)
          ? containerInfo.containerWorkDir
          : meta.workDir,
        env: childEnv,
        stdio: ["pipe", "pipe", "pipe"],
      });
      localAcpChild = child;
      child.stdout.pipe(stdoutPass);
      child.stderr.pipe(stderrPass);
      const stdinProxy = child.stdin as unknown as Duplex;
      const origDispose = rt.dispose;
      rt.dispose = (reason?: string) => {
        try {
          if (localAcpChild && localAcpChild.exitCode === null) {
            localAcpChild.kill("SIGTERM");
          }
        } catch {
          // ignore
        }
        origDispose(reason);
      };
      execStream = stdinProxy;
    } catch (err: any) {
      rt.state = "error";
      rt.error = err?.message || "Falha ao iniciar processo ACP no container.";
      rt.dispose(rt.error || undefined);
      throw new RouteError(500, rt.error || "Falha ao iniciar agente ACP.");
    }
  } else {
    try {
      const container = docker.getContainer(containerInfo!.containerName);
      const exec = await container.exec({
        Cmd: ["/bin/sh", "-c", wrappedCmd],
        AttachStdin: true,
        AttachStdout: true,
        AttachStderr: true,
        Tty: false,
        WorkingDir: containerInfo.containerWorkDir,
        Env: containerEnv,
      });
      execStream = await exec.start({ hijack: true, stdin: true, Tty: false });
      docker.modem.demuxStream(execStream, stdoutPass, stderrPass);
    } catch (err: any) {
      rt.state = "error";
      rt.error = err?.message || "Falha ao iniciar processo ACP no container.";
      rt.dispose(rt.error || undefined);
      throw new RouteError(500, rt.error || "Falha ao iniciar agente ACP.");
    }
  }

  rt.execStream = execStream;

  stderrPass.on("data", (chunk: Buffer) => {
    const text = chunk.toString("utf8");
    rt.stderrTail = (rt.stderrTail + text).slice(-2000);
    broadcastAcpEvent(meta.id, { type: "stderr", chunk: text });
  });

  // Adapta streams do container (dockerode Duplex + PassThrough) para Web Streams do @agentclientprotocol/sdk
  const webWritable = new WritableStream<Uint8Array>({
    write(chunk) {
      if (rt.disposed || !execStream || execStream.destroyed) return;
      execStream.write(Buffer.from(chunk));
    },
    close() {
      try {
        execStream.end();
      } catch {
        // ignora
      }
    },
  });

  const webReadable = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const safeClose = () => {
        if (closed) return;
        closed = true;
        try {
          controller.close();
        } catch {
          // ignora
        }
      };
      stdoutPass.on("data", (chunk: Buffer) => {
        if (closed) return;
        try {
          controller.enqueue(new Uint8Array(chunk));
        } catch {
          // ignora
        }
      });
      stdoutPass.on("end", safeClose);
      stdoutPass.on("close", safeClose);
      execStream.on("end", safeClose);
      execStream.on("close", safeClose);
      execStream.on("error", safeClose);
    },
  });

  // Fila sequencial para aplicar session/update na ordem exata de chegada
  let updateQueue: Promise<void> = Promise.resolve();

  const applySessionUpdate = async (notification: SessionNotification) => {
    const localSessionId = rt.activeLocalSessionId;
    if (!localSessionId) return;
    const sessions = readAcpSessionsSync(meta.workspaceId, meta.id);
    const session = sessions.find(
      (s) => s.id === localSessionId || (s.acpSessionId && s.acpSessionId === notification.sessionId)
    );
    if (!session) return;

    let assistantMsg = rt.activeAssistantMessageId
      ? session.messages.find((m) => m.id === rt.activeAssistantMessageId)
      : undefined;
    if (!assistantMsg) {
      const last = session.messages[session.messages.length - 1];
      if (last && last.role === "assistant") {
        assistantMsg = last;
      } else {
        assistantMsg = {
          id: `acpmsg_${crypto.randomBytes(6).toString("hex")}`,
          role: "assistant",
          content: "",
          createdAt: Date.now(),
        };
        session.messages.push(assistantMsg);
        rt.activeAssistantMessageId = assistantMsg.id;
      }
    }

    const upd: any = notification.update;
    const kind = upd?.sessionUpdate;

    if (kind === "agent_message_chunk") {
      const chunkText =
        upd?.content?.type === "text" && typeof upd.content.text === "string"
          ? upd.content.text
          : "";
      if (chunkText) {
        assistantMsg.content += chunkText;
      }
    } else if (kind === "agent_thought_chunk") {
      const chunkText =
        upd?.content?.type === "text" && typeof upd.content.text === "string"
          ? upd.content.text
          : "";
      if (chunkText) {
        assistantMsg.thought = (assistantMsg.thought || "") + chunkText;
      }
    } else if (kind === "tool_call" || kind === "tool_call_update") {
      if (!assistantMsg.toolCalls) assistantMsg.toolCalls = [];
      const tcId = String(upd.toolCallId || `tc_${crypto.randomBytes(4).toString("hex")}`);
      let existingTc = assistantMsg.toolCalls.find((t) => t.toolCallId === tcId);
      if (!existingTc) {
        existingTc = {
          toolCallId: tcId,
          title: String(upd.title || "Tool"),
          kind: String(upd.kind || "other"),
          status: String(upd.status || "pending"),
        };
        assistantMsg.toolCalls.push(existingTc);
      } else {
        if (typeof upd.title === "string" && upd.title) existingTc.title = upd.title;
        if (typeof upd.kind === "string" && upd.kind) existingTc.kind = upd.kind;
        if (typeof upd.status === "string" && upd.status) existingTc.status = upd.status;
      }
      if (Array.isArray(upd.locations)) {
        existingTc.locations = upd.locations
          .filter((l: any) => l && typeof l.path === "string")
          .map((l: any) => ({
            path: l.path,
            line: typeof l.line === "number" ? l.line : undefined,
          }));
      }
      if (upd.rawInput !== undefined) existingTc.rawInput = upd.rawInput;
      if (upd.rawOutput !== undefined) existingTc.rawOutput = upd.rawOutput;
      const contentText = extractToolContentText(upd.content);
      if (contentText) existingTc.contentText = contentText;
    } else if (kind === "plan" && Array.isArray(upd.entries)) {
      assistantMsg.plan = upd.entries.map((e: any) => ({
        content: String(e?.content || ""),
        priority: String(e?.priority || "medium"),
        status: String(e?.status || "pending"),
      }));
    }

    session.updatedAt = Date.now();
    await writeAcpSessions(meta.workspaceId, meta.id, sessions);

    broadcastAcpEvent(meta.id, {
      type: "session_update",
      sessionId: session.id,
      message: assistantMsg,
      update: upd,
    });
  };

  // Constrói cliente oficial ACP v1 com @agentclientprotocol/sdk
  const acpClientApp = createAcpClientApp()
    .onNotification(CLIENT_METHODS.session_update, ({ params }) => {
      updateQueue = updateQueue.then(() => applySessionUpdate(params)).catch(() => {});
    })
    .onRequest(
      CLIENT_METHODS.session_request_permission,
      async ({ params }: { params: RequestPermissionRequest }): Promise<RequestPermissionResponse> => {
        const requestId = `perm_${crypto.randomBytes(6).toString("hex")}`;
        const options = Array.isArray(params.options)
          ? params.options.map((o: PermissionOption) => ({
              optionId: String(o.optionId),
              name: String(o.name || o.optionId),
              kind: String(o.kind || "allow_once"),
            }))
          : [];

        const item: IdeAcpPermissionRequestItem = {
          requestId,
          sessionId: rt.activeLocalSessionId || params.sessionId,
          acpSessionId: params.sessionId,
          toolCallId: String(params.toolCall?.toolCallId || ""),
          title: String(params.toolCall?.title || "Ação do agente"),
          kind: String(params.toolCall?.kind || "other"),
          rawInput: params.toolCall?.rawInput,
          options,
          status: "pending",
          createdAt: Date.now(),
        };

        return await new Promise<RequestPermissionResponse>((resolve) => {
          rt.pendingPermissions.set(requestId, { item, resolve });
          broadcastAcpEvent(meta.id, {
            type: "permission_request",
            permission: item,
            status: getIdeAcpRuntimeStatus(meta.id, meta.workspaceId),
          });
        });
      }
    )
    .onRequest(
      CLIENT_METHODS.fs_read_text_file,
      async ({ params }: { params: ReadTextFileRequest }) => {
        const rel = containerPathToRelative(meta, params.path);
        const file = await readServiceTextFile(meta.workspaceId, meta.id, rel);
        const lines = file.content.split("\n");
        const startLine =
          typeof params.line === "number" && params.line >= 1 ? Math.floor(params.line) : 1;
        const limit =
          typeof params.limit === "number" && params.limit > 0
            ? Math.floor(params.limit)
            : lines.length;
        const sliced = lines.slice(startLine - 1, startLine - 1 + limit).join("\n");
        return { content: sliced };
      }
    )
    .onRequest(
      CLIENT_METHODS.fs_write_text_file,
      async ({ params }: { params: WriteTextFileRequest }) => {
        const rel = containerPathToRelative(meta, params.path);
        const saved = await writeServiceTextFile(
          meta.workspaceId,
          meta.id,
          rel,
          String(params.content ?? "")
        );
        broadcastAcpEvent(meta.id, {
          type: "files_mutated",
          paths: [saved.relativePath],
        });
        return {};
      }
    )
    .onRequest(
      CLIENT_METHODS.terminal_create,
      async ({ params }: { params: CreateTerminalRequest }) => {
        const term = await createContainerTerminalForAcp(meta, rt, params);
        return { terminalId: term.id };
      }
    )
    .onRequest(
      CLIENT_METHODS.terminal_output,
      async ({ params }: { params: TerminalOutputRequest }) => {
        const term = rt.terminals.get(params.terminalId);
        if (!term) {
          throw new Error(`Terminal ACP não encontrado: ${params.terminalId}`);
        }
        return {
          output: term.output,
          truncated: term.truncated,
          exitStatus: term.exited
            ? { exitCode: term.exitCode, signal: term.signal }
            : null,
        };
      }
    )
    .onRequest(
      CLIENT_METHODS.terminal_wait_for_exit,
      async ({ params }: { params: WaitForTerminalExitRequest }) => {
        const term = rt.terminals.get(params.terminalId);
        if (!term) {
          throw new Error(`Terminal ACP não encontrado: ${params.terminalId}`);
        }
        const status = await term.exitPromise;
        return { exitCode: status.exitCode, signal: status.signal };
      }
    )
    .onRequest(
      CLIENT_METHODS.terminal_kill,
      async ({ params }: { params: KillTerminalRequest }) => {
        const term = rt.terminals.get(params.terminalId);
        if (term) {
          term.signal = "SIGKILL";
          try {
            term.stream?.destroy();
          } catch {
            // ignora
          }
        }
        return {};
      }
    )
    .onRequest(
      CLIENT_METHODS.terminal_release,
      async ({ params }: { params: ReleaseTerminalRequest }) => {
        const term = rt.terminals.get(params.terminalId);
        if (term) {
          try {
            term.stream?.destroy();
          } catch {
            // ignora
          }
          rt.terminals.delete(params.terminalId);
        }
        return {};
      }
    )
    // Extensão opcional para o agente ACP local embutido consultar o servidor LLM local (ex: llama serve em 127.0.0.1:8080)
    .onRequest(
      "_starlight/llm_chat",
      (raw: unknown) => raw as { messages: any[]; tools?: any[]; baseUrl?: string; apiKey?: string; model?: string },
      async ({ params }) => {
        const wsLlm = getWorkspaceLlmConfig(meta.workspaceId);
        const baseUrl = (params?.baseUrl || wsLlm.baseUrl || "http://127.0.0.1:8080/v1").replace(/\/+$/, "");
        const apiKey = params?.apiKey || wsLlm.apiKey || "";
        let model = params?.model || wsLlm.model || "";
        if (!model) {
          const probe = await probeIdeLlmModels({ ...wsLlm, baseUrl, apiKey });
          if (probe.online && probe.models.length > 0) {
            model = probe.models[0];
          } else {
            model = "local-model";
          }
        }
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
          Accept: "application/json",
        };
        if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
        const res = await fetch(`${baseUrl}/chat/completions`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            model,
            messages: params?.messages || [],
            tools: params?.tools,
            tool_choice: params?.tools ? "auto" : undefined,
            temperature: 0.1,
            max_tokens: 768,
            stream: false,
          }),
        });
        if (!res.ok) {
          const txt = await res.text().catch(() => "");
          throw new Error(`HTTP ${res.status} do LLM (${baseUrl}): ${txt.slice(0, 200)}`);
        }
        const json: any = await res.json();
        return { message: json?.choices?.[0]?.message || { content: "" } };
      }
    );

  const stream = ndJsonStream(webWritable, webReadable);
  const connection = acpClientApp.connect(stream);
  rt.connection = connection;

  connection.closed.then(() => {
    if (!rt.disposed) {
      rt.state = "error";
      rt.error = rt.stderrTail.trim() || "Conexão com o agente ACP foi encerrada.";
      rt.dispose("Conexão ACP fechada");
    }
  });

  // Handshake oficial ACP `initialize`
  try {
    const initResp = await Promise.race([
      connection.agent.request(AGENT_METHODS.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {
          fs: {
            readTextFile: true,
            writeTextFile: true,
          },
          terminal: true,
        },
        clientInfo: {
          name: "starlight-ide",
          title: "Starlight IDE",
          version: "1.0.0",
        },
      }),
      new Promise<never>((_res, rej) =>
        setTimeout(
          () =>
            rej(
              new Error(
                `Timeout ao inicializar agente ACP "${config.command}". Verifique se o binário está instalado no container.${rt.stderrTail ? ` (${rt.stderrTail.trim().slice(-240)})` : ""}`
              )
            ),
          20000
        )
      ),
    ]);

    rt.agentName = initResp?.agentInfo?.title || initResp?.agentInfo?.name || config.command;
    rt.agentVersion = initResp?.agentInfo?.version || null;
    rt.state = "ready";
    rt.error = null;

    broadcastAcpEvent(meta.id, {
      type: "status",
      status: getIdeAcpRuntimeStatus(meta.id, meta.workspaceId),
    });

    return rt;
  } catch (err: any) {
    const msg =
      err?.message ||
      `Falha no handshake ACP initialize para "${config.command}".`;
    rt.state = "error";
    rt.error = msg;
    rt.dispose(msg);
    throw new RouteError(502, msg);
  }
}

// ===========================================================
// Operações de Prompt, Permissão e Cancelamento ACP
// ===========================================================

export async function sendIdeAcpPrompt(
  serviceId: string,
  params: {
    sessionId?: string;
    message: string;
    attachedFiles?: IdeAcpAttachedFileInput[];
  }
): Promise<{
  session: IdeAcpSessionRecord;
  sessions: IdeAcpSessionRecord[];
  status: IdeAcpRuntimeStatus;
  stopReason: string;
}> {
  const meta = findAppServiceFastMetaByServiceId(serviceId);
  const text = (params.message || "").trim();
  if (!text) {
    throw new RouteError(400, "Digite um prompt para o agente ACP.");
  }

  const rt = await ensureActiveAcpRuntime(meta.id);
  if (!rt.connection) {
    throw new RouteError(502, "Conexão ACP não está disponível.");
  }
  if (rt.state === "busy") {
    throw new RouteError(409, "O agente ACP já está processando um turno. Aguarde ou cancele.");
  }

  let sessions = readAcpSessionsSync(meta.workspaceId, meta.id);
  let session = params.sessionId
    ? sessions.find((s) => s.id === params.sessionId)
    : undefined;
  if (!session) {
    session = {
      id: crypto.randomBytes(8).toString("hex"),
      title: text.replace(/\s+/g, " ").slice(0, 42) || `Agente ${sessions.length + 1}`,
      command: rt.command,
      agentName: rt.agentName || undefined,
      agentVersion: rt.agentVersion || undefined,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      messages: [],
    };
    sessions = [session, ...sessions];
  } else if (session.messages.length === 0 && /^Agente \d+$/.test(session.title)) {
    session.title = text.replace(/\s+/g, " ").slice(0, 42) || session.title;
  }

  // Cria sessão ACP remota (`session/new`) se esta conversa ainda não possui acpSessionId nesta instância
  if (!session.acpSessionId) {
    const newSessResp = await rt.connection.agent.request(AGENT_METHODS.session_new, {
      cwd: meta.containerWorkDir || DEFAULT_CONTAINER_WORKDIR,
      mcpServers: [],
    });
    session.acpSessionId = newSessResp.sessionId;
    session.agentName = rt.agentName || session.agentName;
    session.agentVersion = rt.agentVersion || session.agentVersion;
  }

  const attachedFiles = (params.attachedFiles || [])
    .filter((f) => f && typeof f.relativePath === "string" && f.relativePath.trim())
    .slice(0, 8);

  const userMsg: IdeAcpMessage = {
    id: `acpmsg_${crypto.randomBytes(6).toString("hex")}`,
    role: "user",
    content: text,
    attachedFiles:
      attachedFiles.length > 0
        ? attachedFiles.map((f) => ({
            relativePath: f.relativePath.trim(),
            name: f.name || path.posix.basename(f.relativePath.trim()),
          }))
        : undefined,
    createdAt: Date.now(),
  };

  const assistantMsg: IdeAcpMessage = {
    id: `acpmsg_${crypto.randomBytes(6).toString("hex")}`,
    role: "assistant",
    content: "",
    createdAt: Date.now(),
  };

  session.messages.push(userMsg, assistantMsg);
  session.updatedAt = Date.now();
  await writeAcpSessions(meta.workspaceId, meta.id, sessions);

  rt.activeLocalSessionId = session.id;
  rt.activeAssistantMessageId = assistantMsg.id;
  rt.state = "busy";

  broadcastAcpEvent(meta.id, {
    type: "turn_started",
    session,
    status: getIdeAcpRuntimeStatus(meta.id, meta.workspaceId),
  });

  // Monta blocos de conteúdo ACP (texto + arquivos abertos anexados como recursos `resource`)
  const promptBlocks: ContentBlock[] = [{ type: "text", text }];
  const rootPrefix = (meta.containerWorkDir || DEFAULT_CONTAINER_WORKDIR).replace(/\/+$/, "");
  for (const f of attachedFiles) {
    const cleanRel = f.relativePath.trim().replace(/^\/+/, "");
    const containerFilePath = `${rootPrefix}/${cleanRel}`;
    const trimmedContent =
      f.content.length > MAX_ATTACHED_FILE_CHARS
        ? f.content.slice(0, MAX_ATTACHED_FILE_CHARS) + "\n... (truncado)"
        : f.content;
    promptBlocks.push({
      type: "resource",
      resource: {
        uri: pathToFileURL(containerFilePath).toString(),
        mimeType: "text/plain",
        text: trimmedContent,
      },
    });
  }

  try {
    const promptResp = await rt.connection.agent.request(AGENT_METHODS.session_prompt, {
      sessionId: session.acpSessionId,
      prompt: promptBlocks,
    });

    // Aguarda últimos `session/update` enfileirados serem persistidos
    await new Promise((r) => setTimeout(r, 30));

    const latestSessions = readAcpSessionsSync(meta.workspaceId, meta.id);
    const latestSession = latestSessions.find((s) => s.id === session!.id) || session;
    const latestAssistant = latestSession.messages.find((m) => m.id === assistantMsg.id);
    if (latestAssistant) {
      latestAssistant.stopReason = String(promptResp?.stopReason || "end_turn");
    }
    latestSession.updatedAt = Date.now();
    await writeAcpSessions(meta.workspaceId, meta.id, latestSessions);

    rt.state = "ready";
    rt.activeAssistantMessageId = null;

    const status = getIdeAcpRuntimeStatus(meta.id, meta.workspaceId);
    broadcastAcpEvent(meta.id, {
      type: "turn_completed",
      session: latestSession,
      stopReason: String(promptResp?.stopReason || "end_turn"),
      status,
    });

    return {
      session: latestSession,
      sessions: readAcpSessionsSync(meta.workspaceId, meta.id),
      status,
      stopReason: String(promptResp?.stopReason || "end_turn"),
    };
  } catch (err: any) {
    if (!rt.disposed) {
      rt.state = "ready";
      rt.activeAssistantMessageId = null;
    }
    const errMsg = err?.message || "Erro ao executar prompt no agente ACP.";
    broadcastAcpEvent(meta.id, {
      type: "error",
      message: errMsg,
      status: getIdeAcpRuntimeStatus(meta.id, meta.workspaceId),
    });
    throw new RouteError(502, errMsg);
  }
}

export function resolveIdeAcpPermission(
  serviceId: string,
  params: {
    requestId: string;
    optionId?: string;
    cancelled?: boolean;
  }
): { ok: true; status: IdeAcpRuntimeStatus } {
  const meta = findAppServiceFastMetaByServiceId(serviceId);
  const rt = activeRuntimeByService.get(meta.id);
  if (!rt) {
    throw new RouteError(404, "Nenhum agente ACP ativo para este serviço.");
  }
  const pending = rt.pendingPermissions.get(params.requestId);
  if (!pending) {
    throw new RouteError(404, "Solicitação de permissão ACP não encontrada ou já respondida.");
  }
  rt.pendingPermissions.delete(params.requestId);

  if (params.cancelled || !params.optionId) {
    pending.item.status = "cancelled";
    pending.resolve({ outcome: { outcome: "cancelled" } });
  } else {
    pending.item.status = "resolved";
    pending.item.selectedOptionId = params.optionId;
    pending.resolve({
      outcome: {
        outcome: "selected",
        optionId: params.optionId,
      },
    });
  }

  const status = getIdeAcpRuntimeStatus(meta.id, meta.workspaceId);
  broadcastAcpEvent(meta.id, {
    type: "permission_resolved",
    requestId: params.requestId,
    optionId: params.optionId || null,
    cancelled: Boolean(params.cancelled || !params.optionId),
    status,
  });

  return { ok: true, status };
}

export async function cancelIdeAcpTurn(serviceId: string, localSessionId?: string): Promise<void> {
  const meta = findAppServiceFastMetaByServiceId(serviceId);
  const rt = activeRuntimeByService.get(meta.id);
  if (!rt || !rt.connection) return;

  // Cancela qualquer permissão pendente imediatamente
  for (const [reqId, pending] of Array.from(rt.pendingPermissions.entries())) {
    rt.pendingPermissions.delete(reqId);
    pending.item.status = "cancelled";
    try {
      pending.resolve({ outcome: { outcome: "cancelled" } });
    } catch {
      // ignora
    }
  }

  const sessions = readAcpSessionsSync(meta.workspaceId, meta.id);
  const targetId = localSessionId || rt.activeLocalSessionId;
  const session = sessions.find((s) => s.id === targetId);
  if (session?.acpSessionId) {
    try {
      await rt.connection.agent.notify(AGENT_METHODS.session_cancel, {
        sessionId: session.acpSessionId,
      });
    } catch {
      // ignora
    }
  }
}

export async function restartIdeAcpRuntime(serviceId: string): Promise<IdeAcpRuntimeStatus> {
  const meta = findAppServiceFastMetaByServiceId(serviceId);
  terminateAcpRuntimeForService(meta.id, "Reinicio solicitado pelo usuário");
  // Limpa acpSessionId das sessões salvas pois o novo processo criará novos IDs
  const sessions = readAcpSessionsSync(meta.workspaceId, meta.id);
  let changed = false;
  for (const s of sessions) {
    if (s.acpSessionId) {
      delete s.acpSessionId;
      changed = true;
    }
  }
  if (changed) {
    await writeAcpSessions(meta.workspaceId, meta.id, sessions);
  }
  await ensureActiveAcpRuntime(meta.id);
  return getIdeAcpRuntimeStatus(meta.id, meta.workspaceId);
}

// ===========================================================
// WebSocket de Streaming em Tempo Real (/ws/ide/:serviceId/acp)
// ===========================================================

const ACP_WS_PATH_REGEX = /^\/ws\/ide\/([^/]+)\/acp$/i;

function rejectUpgrade(socket: Duplex, statusLine: string): void {
  try {
    socket.write(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\n\r\n`);
  } catch {
    // ignora
  }
  socket.destroy();
}

export function attachIdeAcpWebSocketServer(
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

    const match = ACP_WS_PATH_REGEX.exec(parsedUrl.pathname);
    if (!match) return;

    let rawServiceId: string;
    try {
      rawServiceId = decodeURIComponent(match[1]);
    } catch {
      rejectUpgrade(socket, "400 Bad Request");
      return;
    }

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

      let meta: AppServiceFastMeta;
      try {
        meta = findAppServiceFastMetaByServiceId(rawServiceId);
      } catch {
        rejectUpgrade(socket, "404 Not Found");
        return;
      }

      wss.handleUpgrade(req, socket, head, (ws) => {
        let set = activeAcpWsByService.get(meta.id);
        if (!set) {
          set = new Set();
          activeAcpWsByService.set(meta.id, set);
        }
        set.add(ws);
        if (acpWsChangeListener) acpWsChangeListener(meta.id);

        // Envia snapshot inicial imediatamente ao conectar
        try {
          ws.send(
            JSON.stringify({
              type: "status",
              status: getIdeAcpRuntimeStatus(meta.id, meta.workspaceId),
            })
          );
        } catch {
          // ignora
        }

        // Keepalive nativo RFC-6455 (sem polling HTTP)
        let missedPongs = 0;
        const onPong = () => {
          missedPongs = 0;
        };
        ws.on("pong", onPong);
        const pingTimer = setInterval(() => {
          if (ws.readyState !== WebSocket.OPEN) return;
          if (missedPongs >= 2) {
            try {
              ws.terminate();
            } catch {
              // ignora
            }
            return;
          }
          missedPongs++;
          try {
            ws.ping();
          } catch {
            // ignora
          }
        }, 30000);
        pingTimer.unref();

        const cleanup = () => {
          clearInterval(pingTimer);
          ws.off("pong", onPong);
          const s = activeAcpWsByService.get(meta.id);
          if (s) {
            s.delete(ws);
            if (s.size === 0) activeAcpWsByService.delete(meta.id);
          }
          if (acpWsChangeListener) acpWsChangeListener(meta.id);
        };

        ws.on("close", cleanup);
        ws.on("error", cleanup);
      });
    });
  });

  const shutdownAll = () => {
    for (const sid of Array.from(activeRuntimeByService.keys())) {
      terminateAcpRuntimeForService(sid, "Painel encerrado");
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
  };

  server.on("close", shutdownAll);
  registerShutdownHook(shutdownAll);
}
