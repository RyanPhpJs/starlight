import { RouteError } from "@app/router";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { PassThrough, type Duplex } from "node:stream";
import { findAppServiceFastMetaByServiceId } from "./appServices";
import {
  listServiceFiles,
  readServiceTextFile,
  resolveSafeServicePath,
  runServiceFileAction,
  writeServiceTextFile,
} from "./fileManager";
import { ensureIdeShellContainer, touchIdeSessionActivity } from "./ideTerminal";
import { docker, getWorkspaceLspDir } from "./workspaces";

// ===========================================================
// Tipos do Chat LLM da IDE
// ===========================================================

export type IdeChatToolName =
  | "list_files"
  | "read_file"
  | "search_files"
  | "write_file"
  | "edit_file"
  | "delete_file"
  | "run_command";

export type IdeChatToolStatus =
  | "pending_approval"
  | "running"
  | "completed"
  | "denied"
  | "error";

export interface IdeChatToolCall {
  id: string;
  name: IdeChatToolName;
  arguments: Record<string, any>;
  requiresPermission: boolean;
  status: IdeChatToolStatus;
  result?: string;
  error?: string;
  executedAt?: number;
}

export interface IdeChatAttachedFileRef {
  relativePath: string;
  name: string;
}

export interface IdeChatAttachedFileInput {
  relativePath: string;
  name: string;
  content: string;
}

export interface IdeChatMessage {
  id: string;
  role: "user" | "assistant" | "tool";
  content: string;
  attachedFiles?: IdeChatAttachedFileRef[];
  toolCalls?: IdeChatToolCall[];
  toolCallId?: string;
  toolName?: IdeChatToolName;
  createdAt: number;
}

export interface IdeChatSession {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messages: IdeChatMessage[];
}

export interface IdeLlmConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  temperature: number;
  maxTokens: number;
  systemPrompt: string;
  requirePermissionForRead: boolean;
}

export const DEFAULT_IDE_LLM_CONFIG: IdeLlmConfig = {
  baseUrl: "http://127.0.0.1:8080/v1",
  apiKey: "",
  model: "",
  temperature: 0.3,
  maxTokens: 1024,
  systemPrompt: "",
  requirePermissionForRead: false,
};

const VALID_TOOL_NAMES = new Set<IdeChatToolName>([
  "list_files",
  "read_file",
  "search_files",
  "write_file",
  "edit_file",
  "delete_file",
  "run_command",
]);

const MUTATING_TOOLS = new Set<IdeChatToolName>([
  "write_file",
  "edit_file",
  "delete_file",
  "run_command",
]);

const MAX_CHATS_PER_SERVICE = 30;
const MAX_MESSAGES_PER_CHAT = 120;
const MAX_AUTO_TOOL_LOOPS = 4;
const MAX_TOOL_OUTPUT_CHARS = 12000;
const MAX_ATTACHED_FILE_CHARS = 16000;
const COMMAND_TIMEOUT_MS = 30000;
const LLM_FETCH_TIMEOUT_MS = 120000;

// ===========================================================
// Persistência de Configuração LLM e Múltiplos Chats
// ===========================================================

function sanitizeBaseUrl(raw: unknown): string {
  const str = typeof raw === "string" ? raw.trim() : "";
  if (!str) return DEFAULT_IDE_LLM_CONFIG.baseUrl;
  if (!/^https?:\/\//i.test(str)) {
    throw new RouteError(400, "A URL da API LLM deve começar com http:// ou https://.");
  }
  return str.replace(/\/+$/, "");
}

export function sanitizeLlmConfig(raw: unknown): IdeLlmConfig {
  const input = (raw && typeof raw === "object" ? raw : {}) as Record<string, any>;
  let baseUrl = DEFAULT_IDE_LLM_CONFIG.baseUrl;
  if (typeof input.baseUrl === "string" && input.baseUrl.trim()) {
    baseUrl = sanitizeBaseUrl(input.baseUrl);
  }
  const rawTemp = Number(input.temperature);
  const temperature =
    Number.isFinite(rawTemp) && rawTemp >= 0 && rawTemp <= 2
      ? Math.round(rawTemp * 100) / 100
      : DEFAULT_IDE_LLM_CONFIG.temperature;
  const rawMax = Number(input.maxTokens);
  const maxTokens =
    Number.isFinite(rawMax) && rawMax >= 64 && rawMax <= 16384
      ? Math.round(rawMax)
      : DEFAULT_IDE_LLM_CONFIG.maxTokens;

  return {
    baseUrl,
    apiKey: typeof input.apiKey === "string" ? input.apiKey.trim().slice(0, 500) : "",
    model: typeof input.model === "string" ? input.model.trim().slice(0, 200) : "",
    temperature,
    maxTokens,
    systemPrompt:
      typeof input.systemPrompt === "string" ? input.systemPrompt.trim().slice(0, 4000) : "",
    requirePermissionForRead: Boolean(input.requirePermissionForRead),
  };
}

function llmConfigFilePath(workspaceId: string): string {
  return path.join(getWorkspaceLspDir(workspaceId), "llm.json");
}

function chatsFilePath(workspaceId: string, serviceId: string): string {
  const safeSvc = serviceId.replace(/[^a-zA-Z0-9_-]/g, "");
  return path.join(getWorkspaceLspDir(workspaceId), `chats-${safeSvc}.json`);
}

export function getWorkspaceLlmConfig(workspaceId: string): IdeLlmConfig {
  try {
    const file = llmConfigFilePath(workspaceId);
    if (!fs.existsSync(file)) return { ...DEFAULT_IDE_LLM_CONFIG };
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return sanitizeLlmConfig(parsed);
  } catch {
    return { ...DEFAULT_IDE_LLM_CONFIG };
  }
}

export async function saveWorkspaceLlmConfig(
  workspaceId: string,
  rawConfig: unknown
): Promise<IdeLlmConfig> {
  const sanitized = sanitizeLlmConfig(rawConfig);
  const dir = getWorkspaceLspDir(workspaceId);
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(
    llmConfigFilePath(workspaceId),
    JSON.stringify(sanitized, null, 2) + "\n",
    "utf8"
  );
  return sanitized;
}

function readChatsSync(workspaceId: string, serviceId: string): IdeChatSession[] {
  try {
    const file = chatsFilePath(workspaceId, serviceId);
    if (!fs.existsSync(file)) return [];
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((c) => c && typeof c.id === "string" && Array.isArray(c.messages))
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  } catch {
    return [];
  }
}

async function writeChats(
  workspaceId: string,
  serviceId: string,
  chats: IdeChatSession[]
): Promise<void> {
  const dir = getWorkspaceLspDir(workspaceId);
  await fsp.mkdir(dir, { recursive: true });
  const trimmed = chats
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .slice(0, MAX_CHATS_PER_SERVICE)
    .map((c) => ({
      ...c,
      messages: c.messages.slice(-MAX_MESSAGES_PER_CHAT),
    }));
  await fsp.writeFile(
    chatsFilePath(workspaceId, serviceId),
    JSON.stringify(trimmed, null, 2) + "\n",
    "utf8"
  );
}

export function listIdeChats(workspaceId: string, serviceId: string): IdeChatSession[] {
  return readChatsSync(workspaceId, serviceId);
}

export async function createIdeChat(
  workspaceId: string,
  serviceId: string,
  rawTitle?: string
): Promise<IdeChatSession> {
  const chats = readChatsSync(workspaceId, serviceId);
  const now = Date.now();
  const title =
    (typeof rawTitle === "string" && rawTitle.trim().slice(0, 80)) ||
    `Chat ${chats.length + 1}`;
  const session: IdeChatSession = {
    id: crypto.randomBytes(8).toString("hex"),
    title,
    createdAt: now,
    updatedAt: now,
    messages: [],
  };
  await writeChats(workspaceId, serviceId, [session, ...chats]);
  return session;
}

export async function renameIdeChat(
  workspaceId: string,
  serviceId: string,
  chatId: string,
  rawTitle: string
): Promise<IdeChatSession> {
  const title = (rawTitle || "").trim().slice(0, 80);
  if (!title) {
    throw new RouteError(400, "Informe um título válido para o bate-papo.");
  }
  const chats = readChatsSync(workspaceId, serviceId);
  const found = chats.find((c) => c.id === chatId);
  if (!found) {
    throw new RouteError(404, "Bate-papo não encontrado.");
  }
  found.title = title;
  found.updatedAt = Date.now();
  await writeChats(workspaceId, serviceId, chats);
  return found;
}

export async function deleteIdeChat(
  workspaceId: string,
  serviceId: string,
  chatId: string
): Promise<IdeChatSession[]> {
  const chats = readChatsSync(workspaceId, serviceId);
  const next = chats.filter((c) => c.id !== chatId);
  await writeChats(workspaceId, serviceId, next);
  return next;
}

// ===========================================================
// Descoberta de Modelos (llama serve / Ollama / OpenAI API)
// ===========================================================

export async function probeIdeLlmModels(config: IdeLlmConfig): Promise<{
  online: boolean;
  models: string[];
  error: string | null;
}> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (config.apiKey) {
      headers["Authorization"] = `Bearer ${config.apiKey}`;
    }
    const res = await fetch(`${config.baseUrl}/models`, {
      method: "GET",
      headers,
      signal: controller.signal,
    });
    if (!res.ok) {
      return {
        online: false,
        models: [],
        error: `Endpoint respondeu HTTP ${res.status}`,
      };
    }
    const json: any = await res.json();
    const rawList = Array.isArray(json?.data)
      ? json.data
      : Array.isArray(json?.models)
        ? json.models
        : [];
    const models: string[] = [];
    for (const item of rawList) {
      const id =
        typeof item === "string"
          ? item
          : typeof item?.id === "string"
            ? item.id
            : typeof item?.name === "string"
              ? item.name
              : "";
      if (id && !models.includes(id)) {
        models.push(id);
      }
    }
    return { online: true, models, error: null };
  } catch (err: any) {
    return {
      online: false,
      models: [],
      error:
        err?.name === "AbortError"
          ? "Tempo esgotado ao conectar no servidor LLM."
          : err?.message || "Servidor LLM inacessível.",
    };
  } finally {
    clearTimeout(timer);
  }
}

// ===========================================================
// Definição das Tools OpenAI + Parsing Resiliente (LFM / llama.cpp)
// ===========================================================

const IDE_OPENAI_TOOLS = [
  {
    type: "function",
    function: {
      name: "list_files",
      description: "List files and directories in the workspace.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Relative directory path (empty string for workspace root).",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read the text contents of a file in the workspace.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Relative file path (e.g. src/index.ts).",
          },
          startLine: {
            type: "number",
            description: "Optional 1-based start line.",
          },
          endLine: {
            type: "number",
            description: "Optional 1-based end line.",
          },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search_files",
      description: "Search for filenames or text matches across workspace files.",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Search query text.",
          },
          path: {
            type: "string",
            description: "Optional relative subdirectory to search inside.",
          },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description: "Create or overwrite a text file in the workspace.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Relative file path to write.",
          },
          content: {
            type: "string",
            description: "Full text content to write to the file.",
          },
        },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "edit_file",
      description: "Replace an exact text snippet inside an existing workspace file.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Relative file path to edit.",
          },
          target: {
            type: "string",
            description: "Exact existing text to replace.",
          },
          replacement: {
            type: "string",
            description: "Replacement text.",
          },
        },
        required: ["path", "target", "replacement"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "delete_file",
      description: "Delete a file or directory in the workspace.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Relative path to delete.",
          },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_command",
      description: "Execute a shell command inside the workspace IDE container.",
      parameters: {
        type: "object",
        properties: {
          command: {
            type: "string",
            description: "Shell command to execute (e.g. node -v, npm test, ls -la).",
          },
          cwd: {
            type: "string",
            description: "Optional relative working directory.",
          },
        },
        required: ["command"],
      },
    },
  },
];

function toolRequiresPermission(name: IdeChatToolName, config: IdeLlmConfig): boolean {
  if (MUTATING_TOOLS.has(name)) return true;
  return Boolean(config.requirePermissionForRead);
}

function parsePythonStyleKwargs(rawArgs: string): Record<string, any> {
  const out: Record<string, any> = {};
  const trimmed = rawArgs.trim();
  if (!trimmed) return out;
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") return parsed;
    } catch {
      // continua para parser key=value
    }
  }
  const re = /([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|(-?\d+(?:\.\d+)?)|(true|false))/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(trimmed)) !== null) {
    const key = m[1];
    if (m[2] !== undefined) {
      out[key] = m[2].replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    } else if (m[3] !== undefined) {
      out[key] = m[3].replace(/\\n/g, "\n").replace(/\\'/g, "'").replace(/\\\\/g, "\\");
    } else if (m[4] !== undefined) {
      out[key] = Number(m[4]);
    } else if (m[5] !== undefined) {
      out[key] = m[5] === "true";
    }
  }
  return out;
}

function tryParseJsonObject(raw: string): Record<string, any> | null {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    // ignora
  }
  return null;
}

/**
 * Extrai tool calls tanto do campo padrão OpenAI `message.tool_calls`
 * quanto de formatos de texto emitidos por modelos pequenos (LFM / Hermes `<tool_call>`).
 */
export function extractToolCallsFromCompletion(
  message: any,
  config: IdeLlmConfig
): { content: string; toolCalls: IdeChatToolCall[] } {
  let content = typeof message?.content === "string" ? message.content : "";
  const toolCalls: IdeChatToolCall[] = [];

  // 1. Formato nativo OpenAI / llama.cpp --jinja
  if (Array.isArray(message?.tool_calls) && message.tool_calls.length > 0) {
    for (const tc of message.tool_calls) {
      const fnName = String(tc?.function?.name || tc?.name || "").trim() as IdeChatToolName;
      if (!VALID_TOOL_NAMES.has(fnName)) continue;
      let args: Record<string, any> = {};
      const rawArgs = tc?.function?.arguments ?? tc?.arguments;
      if (typeof rawArgs === "string") {
        args = tryParseJsonObject(rawArgs) || parsePythonStyleKwargs(rawArgs);
      } else if (rawArgs && typeof rawArgs === "object") {
        args = rawArgs;
      }
      toolCalls.push({
        id:
          typeof tc?.id === "string" && tc.id.trim()
            ? tc.id.trim()
            : `tc_${crypto.randomBytes(6).toString("hex")}`,
        name: fnName,
        arguments: args,
        requiresPermission: toolRequiresPermission(fnName, config),
        status: "pending_approval",
      });
    }
  }

  // 2. Fallback: tags LFM <|tool_call_start|>[func(k="v")]<|tool_call_end|>
  if (toolCalls.length === 0 && content.includes("<|tool_call_start|>")) {
    const lfmRe = /<\|tool_call_start\|>([\s\S]*?)<\|tool_call_end\|>/g;
    let match: RegExpExecArray | null;
    while ((match = lfmRe.exec(content)) !== null) {
      const inner = match[1].trim().replace(/^\[/, "").replace(/\]$/, "").trim();
      // Tenta formato JSON primeiro
      const asJson = tryParseJsonObject(inner);
      if (asJson && VALID_TOOL_NAMES.has(asJson.name)) {
        const fnName = asJson.name as IdeChatToolName;
        toolCalls.push({
          id: `tc_${crypto.randomBytes(6).toString("hex")}`,
          name: fnName,
          arguments:
            asJson.arguments && typeof asJson.arguments === "object"
              ? asJson.arguments
              : {},
          requiresPermission: toolRequiresPermission(fnName, config),
          status: "pending_approval",
        });
        continue;
      }
      // Formato LFM pythonic: read_file(path="index.ts")
      const callRe = /([a-zA-Z_][a-zA-Z0-9_]*)\s*\(([\s\S]*?)\)(?:\s*,|$)/g;
      let cm: RegExpExecArray | null;
      while ((cm = callRe.exec(inner)) !== null) {
        const fnName = cm[1].trim() as IdeChatToolName;
        if (!VALID_TOOL_NAMES.has(fnName)) continue;
        toolCalls.push({
          id: `tc_${crypto.randomBytes(6).toString("hex")}`,
          name: fnName,
          arguments: parsePythonStyleKwargs(cm[2]),
          requiresPermission: toolRequiresPermission(fnName, config),
          status: "pending_approval",
        });
      }
    }
    if (toolCalls.length > 0) {
      content = content.replace(lfmRe, "").trim();
    }
  }

  // 3. Fallback: blocos <tool_call>{ "name": "...", "arguments": {...} }</tool_call>
  if (toolCalls.length === 0 && content.includes("<tool_call>")) {
    const tagRe = /<tool_call>([\s\S]*?)<\/tool_call>/gi;
    let m: RegExpExecArray | null;
    while ((m = tagRe.exec(content)) !== null) {
      const parsed = tryParseJsonObject(m[1].trim());
      const fnName = String(parsed?.name || parsed?.tool || "").trim() as IdeChatToolName;
      if (parsed && VALID_TOOL_NAMES.has(fnName)) {
        const args =
          parsed.arguments && typeof parsed.arguments === "object"
            ? parsed.arguments
            : parsed.args && typeof parsed.args === "object"
              ? parsed.args
              : {};
        toolCalls.push({
          id: `tc_${crypto.randomBytes(6).toString("hex")}`,
          name: fnName,
          arguments: args,
          requiresPermission: toolRequiresPermission(fnName, config),
          status: "pending_approval",
        });
      }
    }
    if (toolCalls.length > 0) {
      content = content.replace(tagRe, "").trim();
    }
  }

  return { content: content.trim(), toolCalls };
}

// ===========================================================
// Execução Sandbox das Tools (Arquivos + Comandos no Container)
// ===========================================================

async function searchWorkspaceFiles(
  serviceId: string,
  query: string,
  subPath?: string
): Promise<string> {
  const meta = findAppServiceFastMetaByServiceId(serviceId);
  const resolved = resolveSafeServicePath(meta, subPath);
  const rootHost = resolved.fullPath;
  const normQuery = query.trim().toLowerCase();
  if (!normQuery) return "Informe um termo para busca.";

  const IGNORE_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", "__pycache__"]);
  const matches: string[] = [];
  let visitedFiles = 0;

  async function walk(dirHost: string, dirRel: string) {
    if (matches.length >= 40 || visitedFiles >= 300) return;
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(dirHost, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (matches.length >= 40 || visitedFiles >= 300) return;
      if (IGNORE_DIRS.has(ent.name)) continue;
      const childHost = path.join(dirHost, ent.name);
      const childRel = dirRel ? `${dirRel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        await walk(childHost, childRel);
      } else if (ent.isFile()) {
        visitedFiles++;
        if (ent.name.toLowerCase().includes(normQuery)) {
          matches.push(`[arquivo] ${childRel}`);
        }
        try {
          const st = await fsp.stat(childHost);
          if (st.size > 256 * 1024) continue;
          const buf = await fsp.readFile(childHost);
          if (buf.includes(0)) continue; // ignora binário
          const lines = buf.toString("utf8").split("\n");
          for (let i = 0; i < lines.length; i++) {
            if (lines[i].toLowerCase().includes(normQuery)) {
              matches.push(`${childRel}:${i + 1}: ${lines[i].trim().slice(0, 140)}`);
              if (matches.length >= 40) return;
            }
          }
        } catch {
          // ignora arquivo ilegível
        }
      }
    }
  }

  await walk(rootHost, resolved.relativePath);
  if (matches.length === 0) {
    return `Nenhuma ocorrência encontrada para "${query}".`;
  }
  return matches.join("\n");
}

async function runCommandInIdeContainer(
  serviceId: string,
  command: string,
  cwdRel?: string
): Promise<string> {
  const trimmedCmd = (command || "").trim();
  if (!trimmedCmd) {
    throw new Error("Comando vazio.");
  }
  const meta = findAppServiceFastMetaByServiceId(serviceId);
  const resolvedCwd = resolveSafeServicePath(meta, cwdRel);
  touchIdeSessionActivity(serviceId);
  const inIdeContainer = process.env.IDE_RUNNING_IN_CONTAINER === "1";
  const containerInfo = inIdeContainer
    ? null
    : await ensureIdeShellContainer(serviceId);

  const outChunks: Buffer[] = [];
  const errChunks: Buffer[] = [];
  let totalBytes = 0;
  const pushChunk = (arr: Buffer[], chunk: Buffer) => {
    if (totalBytes >= MAX_TOOL_OUTPUT_CHARS * 2) return;
    totalBytes += chunk.length;
    arr.push(chunk);
  };

  let timedOut = false;
  let exitCode: number | null = null;

  if (process.env.IDE_RUNNING_IN_CONTAINER === "1") {
    const cwdDir = fs.existsSync(resolvedCwd.fullPath) ? resolvedCwd.fullPath : meta.workDir;
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const child = spawn("/bin/sh", ["-c", trimmedCmd], {
        cwd: cwdDir,
        env: { ...process.env, NO_COLOR: "1", TERM: "dumb" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        finish();
      }, COMMAND_TIMEOUT_MS);

      child.stdout.on("data", (c: Buffer) => pushChunk(outChunks, c));
      child.stderr.on("data", (c: Buffer) => pushChunk(errChunks, c));
      child.on("close", (code) => {
        exitCode = typeof code === "number" ? code : 0;
        finish();
      });
      child.on("error", () => finish());
    });
  } else {
    const container = docker.getContainer(containerInfo!.containerName);
    const exec = await container.exec({
      Cmd: ["/bin/sh", "-c", trimmedCmd],
      AttachStdin: false,
      AttachStdout: true,
      AttachStderr: true,
      Tty: false,
      WorkingDir: resolvedCwd.displayPath,
      Env: ["NO_COLOR=1", "TERM=dumb"],
    });

    const stream: Duplex = await exec.start({ hijack: true, stdin: false, Tty: false });
    const stdoutPass = new PassThrough();
    const stderrPass = new PassThrough();
    docker.modem.demuxStream(stream, stdoutPass, stderrPass);

    stdoutPass.on("data", (c: Buffer) => pushChunk(outChunks, c));
    stderrPass.on("data", (c: Buffer) => pushChunk(errChunks, c));

    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          stream.destroy();
        } catch {
          // ignora
        }
        finish();
      }, COMMAND_TIMEOUT_MS);

      stream.on("end", finish);
      stream.on("close", finish);
      stream.on("error", finish);
    });

    try {
      const inspect = await exec.inspect();
      if (typeof inspect?.ExitCode === "number") exitCode = inspect.ExitCode;
    } catch {
      // ignora
    }
  }

  const stdout = Buffer.concat(outChunks).toString("utf8").trim();
  const stderr = Buffer.concat(errChunks).toString("utf8").trim();
  const parts: string[] = [];
  if (timedOut) {
    parts.push(`[timeout após ${COMMAND_TIMEOUT_MS / 1000}s]`);
  }
  if (exitCode !== null) {
    parts.push(`exit_code: ${exitCode}`);
  }
  if (stdout) {
    parts.push(`stdout:\n${stdout}`);
  }
  if (stderr) {
    parts.push(`stderr:\n${stderr}`);
  }
  if (!stdout && !stderr && !timedOut) {
    parts.push("(comando executado sem saída)");
  }
  return parts.join("\n").slice(0, MAX_TOOL_OUTPUT_CHARS);
}

async function executeIdeToolCall(
  serviceId: string,
  call: IdeChatToolCall
): Promise<{ output: string; mutatedPath?: string }> {
  const meta = findAppServiceFastMetaByServiceId(serviceId);
  const args = call.arguments || {};

  if (call.name === "list_files") {
    const rel = typeof args.path === "string" ? args.path : "";
    const res = await listServiceFiles(meta.workspaceId, meta.id, rel);
    if (res.entries.length === 0) {
      return { output: `Diretório "${res.currentDisplayPath}" está vazio.` };
    }
    const lines = res.entries
      .slice(0, 120)
      .map(
        (e) =>
          `${e.isDirectory ? "[DIR] " : "[FILE]"} ${e.relativePath}${e.isDirectory ? "/" : ` (${e.size} B)`}`
      );
    return {
      output: `Diretório: ${res.currentDisplayPath}\n${lines.join("\n")}`.slice(
        0,
        MAX_TOOL_OUTPUT_CHARS
      ),
    };
  }

  if (call.name === "read_file") {
    const rel = typeof args.path === "string" ? args.path.trim() : "";
    if (!rel) throw new Error('Parâmetro "path" é obrigatório em read_file.');
    const file = await readServiceTextFile(meta.workspaceId, meta.id, rel);
    const allLines = file.content.split("\n");
    const start =
      typeof args.startLine === "number" && args.startLine >= 1
        ? Math.floor(args.startLine)
        : 1;
    const end =
      typeof args.endLine === "number" && args.endLine >= start
        ? Math.min(allLines.length, Math.floor(args.endLine))
        : Math.min(allLines.length, start + 249);
    const sliced = allLines
      .slice(start - 1, end)
      .map((line, idx) => `${start + idx}: ${line}`)
      .join("\n");
    const footer =
      end < allLines.length
        ? `\n... (mostrando linhas ${start}-${end} de ${allLines.length})`
        : "";
    return {
      output: `Arquivo: ${file.relativePath}\n${sliced}${footer}`.slice(
        0,
        MAX_TOOL_OUTPUT_CHARS
      ),
    };
  }

  if (call.name === "search_files") {
    const query = typeof args.query === "string" ? args.query : "";
    const subPath = typeof args.path === "string" ? args.path : undefined;
    const out = await searchWorkspaceFiles(meta.id, query, subPath);
    return { output: out.slice(0, MAX_TOOL_OUTPUT_CHARS) };
  }

  if (call.name === "write_file") {
    const rel = typeof args.path === "string" ? args.path.trim() : "";
    const content = typeof args.content === "string" ? args.content : "";
    if (!rel) throw new Error('Parâmetro "path" é obrigatório em write_file.');
    const saved = await writeServiceTextFile(meta.workspaceId, meta.id, rel, content);
    return {
      output: `Arquivo "${saved.relativePath}" salvo com sucesso (${saved.size} bytes).`,
      mutatedPath: saved.relativePath,
    };
  }

  if (call.name === "edit_file") {
    const rel = typeof args.path === "string" ? args.path.trim() : "";
    const target = typeof args.target === "string" ? args.target : "";
    const replacement = typeof args.replacement === "string" ? args.replacement : "";
    if (!rel || !target) {
      throw new Error('Parâmetros "path" e "target" são obrigatórios em edit_file.');
    }
    const file = await readServiceTextFile(meta.workspaceId, meta.id, rel);
    if (!file.content.includes(target)) {
      throw new Error(`Trecho alvo não encontrado em "${rel}".`);
    }
    const updated = file.content.replace(target, replacement);
    const saved = await writeServiceTextFile(
      meta.workspaceId,
      meta.id,
      file.relativePath,
      updated
    );
    return {
      output: `Arquivo "${saved.relativePath}" atualizado com sucesso (${saved.size} bytes).`,
      mutatedPath: saved.relativePath,
    };
  }

  if (call.name === "delete_file") {
    const rel = typeof args.path === "string" ? args.path.trim() : "";
    if (!rel) throw new Error('Parâmetro "path" é obrigatório em delete_file.');
    const res = await runServiceFileAction(meta.workspaceId, meta.id, {
      action: "delete",
      paths: [rel],
    });
    return {
      output: res.message || `Removido com sucesso: ${rel}.`,
      mutatedPath: rel,
    };
  }

  if (call.name === "run_command") {
    const cmd = typeof args.command === "string" ? args.command : "";
    const cwd = typeof args.cwd === "string" ? args.cwd : undefined;
    const output = await runCommandInIdeContainer(meta.id, cmd, cwd);
    return { output };
  }

  throw new Error(`Tool desconhecida: ${String(call.name)}`);
}

// ===========================================================
// Chamada à API OpenAI-Compatible (llama serve / Ollama / etc.)
// ===========================================================

function buildSystemPrompt(
  serviceName: string,
  containerWorkDir: string,
  customPrompt: string,
  attachedFiles?: IdeChatAttachedFileInput[]
): string {
  const parts: string[] = [
    `You are the coding assistant inside Starlight IDE for service "${serviceName}" (workdir: ${containerWorkDir}).`,
    "Reply concisely in the user's language.",
    "Always call the provided tools directly when asked to list, read, search, create, edit, or delete files, or run commands. Do not ask for confirmation in plain text—the IDE automatically prompts the user for permission before executing sensitive tools.",
  ];

  if (customPrompt) {
    parts.push(`Instruções adicionais do usuário:\n${customPrompt}`);
  }

  if (attachedFiles && attachedFiles.length > 0) {
    const blocks: string[] = [];
    for (const f of attachedFiles.slice(0, 8)) {
      const content =
        f.content.length > MAX_ATTACHED_FILE_CHARS
          ? f.content.slice(0, MAX_ATTACHED_FILE_CHARS) + "\n... (truncado)"
          : f.content;
      blocks.push(`--- ARQUIVO ABERTO ANEXADO: ${f.relativePath} ---\n${content}\n--- FIM DE ${f.relativePath} ---`);
    }
    parts.push(
      `Arquivos abertos no editor enviados como contexto para esta solicitação:\n\n${blocks.join("\n\n")}`
    );
  }

  return parts.join("\n\n");
}

function buildOpenAiMessages(
  chat: IdeChatSession,
  systemPrompt: string
): Array<Record<string, any>> {
  const out: Array<Record<string, any>> = [{ role: "system", content: systemPrompt }];
  const recent = chat.messages.slice(-30);

  for (const m of recent) {
    if (m.role === "user") {
      out.push({ role: "user", content: m.content });
    } else if (m.role === "assistant") {
      const msgObj: Record<string, any> = {
        role: "assistant",
        content: m.content || "",
      };
      if (m.toolCalls && m.toolCalls.length > 0) {
        msgObj.tool_calls = m.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: {
            name: tc.name,
            arguments: JSON.stringify(tc.arguments || {}),
          },
        }));
      }
      out.push(msgObj);
    } else if (m.role === "tool") {
      out.push({
        role: "tool",
        tool_call_id: m.toolCallId || "tool",
        name: m.toolName || "tool",
        content: m.content || "",
      });
    }
  }

  return out;
}

async function resolveModelName(config: IdeLlmConfig): Promise<string> {
  if (config.model) return config.model;
  const probe = await probeIdeLlmModels(config);
  if (probe.online && probe.models.length > 0) {
    return probe.models[0];
  }
  return "local-model";
}

async function callLlmCompletion(
  config: IdeLlmConfig,
  messages: Array<Record<string, any>>
): Promise<{ content: string; toolCalls: IdeChatToolCall[]; usedModel: string }> {
  const model = await resolveModelName(config);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LLM_FETCH_TIMEOUT_MS);

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (config.apiKey) {
    headers["Authorization"] = `Bearer ${config.apiKey}`;
  }

  try {
    const body = {
      model,
      messages,
      tools: IDE_OPENAI_TOOLS,
      tool_choice: "auto",
      temperature: config.temperature,
      max_tokens: config.maxTokens,
      stream: false,
    };

    const res = await fetch(`${config.baseUrl}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new RouteError(
        502,
        `Erro na API LLM (HTTP ${res.status}): ${errText.slice(0, 260) || "verifique se o servidor llama está rodando."}`
      );
    }

    const json: any = await res.json();
    const choice = Array.isArray(json?.choices) ? json.choices[0] : null;
    if (!choice || !choice.message) {
      throw new RouteError(502, "Resposta inesperada do servidor LLM (choices vazio).");
    }

    const parsed = extractToolCallsFromCompletion(choice.message, config);
    return {
      content: parsed.content,
      toolCalls: parsed.toolCalls,
      usedModel: typeof json?.model === "string" && json.model ? json.model : model,
    };
  } catch (err: any) {
    if (err instanceof RouteError) throw err;
    if (err?.name === "AbortError") {
      throw new RouteError(504, "Tempo esgotado aguardando resposta do LLM.");
    }
    throw new RouteError(
      502,
      `Não foi possível conectar ao LLM em ${config.baseUrl}: ${err?.message || "erro de rede"}`
    );
  } finally {
    clearTimeout(timer);
  }
}

// ===========================================================
// Loop de Conversa + Aprovação de Permissão
// ===========================================================

async function runAssistantSteps(
  serviceId: string,
  workspaceId: string,
  serviceName: string,
  containerWorkDir: string,
  chat: IdeChatSession,
  config: IdeLlmConfig,
  attachedFiles?: IdeChatAttachedFileInput[]
): Promise<{
  chat: IdeChatSession;
  pendingApproval: boolean;
  mutatedFiles: string[];
  usedModel: string;
}> {
  const mutatedFiles: string[] = [];
  let usedModel = config.model || "";

  for (let step = 0; step < MAX_AUTO_TOOL_LOOPS; step++) {
    const sysPrompt = buildSystemPrompt(
      serviceName,
      containerWorkDir,
      config.systemPrompt,
      step === 0 ? attachedFiles : undefined
    );
    const messages = buildOpenAiMessages(chat, sysPrompt);
    const llmRes = await callLlmCompletion(config, messages);
    usedModel = llmRes.usedModel;

    const assistantMsg: IdeChatMessage = {
      id: `msg_${crypto.randomBytes(6).toString("hex")}`,
      role: "assistant",
      content: llmRes.content,
      toolCalls: llmRes.toolCalls.length > 0 ? llmRes.toolCalls : undefined,
      createdAt: Date.now(),
    };

    chat.messages.push(assistantMsg);
    chat.updatedAt = Date.now();

    if (!assistantMsg.toolCalls || assistantMsg.toolCalls.length === 0) {
      return { chat, pendingApproval: false, mutatedFiles, usedModel };
    }

    // Se alguma tool exigir permissão, pausa e aguarda decisão do usuário na UI
    const needsApproval = assistantMsg.toolCalls.some((tc) => tc.requiresPermission);
    if (needsApproval) {
      for (const tc of assistantMsg.toolCalls) {
        tc.status = "pending_approval";
      }
      return { chat, pendingApproval: true, mutatedFiles, usedModel };
    }

    // Todas as tools deste turno são leitura auto-aprovada -> executa e devolve ao LLM
    for (const tc of assistantMsg.toolCalls) {
      tc.status = "running";
      try {
        const execRes = await executeIdeToolCall(serviceId, tc);
        tc.status = "completed";
        tc.result = execRes.output;
        tc.executedAt = Date.now();
        if (execRes.mutatedPath && !mutatedFiles.includes(execRes.mutatedPath)) {
          mutatedFiles.push(execRes.mutatedPath);
        }
        chat.messages.push({
          id: `msg_${crypto.randomBytes(6).toString("hex")}`,
          role: "tool",
          toolCallId: tc.id,
          toolName: tc.name,
          content: execRes.output,
          createdAt: Date.now(),
        });
      } catch (err: any) {
        const errMsg = err?.message || "Erro ao executar ferramenta.";
        tc.status = "error";
        tc.error = errMsg;
        tc.result = `Erro: ${errMsg}`;
        tc.executedAt = Date.now();
        chat.messages.push({
          id: `msg_${crypto.randomBytes(6).toString("hex")}`,
          role: "tool",
          toolCallId: tc.id,
          toolName: tc.name,
          content: `Erro: ${errMsg}`,
          createdAt: Date.now(),
        });
      }
    }
    chat.updatedAt = Date.now();
  }

  return { chat, pendingApproval: false, mutatedFiles, usedModel };
}

export async function sendIdeChatMessage(
  serviceId: string,
  params: {
    chatId?: string;
    message: string;
    attachedFiles?: IdeChatAttachedFileInput[];
    configOverride?: unknown;
  }
): Promise<{
  chat: IdeChatSession;
  chats: IdeChatSession[];
  pendingApproval: boolean;
  mutatedFiles: string[];
  usedModel: string;
}> {
  const meta = findAppServiceFastMetaByServiceId(serviceId);
  const userText = (params.message || "").trim();
  if (!userText) {
    throw new RouteError(400, "Digite uma mensagem para enviar ao LLM.");
  }

  const config =
    params.configOverride !== undefined
      ? sanitizeLlmConfig(params.configOverride)
      : getWorkspaceLlmConfig(meta.workspaceId);

  let chats = readChatsSync(meta.workspaceId, meta.id);
  let chat = params.chatId ? chats.find((c) => c.id === params.chatId) : undefined;
  if (!chat) {
    const autoTitle = userText.replace(/\s+/g, " ").slice(0, 42);
    chat = {
      id: crypto.randomBytes(8).toString("hex"),
      title: autoTitle || `Chat ${chats.length + 1}`,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      messages: [],
    };
    chats = [chat, ...chats];
  } else if (chat.messages.length === 0 && /^Chat \d+$/.test(chat.title)) {
    chat.title = userText.replace(/\s+/g, " ").slice(0, 42) || chat.title;
  }

  const attachedRefs: IdeChatAttachedFileRef[] = (params.attachedFiles || [])
    .filter((f) => f && typeof f.relativePath === "string" && f.relativePath.trim())
    .slice(0, 8)
    .map((f) => ({
      relativePath: f.relativePath.trim(),
      name: f.name || path.posix.basename(f.relativePath.trim()),
    }));

  chat.messages.push({
    id: `msg_${crypto.randomBytes(6).toString("hex")}`,
    role: "user",
    content: userText,
    attachedFiles: attachedRefs.length > 0 ? attachedRefs : undefined,
    createdAt: Date.now(),
  });
  chat.updatedAt = Date.now();
  await writeChats(meta.workspaceId, meta.id, chats);

  const stepRes = await runAssistantSteps(
    meta.id,
    meta.workspaceId,
    meta.name,
    meta.containerWorkDir,
    chat,
    config,
    params.attachedFiles
  );

  await writeChats(meta.workspaceId, meta.id, chats);
  return {
    chat: stepRes.chat,
    chats: readChatsSync(meta.workspaceId, meta.id),
    pendingApproval: stepRes.pendingApproval,
    mutatedFiles: stepRes.mutatedFiles,
    usedModel: stepRes.usedModel,
  };
}

export async function decideIdeChatToolPermission(
  serviceId: string,
  params: {
    chatId: string;
    messageId: string;
    toolCallId: string;
    approved: boolean;
  }
): Promise<{
  chat: IdeChatSession;
  chats: IdeChatSession[];
  pendingApproval: boolean;
  mutatedFiles: string[];
  usedModel: string;
}> {
  const meta = findAppServiceFastMetaByServiceId(serviceId);
  const config = getWorkspaceLlmConfig(meta.workspaceId);
  const chats = readChatsSync(meta.workspaceId, meta.id);
  const chat = chats.find((c) => c.id === params.chatId);
  if (!chat) {
    throw new RouteError(404, "Bate-papo não encontrado.");
  }

  const assistantMsg = chat.messages.find(
    (m) => m.id === params.messageId && m.role === "assistant"
  );
  if (!assistantMsg || !Array.isArray(assistantMsg.toolCalls)) {
    throw new RouteError(404, "Mensagem com ferramenta não encontrada.");
  }

  const targetCall = assistantMsg.toolCalls.find((tc) => tc.id === params.toolCallId);
  if (!targetCall) {
    throw new RouteError(404, "Chamada de ferramenta não encontrada.");
  }
  if (targetCall.status !== "pending_approval") {
    throw new RouteError(400, "Esta solicitação de permissão já foi respondida.");
  }

  const mutatedFiles: string[] = [];

  if (!params.approved) {
    targetCall.status = "denied";
    targetCall.result = "Permissão negada pelo usuário.";
    targetCall.executedAt = Date.now();
    chat.messages.push({
      id: `msg_${crypto.randomBytes(6).toString("hex")}`,
      role: "tool",
      toolCallId: targetCall.id,
      toolName: targetCall.name,
      content: "Permissão negada pelo usuário. Não execute esta ação novamente sem autorização.",
      createdAt: Date.now(),
    });
  } else {
    targetCall.status = "running";
    try {
      const execRes = await executeIdeToolCall(meta.id, targetCall);
      targetCall.status = "completed";
      targetCall.result = execRes.output;
      targetCall.executedAt = Date.now();
      if (execRes.mutatedPath && !mutatedFiles.includes(execRes.mutatedPath)) {
        mutatedFiles.push(execRes.mutatedPath);
      }
      chat.messages.push({
        id: `msg_${crypto.randomBytes(6).toString("hex")}`,
        role: "tool",
        toolCallId: targetCall.id,
        toolName: targetCall.name,
        content: execRes.output,
        createdAt: Date.now(),
      });
    } catch (err: any) {
      const errMsg = err?.message || "Erro ao executar ferramenta.";
      targetCall.status = "error";
      targetCall.error = errMsg;
      targetCall.result = `Erro: ${errMsg}`;
      targetCall.executedAt = Date.now();
      chat.messages.push({
        id: `msg_${crypto.randomBytes(6).toString("hex")}`,
        role: "tool",
        toolCallId: targetCall.id,
        toolName: targetCall.name,
        content: `Erro: ${errMsg}`,
        createdAt: Date.now(),
      });
    }
  }

  chat.updatedAt = Date.now();
  await writeChats(meta.workspaceId, meta.id, chats);

  // Se ainda houver outras ferramentas aguardando permissão nesta mesma mensagem, aguarda todas
  const stillPending = assistantMsg.toolCalls.some((tc) => tc.status === "pending_approval");
  if (stillPending) {
    return {
      chat,
      chats: readChatsSync(meta.workspaceId, meta.id),
      pendingApproval: true,
      mutatedFiles,
      usedModel: config.model || "",
    };
  }

  // Continua a conversa com o LLM após todas as ferramentas terem sido resolvidas
  const stepRes = await runAssistantSteps(
    meta.id,
    meta.workspaceId,
    meta.name,
    meta.containerWorkDir,
    chat,
    config
  );

  for (const mf of stepRes.mutatedFiles) {
    if (!mutatedFiles.includes(mf)) mutatedFiles.push(mf);
  }

  await writeChats(meta.workspaceId, meta.id, chats);
  return {
    chat: stepRes.chat,
    chats: readChatsSync(meta.workspaceId, meta.id),
    pendingApproval: stepRes.pendingApproval,
    mutatedFiles,
    usedModel: stepRes.usedModel,
  };
}
