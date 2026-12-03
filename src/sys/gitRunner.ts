import { RouteError } from "@app/router";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import {
  DEFAULT_GIT_ALLOWED_HOST,
  getGlobalGitSettingsRaw,
  normalizeGitAllowedHost,
  type GlobalGitSettings,
} from "./globalSettings";
import { getShutdownAbortSignal } from "./processManager";
import { docker } from "./workspaces";

const GIT_CONTAINER_MEMORY_BYTES = 256 * 1024 * 1024; // 256 MB
const GIT_CONTAINER_PIDS_LIMIT = 64;
const DEFAULT_GIT_TIMEOUT_MS = 45_000;
const FALLBACK_GIT_IMAGE = "alpine/git:latest";

/**
 * Diretivas -c passadas na linha de comando do git ANTES do subcomando.
 * Em Git, opções `-c` têm precedência sobre `.git/config`, neutralizando
 * vetores de execução de comando como `core.fsmonitor`, `core.hooksPath`,
 * `core.sshCommand`, `credential.helper`, `protocol.ext` e `protocol.file`.
 */
export const HARDENED_GIT_CONFIG_ARGS: readonly string[] = [
  "-c",
  "safe.directory=/repo",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.sshCommand=/bin/false",
  "-c",
  "core.pager=cat",
  "-c",
  "core.editor=true",
  "-c",
  "core.askPass=",
  "-c",
  "core.attributesfile=/dev/null",
  "-c",
  "credential.helper=",
  "-c",
  "protocol.ext.allow=never",
  "-c",
  "protocol.file.allow=never",
];

let resolvedGitImageCache: string | null = null;
let pullingGitImagePromise: Promise<string> | null = null;

async function imageExistsLocally(imageRef: string): Promise<boolean> {
  try {
    await docker.getImage(imageRef).inspect();
    return true;
  } catch {
    return false;
  }
}

export async function resolveGitContainerImage(): Promise<string> {
  const configured = process.env.STARLIGHT_GIT_IMAGE?.trim();
  if (configured) {
    if (await imageExistsLocally(configured)) return configured;
  }

  if (resolvedGitImageCache && (await imageExistsLocally(resolvedGitImageCache))) {
    return resolvedGitImageCache;
  }

  const ideImage = process.env.STARLIGHT_IDE_IMAGE?.trim() || "starlight-ide";
  const preferredLocal = [
    ...(configured ? [configured] : []),
    FALLBACK_GIT_IMAGE,
    "alpine/git",
    ideImage,
    `${ideImage}:latest`,
  ];

  for (const candidate of preferredLocal) {
    if (await imageExistsLocally(candidate)) {
      resolvedGitImageCache = candidate;
      return candidate;
    }
  }

  const pullTarget = configured || FALLBACK_GIT_IMAGE;
  if (!pullingGitImagePromise) {
    pullingGitImagePromise = (async () => {
      const stream = await docker.pull(pullTarget);
      await new Promise<void>((resolve, reject) => {
        docker.modem.followProgress(stream, (err: Error | null) => {
          if (err) reject(err);
          else resolve();
        });
      });
      resolvedGitImageCache = pullTarget;
      return pullTarget;
    })().finally(() => {
      pullingGitImagePromise = null;
    });
  }

  return pullingGitImagePromise;
}

export function validateSafeGitRemoteUrl(rawUrl: string): string {
  const url = (rawUrl || "").trim();
  if (!url) {
    throw new RouteError(400, "Informe uma URL de repositório Git válida.");
  }
  if (url.startsWith("-") || url.includes("\0") || /[\r\n]/.test(url)) {
    throw new RouteError(400, "URL do repositório Git inválida.");
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new RouteError(
      400,
      "URL do repositório Git inválida. Utilize uma URL HTTP(S) válida (ex.: https://github.com/usuario/repo.git)."
    );
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new RouteError(
      400,
      `Protocolo "${parsed.protocol}" não permitido para remotes Git. Utilize https:// ou http://.`
    );
  }
  if (!parsed.hostname) {
    throw new RouteError(400, "URL do repositório Git sem host válido.");
  }
  return url;
}

export function normalizeComparableRemoteUrl(rawUrl: string | undefined): string {
  const trimmed = (rawUrl || "").trim();
  if (!trimmed) return "";
  try {
    const u = new URL(trimmed);
    const normPath = u.pathname.replace(/\/+$/, "").replace(/\.git$/i, "");
    return `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}${normPath}`;
  } catch {
    return trimmed.replace(/\/+$/, "").replace(/\.git$/i, "");
  }
}

export function buildScopedGitAuthArgs(options: {
  targetRemoteUrl: string;
  expectedSavedRemoteUrl?: string;
  globalGit?: GlobalGitSettings;
}): { args: string[]; secretsToRedact: string[]; allowedHost: string } {
  const globalGit = options.globalGit || getGlobalGitSettingsRaw();
  const allowedHost =
    normalizeGitAllowedHost(globalGit.allowedHost || DEFAULT_GIT_ALLOWED_HOST) ||
    DEFAULT_GIT_ALLOWED_HOST;

  if (!globalGit.accessToken) {
    return { args: [], secretsToRedact: [], allowedHost };
  }

  const targetUrl = (options.targetRemoteUrl || "").trim();
  if (!targetUrl) {
    throw new RouteError(
      400,
      "Não foi possível identificar a URL do remote origin para validar o envio do token."
    );
  }

  let parsedTarget: URL;
  try {
    parsedTarget = new URL(targetUrl);
  } catch {
    throw new RouteError(
      403,
      `Por segurança, o token global só pode ser enviado para URLs HTTPS válidas do host "${allowedHost}".`
    );
  }

  if (parsedTarget.protocol !== "https:") {
    throw new RouteError(
      403,
      `Por segurança, o token global só pode ser enviado via HTTPS para o host "${allowedHost}" (protocolo atual: ${parsedTarget.protocol}).`
    );
  }

  const targetHost = parsedTarget.host.toLowerCase();
  if (targetHost !== allowedHost.toLowerCase()) {
    throw new RouteError(
      403,
      `Envio do token bloqueado: o remote aponta para "${targetHost}", mas o token global está restrito ao host "${allowedHost}". Ajuste o host permitido em Configurações → Git ou desative o envio de token.`
    );
  }

  // Proteção contra adulteração de .git/config pela aplicação rodando no container
  const savedUrl = (options.expectedSavedRemoteUrl || "").trim();
  if (savedUrl) {
    const normSaved = normalizeComparableRemoteUrl(savedUrl);
    const normActual = normalizeComparableRemoteUrl(targetUrl);
    if (normSaved && normActual && normSaved !== normActual) {
      throw new RouteError(
        403,
        `Envio do token bloqueado: a URL de "origin" em .git/config ("${targetUrl}") difere da URL salva no painel ("${savedUrl}"). Confirme e clique em "Salvar Remote" na aba Git antes de enviar credenciais.`
      );
    }
  }

  const authUser = globalGit.userName || "x-access-token";
  const basic = Buffer.from(`${authUser}:${globalGit.accessToken}`, "utf8").toString("base64");
  const scopedOrigin = `https://${allowedHost}/`;

  return {
    // Escopo estrito por URL no Git: o header só é anexado para https://<allowedHost>/...
    args: ["-c", `http.${scopedOrigin}.extraHeader=AUTHORIZATION: Basic ${basic}`],
    secretsToRedact: [globalGit.accessToken, basic],
    allowedHost,
  };
}

function redactSecrets(text: string, secrets: string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && out.includes(secret)) {
      out = out.split(secret).join("***");
    }
  }
  return out;
}

function resolveContainerUser(workDir: string, readOnly: boolean): string | undefined {
  try {
    const st = fs.statSync(workDir);
    if (st.uid !== 0) {
      return `${st.uid}:${st.gid}`;
    }
    if (readOnly && (st.mode & 0o005) === 0o005) {
      const gitHead = path.join(workDir, ".git", "HEAD");
      if (!fs.existsSync(gitHead) || (fs.statSync(gitHead).mode & 0o004) === 0o004) {
        return "65534:65534";
      }
    }
  } catch {
    // fallback para configuração padrão sem capabilities
  }
  return undefined;
}

interface ContainerExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

async function execInIsolatedGitContainer(options: {
  workDir: string;
  entrypoint: string[];
  cmd: string[];
  allowNetwork: boolean;
  readOnly: boolean;
  extraEnv?: string[];
  timeoutMs?: number;
  secretsToRedact?: string[];
}): Promise<ContainerExecResult> {
  const image = await resolveGitContainerImage();
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const secrets = options.secretsToRedact || [];
  const runName = `starlight_git_${crypto.randomBytes(6).toString("hex")}`;
  const containerUser = resolveContainerUser(options.workDir, options.readOnly);

  const env = [
    "GIT_TERMINAL_PROMPT=0",
    "GIT_CONFIG_NOSYSTEM=1",
    "GIT_CONFIG_GLOBAL=/dev/null",
    "GIT_SSH_COMMAND=/bin/false",
    "GIT_ASKPASS=",
    "HOME=/tmp",
    ...(options.readOnly ? ["GIT_OPTIONAL_LOCKS=0"] : []),
    ...(options.extraEnv || []),
  ];

  const container = await docker.createContainer({
    name: runName,
    Image: image,
    Entrypoint: options.entrypoint,
    Cmd: options.cmd,
    WorkingDir: "/repo",
    ...(containerUser ? { User: containerUser } : {}),
    Env: env,
    AttachStdout: true,
    AttachStderr: true,
    Tty: false,
    Labels: {
      "starlight.role": "git-runner",
    },
    HostConfig: {
      Privileged: false,
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges:true"],
      ReadonlyRootfs: true,
      Tmpfs: {
        "/tmp": "rw,noexec,nosuid,size=64m",
      },
      NetworkMode: options.allowNetwork ? "bridge" : "none",
      Memory: GIT_CONTAINER_MEMORY_BYTES,
      PidsLimit: GIT_CONTAINER_PIDS_LIMIT,
      Init: true,
      AutoRemove: false,
      Binds: [`${options.workDir}:/repo${options.readOnly ? ":ro" : ""}`],
    },
  });

  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  let timedOut = false;
  let aborted = false;

  const shutdownSignal = getShutdownAbortSignal();
  const onAbort = () => {
    aborted = true;
    void container.kill({ signal: "SIGKILL" }).catch(() => {});
  };
  if (shutdownSignal.aborted) {
    await container.remove({ force: true }).catch(() => {});
    throw new RouteError(503, "Painel em desligamento; operação Git cancelada.");
  }
  shutdownSignal.addEventListener("abort", onAbort, { once: true });

  const timer = setTimeout(() => {
    timedOut = true;
    void container.kill({ signal: "SIGKILL" }).catch(() => {});
  }, timeoutMs);

  try {
    const attachStream = await container.attach({
      stream: true,
      stdout: true,
      stderr: true,
    });

    const stdoutPass = new PassThrough();
    const stderrPass = new PassThrough();
    docker.modem.demuxStream(attachStream, stdoutPass, stderrPass);

    let totalBytes = 0;
    const MAX_CAPTURE_BYTES = 2 * 1024 * 1024;
    const capture = (target: Buffer[], chunk: Buffer) => {
      if (totalBytes >= MAX_CAPTURE_BYTES) return;
      totalBytes += chunk.length;
      target.push(chunk);
    };
    stdoutPass.on("data", (c: Buffer) => capture(stdoutChunks, c));
    stderrPass.on("data", (c: Buffer) => capture(stderrChunks, c));

    const streamEndPromise = new Promise<void>((resolve) => {
      attachStream.once("end", resolve);
      attachStream.once("close", resolve);
      attachStream.once("error", resolve);
    });

    await container.start();
    const waitResult = await container.wait();
    await Promise.race([
      streamEndPromise,
      new Promise<void>((resolve) => setTimeout(resolve, 1000)),
    ]);

    const stdout = redactSecrets(Buffer.concat(stdoutChunks).toString("utf8"), secrets);
    const stderr = redactSecrets(Buffer.concat(stderrChunks).toString("utf8"), secrets);

    if (timedOut) {
      throw new RouteError(504, "Tempo esgotado ao executar comando git no container isolado.");
    }
    if (aborted) {
      throw new RouteError(503, "Operação Git interrompida.");
    }

    return {
      exitCode: typeof waitResult?.StatusCode === "number" ? waitResult.StatusCode : 1,
      stdout,
      stderr,
    };
  } finally {
    clearTimeout(timer);
    shutdownSignal.removeEventListener("abort", onAbort);
    await container.remove({ force: true }).catch(() => {});
  }
}

export async function runIsolatedGit(options: {
  workDir: string;
  args: string[];
  allowNetwork?: boolean;
  readOnly?: boolean;
  authArgs?: string[];
  secretsToRedact?: string[];
  timeoutMs?: number;
}): Promise<{ stdout: string; stderr: string }> {
  const fullCmd = [
    ...HARDENED_GIT_CONFIG_ARGS,
    ...(options.authArgs || []),
    ...options.args,
  ];

  const res = await execInIsolatedGitContainer({
    workDir: options.workDir,
    entrypoint: ["git"],
    cmd: fullCmd,
    allowNetwork: Boolean(options.allowNetwork),
    readOnly: Boolean(options.readOnly),
    secretsToRedact: options.secretsToRedact,
    timeoutMs: options.timeoutMs,
  });

  if (res.exitCode !== 0) {
    const msg = [res.stderr, res.stdout]
      .filter((s) => typeof s === "string" && s.trim().length > 0)
      .join("\n")
      .trim();
    throw new RouteError(400, msg || "Erro ao executar comando git.");
  }

  return { stdout: res.stdout, stderr: res.stderr };
}

export interface IsolatedGitStatusSnapshot {
  branch: string;
  remoteUrl: string;
  changes: { code: string; file: string }[];
  commits: { hash: string; message: string; date: string }[];
  branches: string[];
}

/**
 * Executa todas as consultas de leitura da aba Git em um único container
 * isolado, sem privilégios, sem rede (`NetworkMode: none`), somente-leitura
 * (`:ro`) e com `core.fsmonitor=false` / `core.hooksPath=/dev/null`.
 */
export async function runIsolatedGitStatusBatch(
  workDir: string
): Promise<IsolatedGitStatusSnapshot> {
  const sentinel = `__SL_GIT_${crypto.randomBytes(8).toString("hex")}__`;
  const gitBase = [
    "git",
    ...HARDENED_GIT_CONFIG_ARGS.map((a) => `'${a.replace(/'/g, "'\\''")}'`),
  ].join(" ");

  const script = [
    `printf '%s:BRANCH\\n' '${sentinel}'`,
    `${gitBase} rev-parse --abbrev-ref HEAD 2>/dev/null || true`,
    `printf '\\n%s:REMOTE\\n' '${sentinel}'`,
    `${gitBase} remote get-url origin 2>/dev/null || true`,
    `printf '\\n%s:STATUS\\n' '${sentinel}'`,
    `${gitBase} status --porcelain 2>/dev/null || true`,
    `printf '\\n%s:LOG\\n' '${sentinel}'`,
    `${gitBase} log -n 10 --pretty='format:%h|%s|%ci' 2>/dev/null || true`,
    `printf '\\n%s:BRANCHES\\n' '${sentinel}'`,
    `${gitBase} branch --format='%(refname:short)' 2>/dev/null || true`,
    `printf '\\n%s:END\\n' '${sentinel}'`,
  ].join("\n");

  const res = await execInIsolatedGitContainer({
    workDir,
    entrypoint: ["/bin/sh", "-c"],
    cmd: [script],
    allowNetwork: false,
    readOnly: true,
    timeoutMs: 20_000,
  });

  const sections: Record<string, string> = {};
  const lines = res.stdout.split("\n");
  let currentKey = "";
  const buffer: string[] = [];

  const flush = () => {
    if (currentKey) {
      sections[currentKey] = buffer.join("\n");
      buffer.length = 0;
    }
  };

  for (const line of lines) {
    if (line.startsWith(sentinel + ":")) {
      flush();
      currentKey = line.slice(sentinel.length + 1).trim();
      if (currentKey === "END") currentKey = "";
      continue;
    }
    if (currentKey) {
      buffer.push(line);
    }
  }
  flush();

  const branch = (sections.BRANCH || "").trim();
  const remoteUrl = (sections.REMOTE || "").trim();

  const changes: { code: string; file: string }[] = [];
  for (const line of (sections.STATUS || "").split("\n")) {
    if (line.length < 4) continue;
    changes.push({
      code: line.slice(0, 2).trim() || "??",
      file: line.slice(3).trim(),
    });
  }

  const commits: { hash: string; message: string; date: string }[] = [];
  for (const line of (sections.LOG || "").split("\n")) {
    if (!line.trim()) continue;
    const parts = line.split("|");
    const hash = parts[0] || "";
    const date = parts.length >= 3 ? parts[parts.length - 1] : "";
    const message = parts.length >= 3 ? parts.slice(1, -1).join("|") : parts[1] || "";
    if (hash) commits.push({ hash, message, date });
  }

  const branches: string[] = [];
  for (const line of (sections.BRANCHES || "").split("\n")) {
    if (line.trim()) branches.push(line.trim());
  }

  return { branch, remoteUrl, changes, commits, branches };
}
