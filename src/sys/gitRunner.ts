import { RouteError } from "@app/router";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { PassThrough } from "node:stream";
import { ROOT_DIR } from "./config";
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
export const GIT_STAGING_ROOT_DIR = path.join(ROOT_DIR, "data", "git-staging");

/**
 * Diretivas -c passadas na linha de comando do git ANTES do subcomando.
 * Em Git, opções `-c` têm precedência sobre `.git/config`, neutralizando
 * vetores de execução de comando como `core.fsmonitor`, `core.hooksPath`,
 * `core.sshCommand`, `credential.helper`, `protocol.ext`, `protocol.file`,
 * `http.curlOptResolve` e recursão de submódulos.
 */
export const HARDENED_GIT_CONFIG_ARGS: readonly string[] = [
  "-c",
  "safe.directory=/repo",
  "-c",
  "safe.directory=/bare",
  "-c",
  "safe.directory=/bare/repo.git",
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
  "core.gitproxy=",
  "-c",
  "credential.helper=",
  "-c",
  "protocol.ext.allow=never",
  "-c",
  "protocol.file.allow=never",
  "-c",
  "submodule.recurse=false",
  "-c",
  "fetch.recurseSubmodules=no",
  "-c",
  "push.recurseSubmodules=no",
  "-c",
  "http.proxy=",
  "-c",
  "http.sslVerify=true",
  "-c",
  "http.sslCAInfo=",
  "-c",
  "http.sslCAPath=",
  "-c",
  "http.followRedirects=false",
  "-c",
  "http.curlOptResolve=",
  "-c",
  "remote.origin.proxy=",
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

export function buildScopedGitAuthConfig(options: {
  targetRemoteUrl: string;
  expectedSavedRemoteUrl?: string;
  globalGit?: GlobalGitSettings;
}): {
  envVars: string[];
  args: string[];
  secretsToRedact: string[];
  allowedHost: string;
} {
  const globalGit = options.globalGit || getGlobalGitSettingsRaw();
  const allowedHost =
    normalizeGitAllowedHost(globalGit.allowedHost || DEFAULT_GIT_ALLOWED_HOST) ||
    DEFAULT_GIT_ALLOWED_HOST;

  if (!globalGit.accessToken) {
    return { envVars: [], args: [], secretsToRedact: [], allowedHost };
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

  // Passa o token via GIT_CONFIG_COUNT/KEY/VALUE (variáveis de ambiente no container bare isolado),
  // nunca na linha de comando (/proc/*/cmdline) e nunca montando o workDir do app!
  const entries: Array<[string, string]> = [
    [`http.${scopedOrigin}.proxy`, ""],
    [`http.${scopedOrigin}.sslVerify`, "true"],
    [`http.${scopedOrigin}.sslCAInfo`, ""],
    [`http.${scopedOrigin}.sslCAPath`, ""],
    [`http.${scopedOrigin}.followRedirects`, "false"],
    [`http.${scopedOrigin}.curlOptResolve`, ""],
    [`http.${scopedOrigin}.extraHeader`, `AUTHORIZATION: Basic ${basic}`],
  ];

  const envVars: string[] = [`GIT_CONFIG_COUNT=${entries.length}`];
  entries.forEach(([k, v], idx) => {
    envVars.push(`GIT_CONFIG_KEY_${idx}=${k}`);
    envVars.push(`GIT_CONFIG_VALUE_${idx}=${v}`);
  });

  return {
    envVars,
    args: entries.flatMap(([k, v]) => ["-c", `${k}=${v}`]),
    secretsToRedact: [globalGit.accessToken, basic],
    allowedHost,
  };
}

export function buildScopedGitAuthArgs(options: {
  targetRemoteUrl: string;
  expectedSavedRemoteUrl?: string;
  globalGit?: GlobalGitSettings;
}): { args: string[]; secretsToRedact: string[]; allowedHost: string } {
  const cfg = buildScopedGitAuthConfig(options);
  return {
    args: cfg.args,
    secretsToRedact: cfg.secretsToRedact,
    allowedHost: cfg.allowedHost,
  };
}

/**
 * Inspeciona a saída de `git config --list --null` em busca de diretivas em `.git/config`
 * (ou arquivos incluídos via `include.path`) capazes de interceptar ou redirecionar
 * credenciais/tokens HTTP(S) (ex.: `http.proxy`, `http.<url>.proxy`, `http.sslVerify=false`,
 * `http.sslCAInfo`, `remote.*.proxy`, `url.*.insteadOf`, `include.path`, etc.).
 */
export function inspectDangerousGitConfigEntries(rawNullConfig: string): string[] {
  const violations: string[] = [];
  if (!rawNullConfig) return violations;

  const entries = rawNullConfig.split("\0").filter((entry) => entry.length > 0);
  for (const entry of entries) {
    const nlIdx = entry.indexOf("\n");
    const rawKey = nlIdx === -1 ? entry : entry.slice(0, nlIdx);
    const rawVal = nlIdx === -1 ? "" : entry.slice(nlIdx + 1).trim();
    const key = rawKey.trim().toLowerCase();
    const valLower = rawVal.toLowerCase();

    if (!key) continue;

    // 1. Proxy HTTP/remote/core (global ou por URL específica: http.<url>.proxy)
    if (
      /^http(?:\..+)?\.proxy$/.test(key) ||
      /^remote\..+\.proxy$/.test(key) ||
      key === "core.gitproxy"
    ) {
      if (rawVal !== "") {
        violations.push(`${rawKey}=${rawVal}`);
      }
      continue;
    }

    // 2. Desabilitação de verificação TLS/SSL (global ou por URL específica)
    if (
      /^http(?:\..+)?\.sslverify$/.test(key) ||
      /^http(?:\..+)?\.schannelcheckrevoke$/.test(key)
    ) {
      if (valLower !== "true" && valLower !== "1" && valLower !== "yes" && valLower !== "on") {
        violations.push(`${rawKey}=${rawVal}`);
      }
      continue;
    }

    // 3. CAs/chaves/backends TLS/DNS customizados (MITM com CA ou curlOptResolve injetados)
    if (
      /^http(?:\..+)?\.sslcainfo$/.test(key) ||
      /^http(?:\..+)?\.sslcapath$/.test(key) ||
      /^http(?:\..+)?\.pinnedpubkey$/.test(key) ||
      /^http(?:\..+)?\.sslbackend$/.test(key) ||
      /^http(?:\..+)?\.extraheader$/.test(key) ||
      /^http(?:\..+)?\.curloptresolve$/.test(key)
    ) {
      if (rawVal !== "") {
        violations.push(`${rawKey}`);
      }
      continue;
    }

    // 4. Redirecionamento HTTP automático
    if (/^http(?:\..+)?\.followredirects$/.test(key)) {
      if (valLower !== "false" && valLower !== "0" && valLower !== "no" && valLower !== "off") {
        violations.push(`${rawKey}=${rawVal}`);
      }
      continue;
    }

    // 5. Reescrita de URLs (url.<evil>.insteadOf = https://github.com/)
    if (/^url\..+\.(?:push)?insteadof$/.test(key)) {
      violations.push(`${rawKey}=${rawVal}`);
      continue;
    }

    // 6. Inclusão externa de configurações (pode carregar proxy/sslVerify de outro arquivo)
    if (key === "include.path" || /^includeif\..+\.path$/.test(key)) {
      violations.push(`${rawKey}=${rawVal}`);
      continue;
    }

    // 7. Credential helpers / hooks / askpass definidos no repo
    if (
      /^credential(?:\..+)?\.helper$/.test(key) ||
      key === "core.askpass" ||
      key === "core.sshcommand"
    ) {
      if (rawVal !== "") {
        violations.push(`${rawKey}`);
      }
      continue;
    }
  }

  return Array.from(new Set(violations));
}

/**
 * Audita o `.git/config` local dentro de um container isolado SEM REDE e SOMENTE-LEITURA
 * antes de autorizar o envio de qualquer token Git. Bloqueia com 403 se houver proxy,
 * `sslVerify=false`, CA customizada, `insteadOf`, `include.path` ou `pushurl` divergente.
 */
export async function assertGitConfigSafeForAuth(
  workDir: string,
  options?: { allowedHost?: string; expectedRemoteUrl?: string }
): Promise<void> {
  const gitMarker = path.join(workDir, ".git");
  if (!fs.existsSync(gitMarker)) {
    return;
  }

  // Lê configuração local (com e sem --includes) + URLs efetivas de push em container sem rede
  const rawLocal = await execInIsolatedGitContainer({
    workDir,
    entrypoint: ["git"],
    cmd: [...HARDENED_GIT_CONFIG_ARGS, "config", "--local", "--no-includes", "--list", "--null"],
    allowNetwork: false,
    readOnly: true,
    timeoutMs: 15_000,
  });

  if (rawLocal.exitCode !== 0) {
    throw new RouteError(
      403,
      `Envio do token Git bloqueado: não foi possível auditar .git/config com segurança (${(rawLocal.stderr || "repositório inválido").trim()}).`
    );
  }

  const rawIncluded = await execInIsolatedGitContainer({
    workDir,
    entrypoint: ["git"],
    cmd: [...HARDENED_GIT_CONFIG_ARGS, "config", "--local", "--includes", "--list", "--null"],
    allowNetwork: false,
    readOnly: true,
    timeoutMs: 15_000,
  });

  if (rawIncluded.exitCode !== 0) {
    throw new RouteError(
      403,
      `Envio do token Git bloqueado: não foi possível auditar diretivas incluídas em .git/config (${(rawIncluded.stderr || "erro ao ler configuração").trim()}).`
    );
  }

  const violations = [
    ...inspectDangerousGitConfigEntries(rawLocal.stdout),
    ...inspectDangerousGitConfigEntries(rawIncluded.stdout),
  ];

  if (violations.length > 0) {
    const unique = Array.from(new Set(violations)).slice(0, 6);
    throw new RouteError(
      403,
      `Envio do token Git bloqueado por segurança: diretivas perigosas detectadas em .git/config (${unique.join(", ")}). Remova configurações de proxy, sslVerify, CA customizada, insteadOf ou include.path antes de enviar credenciais.`
    );
  }

  // Verifica também todas as push URLs efetivas do remote origin (incluindo remote.origin.pushurl)
  const pushUrlsRes = await execInIsolatedGitContainer({
    workDir,
    entrypoint: ["git"],
    cmd: [...HARDENED_GIT_CONFIG_ARGS, "remote", "get-url", "--push", "--all", "origin"],
    allowNetwork: false,
    readOnly: true,
    timeoutMs: 15_000,
  });

  if (pushUrlsRes.exitCode === 0 && pushUrlsRes.stdout.trim()) {
    const pushUrls = pushUrlsRes.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const allowedHost = options?.allowedHost?.toLowerCase();
    const expectedNorm = normalizeComparableRemoteUrl(options?.expectedRemoteUrl);

    for (const pushUrl of pushUrls) {
      let parsed: URL;
      try {
        parsed = new URL(pushUrl);
      } catch {
        throw new RouteError(
          403,
          `Envio do token Git bloqueado: pushurl inválida em .git/config ("${pushUrl}").`
        );
      }
      if (parsed.protocol !== "https:") {
        throw new RouteError(
          403,
          `Envio do token Git bloqueado: pushurl não usa HTTPS ("${pushUrl}").`
        );
      }
      if (allowedHost && parsed.host.toLowerCase() !== allowedHost) {
        throw new RouteError(
          403,
          `Envio do token Git bloqueado: pushurl ("${parsed.host}") difere do host permitido ("${allowedHost}").`
        );
      }
      if (expectedNorm) {
        const pushNorm = normalizeComparableRemoteUrl(pushUrl);
        if (pushNorm && pushNorm !== expectedNorm) {
          throw new RouteError(
            403,
            `Envio do token Git bloqueado: remote.origin.pushurl ("${pushUrl}") difere da URL esperada do remote origin.`
          );
        }
      }
    }
  }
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
  workDir?: string;
  binds?: string[];
  workingDir?: string;
  user?: string;
  entrypoint: string[];
  cmd: string[];
  allowNetwork: boolean;
  readOnly?: boolean;
  extraEnv?: string[];
  timeoutMs?: number;
  secretsToRedact?: string[];
}): Promise<ContainerExecResult> {
  const image = await resolveGitContainerImage();
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const secrets = options.secretsToRedact || [];
  const runName = `starlight_git_${crypto.randomBytes(6).toString("hex")}`;
  const containerUser =
    options.user !== undefined
      ? options.user || undefined
      : options.workDir
        ? resolveContainerUser(options.workDir, Boolean(options.readOnly))
        : undefined;

  const binds =
    options.binds && options.binds.length > 0
      ? options.binds
      : options.workDir
        ? [`${options.workDir}:/repo${options.readOnly ? ":ro" : ""}`]
        : [];

  const env = [
    "GIT_TERMINAL_PROMPT=0",
    "GIT_CONFIG_NOSYSTEM=1",
    "GIT_CONFIG_GLOBAL=/dev/null",
    "GIT_SSH_COMMAND=/bin/false",
    "GIT_ASKPASS=",
    "GIT_PROXY_COMMAND=",
    "GIT_SSL_NO_VERIFY=0",
    "GIT_SSL_CAINFO=",
    "GIT_SSL_CAPATH=",
    "HTTP_PROXY=",
    "HTTPS_PROXY=",
    "ALL_PROXY=",
    "http_proxy=",
    "https_proxy=",
    "all_proxy=",
    "HOME=/tmp",
    ...(options.readOnly ? ["GIT_OPTIONAL_LOCKS=0"] : []),
    ...(options.extraEnv || []),
  ];

  const container = await docker.createContainer({
    name: runName,
    Image: image,
    Entrypoint: options.entrypoint,
    Cmd: options.cmd,
    WorkingDir: options.workingDir || "/repo",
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
      Binds: binds,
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

function throwGitResultError(res: ContainerExecResult, fallbackMsg: string): never {
  const msg = [res.stderr, res.stdout]
    .filter((s) => typeof s === "string" && s.trim().length > 0)
    .join("\n")
    .trim();
  throw new RouteError(400, msg || fallbackMsg);
}

/**
 * Cria um diretório temporário de staging (gerenciado exclusivamente pelo painel em
 * `data/git-staging/<id>`) para armazenar um repositório bare limpo durante operações
 * de rede. O diretório é sempre removido no `finally`.
 */
async function withTempBareStagingDir<T>(
  workDir: string,
  fn: (stagingDir: string, bareRepoHostPath: string) => Promise<T>
): Promise<T> {
  await fsp.mkdir(GIT_STAGING_ROOT_DIR, { recursive: true, mode: 0o755 });
  const stagingDir = path.join(
    GIT_STAGING_ROOT_DIR,
    `stage_${Date.now()}_${crypto.randomBytes(8).toString("hex")}`
  );
  const bareRepoHostPath = path.join(stagingDir, "repo.git");
  await fsp.mkdir(stagingDir, { recursive: true, mode: 0o777 });
  await fsp.chmod(stagingDir, 0o777).catch(() => {});

  // Alinha dono ao workDir quando aplicável (para containers rodando como UID não-root)
  try {
    const st = await fsp.stat(workDir);
    if (st.uid !== 0) {
      await fsp.chown(stagingDir, st.uid, st.gid).catch(() => {});
    }
  } catch {
    // ignora
  }

  try {
    return await fn(stagingDir, bareRepoHostPath);
  } finally {
    await fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Executa um comando Git isolado localmente sobre `workDir` (sem rede e sem token).
 * Operações de rede com credenciais DEVEM usar `runStagedGitClone`, `runStagedGitFetch`,
 * `runStagedGitPull` ou `runStagedGitPush` (arquitetura bare temporário em 2 fases).
 */
export async function runIsolatedGit(options: {
  workDir: string;
  args: string[];
  allowNetwork?: boolean;
  readOnly?: boolean;
  authArgs?: string[];
  allowedHost?: string;
  expectedRemoteUrl?: string;
  secretsToRedact?: string[];
  timeoutMs?: number;
}): Promise<{ stdout: string; stderr: string }> {
  if (options.authArgs && options.authArgs.length > 0) {
    throw new RouteError(
      500,
      "Operações Git autenticadas não podem executar diretamente sobre o workDir do serviço. Utilize o fluxo bare temporário em 2 fases."
    );
  }

  const fullCmd = [...HARDENED_GIT_CONFIG_ARGS, ...options.args];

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
    throwGitResultError(res, "Erro ao executar comando git.");
  }

  return { stdout: res.stdout, stderr: res.stderr };
}

/**
 * CLONE seguro em 2 fases via repositório bare temporário:
 * - Fase 1 (COM rede e token opcional via env): monta APENAS `/bare` (nunca monta `workDir`).
 *   Faz `git clone --bare --recurse-submodules=no` no bare controlado pelo painel.
 * - Fase 2 (SEM rede e SEM token): monta `workDir:/repo` e `/bare:ro`, faz checkout local
 *   com `--recurse-submodules=no` e restaura a URL de `origin`.
 */
export async function runStagedGitClone(options: {
  workDir: string;
  remoteUrl: string;
  branch?: string;
  sendToken: boolean;
  globalGit?: GlobalGitSettings;
  timeoutMs?: number;
}): Promise<{ stdout: string; stderr: string }> {
  const url = validateSafeGitRemoteUrl(options.remoteUrl);
  const auth = options.sendToken
    ? buildScopedGitAuthConfig({
        targetRemoteUrl: url,
        globalGit: options.globalGit,
      })
    : { envVars: [], args: [], secretsToRedact: [], allowedHost: "" };

  return withTempBareStagingDir(options.workDir, async (stagingDir, bareRepoHostPath) => {
    // Fase 1: Rede + Token (via env) APENAS sobre o bare limpo — workDir NÃO é montado!
    const cloneBareCmd = [...HARDENED_GIT_CONFIG_ARGS, "clone", "--bare", "--recurse-submodules=no"];
    if (options.branch) {
      cloneBareCmd.push("-b", options.branch);
    }
    cloneBareCmd.push("--", url, "/bare/repo.git");

    const stage1 = await execInIsolatedGitContainer({
      binds: [`${stagingDir}:/bare`],
      workingDir: "/bare",
      user: resolveContainerUser(options.workDir, false) || "",
      entrypoint: ["git"],
      cmd: cloneBareCmd,
      allowNetwork: true,
      readOnly: false,
      extraEnv: auth.envVars,
      secretsToRedact: auth.secretsToRedact,
      timeoutMs: options.timeoutMs,
    });
    if (stage1.exitCode !== 0) {
      throwGitResultError(stage1, "Falha ao clonar repositório remoto.");
    }

    // Fase 2: Checkout local SEM rede e SEM token!
    const localCloneCmd = [
      ...HARDENED_GIT_CONFIG_ARGS,
      "-c",
      "protocol.file.allow=always",
      "clone",
      "--recurse-submodules=no",
    ];
    if (options.branch) {
      localCloneCmd.push("-b", options.branch);
    }
    localCloneCmd.push("--", "/bare", ".");

    const stage2 = await execInIsolatedGitContainer({
      workDir: options.workDir,
      binds: [`${options.workDir}:/repo`, `${bareRepoHostPath}:/bare:ro`],
      workingDir: "/repo",
      entrypoint: ["git"],
      cmd: localCloneCmd,
      allowNetwork: false,
      readOnly: false,
      timeoutMs: options.timeoutMs,
    });
    if (stage2.exitCode !== 0) {
      throwGitResultError(stage2, "Falha ao materializar checkout local do repositório.");
    }

    // Restaura a URL real de origin no repositório local (sem rede e sem token)
    const setUrlRes = await execInIsolatedGitContainer({
      workDir: options.workDir,
      entrypoint: ["git"],
      cmd: [...HARDENED_GIT_CONFIG_ARGS, "remote", "set-url", "origin", "--", url],
      allowNetwork: false,
      readOnly: false,
      timeoutMs: 15_000,
    });
    if (setUrlRes.exitCode !== 0) {
      throwGitResultError(setUrlRes, "Falha ao configurar remote origin após clone.");
    }

    return {
      stdout: [stage1.stdout, stage2.stdout].filter(Boolean).join("\n"),
      stderr: [stage1.stderr, stage2.stderr].filter(Boolean).join("\n"),
    };
  });
}

async function stageBareFetchIntoWorkDir(options: {
  workDir: string;
  remoteUrl: string;
  expectedSavedRemoteUrl?: string;
  sendToken: boolean;
  globalGit?: GlobalGitSettings;
  timeoutMs?: number;
}): Promise<{ stdout: string; stderr: string }> {
  const url = validateSafeGitRemoteUrl(options.remoteUrl);
  const auth = options.sendToken
    ? buildScopedGitAuthConfig({
        targetRemoteUrl: url,
        expectedSavedRemoteUrl: options.expectedSavedRemoteUrl,
        globalGit: options.globalGit,
      })
    : { envVars: [], args: [], secretsToRedact: [], allowedHost: "" };

  return withTempBareStagingDir(options.workDir, async (stagingDir, bareRepoHostPath) => {
    const repoUser = resolveContainerUser(options.workDir, false) || "";

    // Fase 1 (SEM rede, SEM token): cria bare limpo do painel e importa objetos/refs existentes
    // do app apenas para otimizar delta (sem nunca copiar .git/config, hooks ou filtros!)
    const initRes = await execInIsolatedGitContainer({
      binds: [`${stagingDir}:/bare`],
      workingDir: "/bare",
      user: repoUser,
      entrypoint: ["git"],
      cmd: [...HARDENED_GIT_CONFIG_ARGS, "init", "--bare", "/bare/repo.git"],
      allowNetwork: false,
      readOnly: false,
      timeoutMs: 15_000,
    });
    if (initRes.exitCode !== 0) {
      throwGitResultError(initRes, "Falha ao inicializar repositório bare temporário.");
    }

    // Seed best-effort de objetos locais no bare limpo (ignora se repo ainda estiver vazio)
    await execInIsolatedGitContainer({
      binds: [`${options.workDir}:/repo:ro`, `${bareRepoHostPath}:/bare`],
      workingDir: "/bare",
      user: repoUser,
      entrypoint: ["git"],
      cmd: [
        ...HARDENED_GIT_CONFIG_ARGS,
        "-c",
        "protocol.file.allow=always",
        "--git-dir=/bare",
        "fetch",
        "--recurse-submodules=no",
        "--no-tags",
        "--",
        "/repo",
        "+refs/heads/*:refs/seed/heads/*",
        "+refs/remotes/origin/*:refs/seed/origin/*",
      ],
      allowNetwork: false,
      readOnly: false,
      timeoutMs: 25_000,
    }).catch(() => {});

    // Fase 2 (COM rede + token via env): monta EXCLUSIVAMENTE o bare limpo do painel!
    // O workDir do app NÃO é montado — imune a http.curlOptResolve, proxy, sslVerify, smudge, etc.
    const stage2 = await execInIsolatedGitContainer({
      binds: [`${bareRepoHostPath}:/bare`],
      workingDir: "/bare",
      user: repoUser,
      entrypoint: ["git"],
      cmd: [
        ...HARDENED_GIT_CONFIG_ARGS,
        "--git-dir=/bare",
        "fetch",
        "--prune",
        "--recurse-submodules=no",
        "--",
        url,
        "+refs/heads/*:refs/upstream/*",
        "+refs/tags/*:refs/tags/*",
      ],
      allowNetwork: true,
      readOnly: false,
      extraEnv: auth.envVars,
      secretsToRedact: auth.secretsToRedact,
      timeoutMs: options.timeoutMs,
    });
    if (stage2.exitCode !== 0) {
      throwGitResultError(stage2, "Falha ao executar fetch no repositório remoto.");
    }

    // Fase 3 (SEM rede, SEM token): transfere apenas objetos e referências para o workDir
    const stage3 = await execInIsolatedGitContainer({
      workDir: options.workDir,
      binds: [`${options.workDir}:/repo`, `${bareRepoHostPath}:/bare:ro`],
      workingDir: "/repo",
      entrypoint: ["git"],
      cmd: [
        ...HARDENED_GIT_CONFIG_ARGS,
        "-c",
        "protocol.file.allow=always",
        "fetch",
        "--prune",
        "--recurse-submodules=no",
        "--",
        "/bare",
        "+refs/upstream/*:refs/remotes/origin/*",
        "+refs/tags/*:refs/tags/*",
      ],
      allowNetwork: false,
      readOnly: false,
      timeoutMs: options.timeoutMs,
    });
    if (stage3.exitCode !== 0) {
      throwGitResultError(stage3, "Falha ao sincronizar referências remotas para a pasta do app.");
    }

    return {
      stdout: [stage2.stdout, stage3.stdout].filter(Boolean).join("\n"),
      stderr: [stage2.stderr, stage3.stderr].filter(Boolean).join("\n"),
    };
  });
}

/**
 * FETCH seguro em 2 fases via repositório bare temporário.
 */
export async function runStagedGitFetch(options: {
  workDir: string;
  remoteUrl: string;
  expectedSavedRemoteUrl?: string;
  sendToken: boolean;
  globalGit?: GlobalGitSettings;
  timeoutMs?: number;
}): Promise<{ stdout: string; stderr: string }> {
  return stageBareFetchIntoWorkDir(options);
}

/**
 * PULL seguro em 2 fases via repositório bare temporário:
 * 1. Baixa objetos e referências via bare temporário (token nunca vê `workDir`).
 * 2. Faz merge/checkout no `workDir` SEM rede e SEM token (mesmo que exista `filter.*.smudge`,
 *    não há nenhum token no processo pai, no ambiente ou na linha de comando).
 */
export async function runStagedGitPull(options: {
  workDir: string;
  remoteUrl: string;
  expectedSavedRemoteUrl?: string;
  branch?: string;
  sendToken: boolean;
  globalGit?: GlobalGitSettings;
  timeoutMs?: number;
}): Promise<{ stdout: string; stderr: string }> {
  const fetchRes = await stageBareFetchIntoWorkDir(options);

  // Fase 4 (SEM rede, SEM token): resolve branch alvo e executa checkout/merge local
  let targetBranch = (options.branch || "").trim();
  if (!targetBranch) {
    const symRef = await execInIsolatedGitContainer({
      workDir: options.workDir,
      entrypoint: ["git"],
      cmd: [...HARDENED_GIT_CONFIG_ARGS, "symbolic-ref", "--short", "HEAD"],
      allowNetwork: false,
      readOnly: true,
      timeoutMs: 10_000,
    });
    if (symRef.exitCode === 0 && symRef.stdout.trim()) {
      targetBranch = symRef.stdout.trim();
    }
  }

  // Verifica se a referência remota existe; se não, tenta descobrir a branch disponível em origin
  const refExists = async (br: string): Promise<boolean> => {
    if (!br) return false;
    const chk = await execInIsolatedGitContainer({
      workDir: options.workDir,
      entrypoint: ["git"],
      cmd: [...HARDENED_GIT_CONFIG_ARGS, "show-ref", "--verify", "--quiet", `refs/remotes/origin/${br}`],
      allowNetwork: false,
      readOnly: true,
      timeoutMs: 10_000,
    });
    return chk.exitCode === 0;
  };

  if (!(await refExists(targetBranch))) {
    if (options.branch && options.branch.trim()) {
      throw new RouteError(
        400,
        `Branch remota "origin/${options.branch.trim()}" não encontrada no repositório.`
      );
    }
    const listRefs = await execInIsolatedGitContainer({
      workDir: options.workDir,
      entrypoint: ["git"],
      cmd: [
        ...HARDENED_GIT_CONFIG_ARGS,
        "for-each-ref",
        "--format=%(refname:lstrip=3)",
        "refs/remotes/origin",
      ],
      allowNetwork: false,
      readOnly: true,
      timeoutMs: 10_000,
    });
    const remoteBranches = listRefs.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s && s !== "HEAD");
    if (remoteBranches.includes("main")) targetBranch = "main";
    else if (remoteBranches.includes("master")) targetBranch = "master";
    else if (remoteBranches.length > 0) targetBranch = remoteBranches[0];
    else {
      throw new RouteError(400, "O repositório remoto não possui branches para pull.");
    }
  }

  const headCheck = await execInIsolatedGitContainer({
    workDir: options.workDir,
    entrypoint: ["git"],
    cmd: [...HARDENED_GIT_CONFIG_ARGS, "rev-parse", "--verify", "HEAD"],
    allowNetwork: false,
    readOnly: true,
    timeoutMs: 10_000,
  });

  const remoteRef = `refs/remotes/origin/${targetBranch}`;
  let integrateRes: ContainerExecResult;
  if (headCheck.exitCode !== 0) {
    // HEAD ainda sem commits (ex.: init + setRemote + pull): faz checkout inicial sem token/rede
    integrateRes = await execInIsolatedGitContainer({
      workDir: options.workDir,
      entrypoint: ["git"],
      cmd: [
        ...HARDENED_GIT_CONFIG_ARGS,
        "checkout",
        "--no-recurse-submodules",
        "-B",
        targetBranch,
        "--track",
        remoteRef,
      ],
      allowNetwork: false,
      readOnly: false,
      timeoutMs: options.timeoutMs,
    });
  } else {
    // Merge local SEM token e SEM rede (mesmo que filtros smudge existam, não há token para vazar!)
    integrateRes = await execInIsolatedGitContainer({
      workDir: options.workDir,
      entrypoint: ["git"],
      cmd: [...HARDENED_GIT_CONFIG_ARGS, "merge", "--no-edit", remoteRef],
      allowNetwork: false,
      readOnly: false,
      timeoutMs: options.timeoutMs,
    });
  }

  if (integrateRes.exitCode !== 0) {
    throwGitResultError(integrateRes, "Falha ao aplicar alterações do pull no workdir.");
  }

  return {
    stdout: [fetchRes.stdout, integrateRes.stdout].filter(Boolean).join("\n"),
    stderr: [fetchRes.stderr, integrateRes.stderr].filter(Boolean).join("\n"),
  };
}

/**
 * PUSH seguro em 2 fases via repositório bare temporário:
 * - Fase 1 (SEM rede, SEM token): envia apenas objetos e referência da branch alvo do `workDir`
 *   para o repositório bare limpo criado pelo painel.
 * - Fase 2 (COM rede + token via env): monta EXCLUSIVAMENTE `/bare` (sem `workDir`) e envia ao remoto
 *   com `--recurse-submodules=no`.
 * - Fase 3 (SEM rede, SEM token): atualiza `refs/remotes/origin/<branch>` local.
 */
export async function runStagedGitPush(options: {
  workDir: string;
  remoteUrl: string;
  expectedSavedRemoteUrl?: string;
  branch?: string;
  sendToken: boolean;
  globalGit?: GlobalGitSettings;
  timeoutMs?: number;
}): Promise<{ stdout: string; stderr: string }> {
  const url = validateSafeGitRemoteUrl(options.remoteUrl);
  const auth = options.sendToken
    ? buildScopedGitAuthConfig({
        targetRemoteUrl: url,
        expectedSavedRemoteUrl: options.expectedSavedRemoteUrl,
        globalGit: options.globalGit,
      })
    : { envVars: [], args: [], secretsToRedact: [], allowedHost: "" };

  let targetBranch = (options.branch || "").trim();
  if (!targetBranch) {
    const symRef = await execInIsolatedGitContainer({
      workDir: options.workDir,
      entrypoint: ["git"],
      cmd: [...HARDENED_GIT_CONFIG_ARGS, "symbolic-ref", "--short", "HEAD"],
      allowNetwork: false,
      readOnly: true,
      timeoutMs: 10_000,
    });
    if (symRef.exitCode === 0 && symRef.stdout.trim()) {
      targetBranch = symRef.stdout.trim();
    } else {
      throw new RouteError(
        400,
        "Não foi possível identificar a branch atual (HEAD destacado). Informe a branch para push."
      );
    }
  }

  return withTempBareStagingDir(options.workDir, async (stagingDir, bareRepoHostPath) => {
    const repoUser = resolveContainerUser(options.workDir, false) || "";

    // Fase 1 (SEM rede, SEM token): inicializa bare limpo e transfere apenas objetos + ref da branch
    const initRes = await execInIsolatedGitContainer({
      binds: [`${stagingDir}:/bare`],
      workingDir: "/bare",
      user: repoUser,
      entrypoint: ["git"],
      cmd: [...HARDENED_GIT_CONFIG_ARGS, "init", "--bare", "/bare/repo.git"],
      allowNetwork: false,
      readOnly: false,
      timeoutMs: 15_000,
    });
    if (initRes.exitCode !== 0) {
      throwGitResultError(initRes, "Falha ao inicializar repositório bare temporário para push.");
    }

    const stage1 = await execInIsolatedGitContainer({
      binds: [`${options.workDir}:/repo:ro`, `${bareRepoHostPath}:/bare`],
      workingDir: "/repo",
      user: repoUser,
      entrypoint: ["git"],
      cmd: [
        ...HARDENED_GIT_CONFIG_ARGS,
        "-c",
        "protocol.file.allow=always",
        "push",
        "--recurse-submodules=no",
        "--",
        "/bare",
        `refs/heads/${targetBranch}:refs/heads/${targetBranch}`,
      ],
      allowNetwork: false,
      readOnly: false,
      timeoutMs: options.timeoutMs,
    });
    if (stage1.exitCode !== 0) {
      throwGitResultError(
        stage1,
        `Falha ao preparar objetos da branch "${targetBranch}" para envio.`
      );
    }

    // Fase 2 (COM rede + token via env): monta APENAS `/bare` — `workDir` NÃO existe no container!
    const stage2 = await execInIsolatedGitContainer({
      binds: [`${bareRepoHostPath}:/bare`],
      workingDir: "/bare",
      user: repoUser,
      entrypoint: ["git"],
      cmd: [
        ...HARDENED_GIT_CONFIG_ARGS,
        "--git-dir=/bare",
        "push",
        "--recurse-submodules=no",
        "--",
        url,
        `refs/heads/${targetBranch}:refs/heads/${targetBranch}`,
      ],
      allowNetwork: true,
      readOnly: false,
      extraEnv: auth.envVars,
      secretsToRedact: auth.secretsToRedact,
      timeoutMs: options.timeoutMs,
    });
    if (stage2.exitCode !== 0) {
      throwGitResultError(stage2, "Falha ao enviar commits ao repositório remoto.");
    }

    // Fase 3 (SEM rede, SEM token): atualiza referência remota local refs/remotes/origin/<branch>
    await execInIsolatedGitContainer({
      workDir: options.workDir,
      binds: [`${options.workDir}:/repo`, `${bareRepoHostPath}:/bare:ro`],
      workingDir: "/repo",
      entrypoint: ["git"],
      cmd: [
        ...HARDENED_GIT_CONFIG_ARGS,
        "-c",
        "protocol.file.allow=always",
        "fetch",
        "--recurse-submodules=no",
        "--no-tags",
        "--",
        "/bare",
        `refs/heads/${targetBranch}:refs/remotes/origin/${targetBranch}`,
      ],
      allowNetwork: false,
      readOnly: false,
      timeoutMs: 15_000,
    }).catch(() => {});

    if (options.branch) {
      await execInIsolatedGitContainer({
        workDir: options.workDir,
        entrypoint: ["git"],
        cmd: [
          ...HARDENED_GIT_CONFIG_ARGS,
          "branch",
          `--set-upstream-to=origin/${targetBranch}`,
          targetBranch,
        ],
        allowNetwork: false,
        readOnly: false,
        timeoutMs: 10_000,
      }).catch(() => {});
    }

    return {
      stdout: stage2.stdout,
      stderr: stage2.stderr,
    };
  });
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
