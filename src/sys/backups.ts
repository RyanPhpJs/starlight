import { RouteError } from "@app/router";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { promisify } from "node:util";
import zlib from "node:zlib";
import { open, type RootDatabase } from "lmdb";
import { dispatchAppServiceWebhooks, getAppServiceFastMeta } from "./appServices";
import { ROOT_DIR } from "./config";
import {
  assertSafeIdentifier,
  assertValidEngine,
  getRunningServiceConfig,
  waitForDatabaseReady,
} from "./databases";
import {
  DEFAULT_LOCAL_BACKUPS_DIR,
  getBackupProviderByIdRaw,
  type BackupProviderConfig,
  type BackupProviderType,
} from "./globalSettings";
import { getShutdownAbortSignal } from "./processManager";
import {
  assertValidWorkspaceId,
  docker,
  generateUuidV7Compact,
  type WorkspaceDatabaseEngine,
} from "./workspaces";

const execFileAsync = promisify(execFile);
const gzipAsync = promisify(zlib.gzip);
const gunzipAsync = promisify(zlib.gunzip);

export const BACKUPS_DB_PATH = path.join(ROOT_DIR, "db", "backups.lmdb");

export interface BackupRecord {
  id: string;
  kind: "app" | "database";
  workspaceId: string;
  serviceId?: string;
  serviceName?: string;
  engine?: WorkspaceDatabaseEngine;
  database?: string;
  providerId: string;
  providerName: string;
  providerType: BackupProviderType;
  fileName: string;
  remoteKey: string;
  sizeBytes: number;
  note: string;
  createdAt: number;
}

let backupsDb: RootDatabase<BackupRecord, string> | null = null;

function getDb(): RootDatabase<BackupRecord, string> {
  if (backupsDb) return backupsDb;
  fs.mkdirSync(path.dirname(BACKUPS_DB_PATH), { recursive: true });
  backupsDb = open<BackupRecord, string>({
    path: BACKUPS_DB_PATH,
    compression: true,
  });
  return backupsDb;
}

function formatTimestampForFile(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(
    d.getUTCHours()
  )}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
}

function sanitizeSlug(raw: string): string {
  return (
    (raw || "backup")
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64) || "backup"
  );
}

function isGzipBuffer(buf: Buffer): boolean {
  return buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
}

// =============================
// DRIVERS DE PROVEDORES DE BACKUP (Local, S3/R2/MinIO, WebDAV, SFTP)
// =============================

function sha256Hex(data: Buffer | string): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac("sha256", key).update(data, "utf8").digest();
}

function encodeS3PathSegment(str: string): string {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) =>
    "%" + c.charCodeAt(0).toString(16).toUpperCase()
  );
}

function buildS3Target(
  provider: BackupProviderConfig,
  objectKey: string
): { url: URL; canonicalUri: string } {
  const endpoint = (provider.s3Endpoint || "https://s3.amazonaws.com").replace(/\/+$/, "");
  const bucket = provider.s3Bucket || "";
  const cleanKey = objectKey.replace(/^\/+/, "");
  const encodedKey = cleanKey
    .split("/")
    .filter(Boolean)
    .map(encodeS3PathSegment)
    .join("/");

  const baseUrl = new URL(endpoint);
  if (provider.s3ForcePathStyle !== false) {
    const basePath = baseUrl.pathname.replace(/\/+$/, "");
    const pathPart = `${basePath}/${encodeS3PathSegment(bucket)}${encodedKey ? "/" + encodedKey : ""}`;
    baseUrl.pathname = pathPart;
    return { url: baseUrl, canonicalUri: pathPart };
  }

  baseUrl.hostname = `${bucket}.${baseUrl.hostname}`;
  const pathPart = `/${encodedKey}`;
  baseUrl.pathname = pathPart;
  return { url: baseUrl, canonicalUri: pathPart };
}

async function s3SignedFetch(
  provider: BackupProviderConfig,
  method: "GET" | "PUT" | "DELETE" | "HEAD",
  objectKey: string,
  body?: Buffer,
  queryParams?: Record<string, string>
): Promise<globalThis.Response> {
  const region = provider.s3Region || "us-east-1";
  const accessKey = provider.s3AccessKeyId || "";
  const secretKey = provider.s3SecretAccessKey || "";
  const { url, canonicalUri } = buildS3Target(provider, objectKey);

  const sortedQueryKeys = Object.keys(queryParams || {}).sort();
  const canonicalQuery = sortedQueryKeys
    .map((k) => `${encodeS3PathSegment(k)}=${encodeS3PathSegment((queryParams || {})[k])}`)
    .join("&");
  if (canonicalQuery) {
    url.search = `?${canonicalQuery}`;
  }

  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256Hex(body ?? Buffer.alloc(0));
  const hostHeader = url.host;

  const headersToSign: Record<string, string> = {
    host: hostHeader,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
  };
  const signedHeaderKeys = Object.keys(headersToSign).sort();
  const canonicalHeaders = signedHeaderKeys.map((k) => `${k}:${headersToSign[k]}\n`).join("");
  const signedHeadersStr = signedHeaderKeys.join(";");

  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeadersStr,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmacSha256(`AWS4${secretKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, "s3");
  const kSigning = hmacSha256(kService, "aws4_request");
  const signature = crypto
    .createHmac("sha256", kSigning)
    .update(stringToSign, "utf8")
    .digest("hex");

  const authorization = `AWS4-HMAC-SHA256 Credential=${accessKey}/${credentialScope}, SignedHeaders=${signedHeadersStr}, Signature=${signature}`;

  const fetchHeaders: Record<string, string> = {
    Authorization: authorization,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
  };
  if (method === "PUT") {
    fetchHeaders["Content-Type"] = "application/gzip";
  }

  return await fetch(url.toString(), {
    method,
    headers: fetchHeaders,
    body: body ? new Uint8Array(body) : undefined,
    signal: AbortSignal.timeout(120_000),
  });
}

function buildWebdavAuthHeaders(provider: BackupProviderConfig): Record<string, string> {
  const headers: Record<string, string> = {};
  if (provider.webdavUsername) {
    const token = Buffer.from(
      `${provider.webdavUsername}:${provider.webdavPassword || ""}`,
      "utf8"
    ).toString("base64");
    headers["Authorization"] = `Basic ${token}`;
  }
  return headers;
}

function buildWebdavUrl(provider: BackupProviderConfig, relKey: string): string {
  const base = (provider.webdavUrl || "").replace(/\/+$/, "");
  const prefix = (provider.webdavBasePath || "").replace(/^\/+|\/+$/g, "");
  const cleanRel = relKey.replace(/^\/+/, "");
  const fullPath = [prefix, cleanRel]
    .filter(Boolean)
    .join("/")
    .split("/")
    .map((s) => encodeURIComponent(s))
    .join("/");
  return fullPath ? `${base}/${fullPath}` : base;
}

async function ensureWebdavDirectories(
  provider: BackupProviderConfig,
  relKey: string
): Promise<void> {
  const prefix = (provider.webdavBasePath || "").replace(/^\/+|\/+$/g, "");
  const dirParts = [prefix, ...relKey.split("/").slice(0, -1)].filter(Boolean);
  const headers = buildWebdavAuthHeaders(provider);
  let acc = "";
  for (const part of dirParts) {
    acc = acc ? `${acc}/${part}` : part;
    const url = `${(provider.webdavUrl || "").replace(/\/+$/, "")}/${acc
      .split("/")
      .map(encodeURIComponent)
      .join("/")}`;
    await fetch(url, {
      method: "MKCOL",
      headers,
      signal: AbortSignal.timeout(15_000),
    }).catch(() => {});
  }
}

export function computeSshKeySha256Fingerprint(keyBase64: string): string {
  const raw = Buffer.from(keyBase64.trim(), "base64");
  const digest = crypto.createHash("sha256").update(raw).digest("base64").replace(/=+$/, "");
  return `SHA256:${digest}`;
}

export async function preparePinnedSftpKnownHosts(
  provider: BackupProviderConfig
): Promise<{ knownHostsPath: string; cleanup: () => Promise<void> }> {
  const host = (provider.sftpHost || "").trim();
  const port = Number(provider.sftpPort) || 22;
  const rawHostKey = (provider.sftpHostKey || "").trim();

  if (!host || host.startsWith("-") || /[\s\r\n\0]/.test(host)) {
    throw new RouteError(400, "Host SFTP inválido.");
  }
  if (!rawHostKey) {
    throw new RouteError(
      400,
      "Host Key SSH não configurada para este provedor SFTP. Configure a chave pública ou fingerprint SHA256 em Configurações → Provedores de Backup para impedir interceptação (MITM)."
    );
  }
  if (/[\r\n\0]/.test(rawHostKey)) {
    throw new RouteError(400, "Host Key SSH inválida.");
  }

  const hostPattern = port === 22 ? host : `[${host}]:${port}`;
  let knownHostsLine = "";

  if (rawHostKey.startsWith("SHA256:")) {
    const expectedFp = `SHA256:${rawHostKey.slice("SHA256:".length).replace(/=+$/, "")}`;
    let scanStdout = "";
    try {
      const scanRes = await execFileAsync(
        "ssh-keyscan",
        ["-T", "10", "-p", String(port), "--", host],
        {
          timeout: 15_000,
          signal: getShutdownAbortSignal(),
        }
      );
      scanStdout = scanRes.stdout || "";
    } catch (err: any) {
      throw new RouteError(
        502,
        `Falha ao obter a chave do host SFTP ${host}:${port} para validar o fingerprint SHA256: ${(err?.stderr || err?.message || "erro de conexão").trim()}`
      );
    }

    const expectedBuf = Buffer.from(expectedFp, "utf8");
    for (const line of scanStdout.split(/\r?\n/)) {
      const clean = line.trim();
      if (!clean || clean.startsWith("#")) continue;
      const parts = clean.split(/\s+/);
      if (parts.length < 3) continue;
      const algo = parts[1];
      const keyB64 = parts[2];
      const actualFp = computeSshKeySha256Fingerprint(keyB64);
      const actualBuf = Buffer.from(actualFp, "utf8");
      if (actualBuf.length === expectedBuf.length && crypto.timingSafeEqual(actualBuf, expectedBuf)) {
        knownHostsLine = `${hostPattern} ${algo} ${keyB64}\n`;
        break;
      }
    }

    if (!knownHostsLine) {
      throw new RouteError(
        403,
        `Verificação de identidade SFTP falhou para ${host}:${port}: nenhuma chave apresentada corresponde ao fingerprint ${expectedFp} (possível ataque MITM ou rotação não autorizada de chave).`
      );
    }
  } else {
    const parts = rawHostKey.split(/\s+/);
    let algo = "";
    let keyB64 = "";
    if (parts.length >= 2 && /^(?:ssh-|ecdsa-sha2-|sk-)/.test(parts[0])) {
      algo = parts[0];
      keyB64 = parts[1];
    } else if (parts.length >= 3 && /^(?:ssh-|ecdsa-sha2-|sk-)/.test(parts[1])) {
      algo = parts[1];
      keyB64 = parts[2];
    }
    if (!algo || !keyB64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(keyB64)) {
      throw new RouteError(
        400,
        "Host Key SSH configurada no provedor SFTP é inválida. Use 'ssh-ed25519 AAAA...' ou 'SHA256:...'."
      );
    }
    knownHostsLine = `${hostPattern} ${algo} ${keyB64}\n`;
  }

  const knownHostsPath = path.join(
    os.tmpdir(),
    `starlight-sftp-kh-${crypto.randomBytes(12).toString("hex")}`
  );
  await fsp.writeFile(knownHostsPath, knownHostsLine, {
    encoding: "utf8",
    mode: 0o600,
    flag: "wx",
  });

  return {
    knownHostsPath,
    cleanup: async () => {
      await fsp.unlink(knownHostsPath).catch(() => {});
    },
  };
}

async function runSftpCommand(
  provider: BackupProviderConfig,
  args: string[],
  cmdBin: "scp" | "ssh"
): Promise<string> {
  const host = (provider.sftpHost || "").trim();
  const port = String(provider.sftpPort || 22);
  const user = (provider.sftpUsername || "").trim();
  const password = provider.sftpPassword || "";
  const portFlag = cmdBin === "scp" ? "-P" : "-p";

  const pinned = await preparePinnedSftpKnownHosts(provider);

  const baseArgs = [
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    `UserKnownHostsFile=${pinned.knownHostsPath}`,
    "-o",
    "GlobalKnownHostsFile=/dev/null",
    "-o",
    "CheckHostIP=no",
    "-o",
    "ConnectTimeout=15",
    ...(password ? [] : ["-o", "BatchMode=yes"]),
    portFlag,
    port,
    ...args,
  ];

  try {
    if (password) {
      const res = await execFileAsync("sshpass", ["-e", cmdBin, ...baseArgs], {
        timeout: 120_000,
        env: { ...process.env, SSHPASS: password },
        signal: getShutdownAbortSignal(),
      });
      return res.stdout || "";
    }
    const res = await execFileAsync(cmdBin, baseArgs, {
      timeout: 120_000,
      signal: getShutdownAbortSignal(),
    });
    return res.stdout || "";
  } catch (err: any) {
    if (err instanceof RouteError) {
      throw err;
    }
    if (err?.code === "ENOENT" && password) {
      throw new RouteError(
        500,
        "O utilitário 'sshpass' não está instalado no servidor para autenticação SFTP por senha."
      );
    }
    throw new RouteError(
      500,
      `Erro SFTP (${user}@${host}): ${(err?.stderr || err?.message || "falha de conexão").trim()}`
    );
  } finally {
    await pinned.cleanup();
  }
}

async function uploadBufferToProvider(
  provider: BackupProviderConfig,
  relKey: string,
  data: Buffer
): Promise<string> {
  const cleanRel = relKey.replace(/^\/+/, "");

  if (provider.type === "local") {
    const baseDir = provider.localDir || DEFAULT_LOCAL_BACKUPS_DIR;
    const targetPath = path.join(baseDir, cleanRel);
    await fsp.mkdir(path.dirname(targetPath), { recursive: true });
    await fsp.writeFile(targetPath, data);
    return cleanRel;
  }

  if (provider.type === "s3") {
    const fullKey = provider.s3Prefix ? `${provider.s3Prefix}/${cleanRel}` : cleanRel;
    const res = await s3SignedFetch(provider, "PUT", fullKey, data);
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new RouteError(
        500,
        `Falha ao enviar backup ao S3 (${res.status}): ${text.slice(0, 300)}`
      );
    }
    return fullKey;
  }

  if (provider.type === "webdav") {
    await ensureWebdavDirectories(provider, cleanRel);
    const url = buildWebdavUrl(provider, cleanRel);
    const res = await fetch(url, {
      method: "PUT",
      headers: {
        ...buildWebdavAuthHeaders(provider),
        "Content-Type": "application/octet-stream",
      },
      body: new Uint8Array(data),
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new RouteError(
        500,
        `Falha ao enviar backup ao WebDAV (${res.status}): ${text.slice(0, 300)}`
      );
    }
    return cleanRel;
  }

  if (provider.type === "sftp") {
    const tmpFile = path.join(os.tmpdir(), `sl-bkp-${generateUuidV7Compact()}`);
    await fsp.writeFile(tmpFile, data);
    try {
      const remoteFull = path.posix.join(provider.sftpRemoteDir || "/backups", cleanRel);
      const remoteDir = path.posix.dirname(remoteFull);
      const target = `${provider.sftpUsername}@${provider.sftpHost}`;
      await runSftpCommand(provider, [target, `mkdir -p ${JSON.stringify(remoteDir)}`], "ssh");
      await runSftpCommand(provider, [tmpFile, `${target}:${remoteFull}`], "scp");
      return remoteFull;
    } finally {
      await fsp.rm(tmpFile, { force: true }).catch(() => {});
    }
  }

  throw new RouteError(400, "Tipo de provedor de backup não suportado.");
}

async function downloadBufferFromProvider(
  provider: BackupProviderConfig,
  remoteKey: string
): Promise<Buffer> {
  if (provider.type === "local") {
    const baseDir = provider.localDir || DEFAULT_LOCAL_BACKUPS_DIR;
    const targetPath = path.join(baseDir, remoteKey.replace(/^\/+/, ""));
    if (!fs.existsSync(targetPath)) {
      throw new RouteError(404, "Arquivo de backup não encontrado no armazenamento local.");
    }
    return await fsp.readFile(targetPath);
  }

  if (provider.type === "s3") {
    const res = await s3SignedFetch(provider, "GET", remoteKey);
    if (!res.ok) {
      throw new RouteError(
        res.status === 404 ? 404 : 500,
        `Falha ao baixar backup do S3 (${res.status}).`
      );
    }
    return Buffer.from(await res.arrayBuffer());
  }

  if (provider.type === "webdav") {
    const url = buildWebdavUrl(provider, remoteKey);
    const res = await fetch(url, {
      method: "GET",
      headers: buildWebdavAuthHeaders(provider),
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) {
      throw new RouteError(
        res.status === 404 ? 404 : 500,
        `Falha ao baixar backup do WebDAV (${res.status}).`
      );
    }
    return Buffer.from(await res.arrayBuffer());
  }

  if (provider.type === "sftp") {
    const tmpFile = path.join(os.tmpdir(), `sl-bkp-dl-${generateUuidV7Compact()}`);
    try {
      const target = `${provider.sftpUsername}@${provider.sftpHost}`;
      await runSftpCommand(provider, [`${target}:${remoteKey}`, tmpFile], "scp");
      return await fsp.readFile(tmpFile);
    } finally {
      await fsp.rm(tmpFile, { force: true }).catch(() => {});
    }
  }

  throw new RouteError(400, "Tipo de provedor não suportado.");
}

async function deleteObjectFromProvider(
  provider: BackupProviderConfig,
  remoteKey: string
): Promise<void> {
  if (provider.type === "local") {
    const baseDir = provider.localDir || DEFAULT_LOCAL_BACKUPS_DIR;
    const targetPath = path.join(baseDir, remoteKey.replace(/^\/+/, ""));
    await fsp.rm(targetPath, { force: true }).catch(() => {});
    return;
  }

  if (provider.type === "s3") {
    await s3SignedFetch(provider, "DELETE", remoteKey).catch(() => {});
    return;
  }

  if (provider.type === "webdav") {
    const url = buildWebdavUrl(provider, remoteKey);
    await fetch(url, {
      method: "DELETE",
      headers: buildWebdavAuthHeaders(provider),
      signal: AbortSignal.timeout(30_000),
    }).catch(() => {});
    return;
  }

  if (provider.type === "sftp") {
    const target = `${provider.sftpUsername}@${provider.sftpHost}`;
    await runSftpCommand(provider, [target, `rm -f ${JSON.stringify(remoteKey)}`], "ssh").catch(
      () => {}
    );
  }
}

export async function testBackupProviderConnection(
  providerId: string
): Promise<{ ok: true; message: string }> {
  const provider = getBackupProviderByIdRaw(providerId);

  if (provider.type === "local") {
    const dir = provider.localDir || DEFAULT_LOCAL_BACKUPS_DIR;
    await fsp.mkdir(dir, { recursive: true });
    const probe = path.join(dir, `.probe-${Date.now()}`);
    await fsp.writeFile(probe, "ok");
    await fsp.rm(probe, { force: true });
    return { ok: true, message: `Diretório local gravável: ${dir}` };
  }

  if (provider.type === "s3") {
    const res = await s3SignedFetch(provider, "GET", "", undefined, {
      "list-type": "2",
      "max-keys": "1",
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new RouteError(
        400,
        `Falha ao conectar no S3 (${res.status}): ${txt.slice(0, 240)}`
      );
    }
    return {
      ok: true,
      message: `Conexão S3 verificada com sucesso (bucket: ${provider.s3Bucket}).`,
    };
  }

  if (provider.type === "webdav") {
    const url = buildWebdavUrl(provider, "");
    const res = await fetch(url, {
      method: "OPTIONS",
      headers: buildWebdavAuthHeaders(provider),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      throw new RouteError(400, `Falha na conexão WebDAV (HTTP ${res.status}).`);
    }
    return { ok: true, message: `Conexão WebDAV verificada (${provider.webdavUrl}).` };
  }

  if (provider.type === "sftp") {
    const target = `${provider.sftpUsername}@${provider.sftpHost}`;
    await runSftpCommand(provider, [target, "echo ok"], "ssh");
    return { ok: true, message: `Conexão SFTP verificada (${target}).` };
  }

  throw new RouteError(400, "Provedor desconhecido.");
}

// =============================
// EXEC BINÁRIO DENTRO DO CONTAINER (DUMP / IMPORT DE BANCOS)
// =============================

async function execInContainerBinary(
  containerName: string,
  cmd: string[],
  env?: string[],
  stdinData?: Buffer
): Promise<{ stdout: Buffer; stderr: string; exitCode: number }> {
  const container = docker.getContainer(containerName);
  const hasStdin = Boolean(stdinData);
  const exec = await container.exec({
    Cmd: cmd,
    Env: env,
    AttachStdin: hasStdin,
    AttachStdout: true,
    AttachStderr: true,
  });

  const stream = await exec.start({ hijack: true, stdin: hasStdin });
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];

  const stdoutSink = new Writable({
    write(chunk, _enc, cb) {
      stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      cb();
    },
  });

  const stderrSink = new Writable({
    write(chunk, _enc, cb) {
      stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      cb();
    },
  });

  const donePromise = new Promise<void>((resolve, reject) => {
    docker.modem.demuxStream(stream, stdoutSink, stderrSink);
    stream.on("end", () => resolve());
    stream.on("error", (err: Error) => reject(err));
  });

  if (stdinData) {
    await new Promise<void>((resolve, reject) => {
      stream.write(stdinData, (err?: Error | null) => {
        if (err) reject(err);
        else {
          try {
            stream.end();
          } catch {
            // ignore
          }
          resolve();
        }
      });
    });
  }

  await donePromise;
  const inspect = await exec.inspect();

  return {
    stdout: Buffer.concat(stdoutChunks),
    stderr: Buffer.concat(stderrChunks).toString("utf8"),
    exitCode: typeof inspect.ExitCode === "number" ? inspect.ExitCode : 0,
  };
}

// =============================
// BACKUPS DE APPS (EXPORTAR ARQUIVOS & RESTAURAR)
// =============================

export async function createAppServiceBackup(
  rawWorkspaceId: string,
  rawServiceId: string,
  options?: { providerId?: string; note?: string }
): Promise<BackupRecord> {
  const meta = getAppServiceFastMeta(rawWorkspaceId, rawServiceId);
  const provider = getBackupProviderByIdRaw(options?.providerId);
  await fsp.mkdir(meta.workDir, { recursive: true });

  const now = Date.now();
  const id = generateUuidV7Compact();
  const fileName = `app_${sanitizeSlug(meta.name)}_${formatTimestampForFile(now)}.tar.gz`;
  const tmpArchive = path.join(os.tmpdir(), `sl-app-bkp-${id}.tar.gz`);

  try {
    await execFileAsync(
      "tar",
      ["-czf", tmpArchive, "--exclude=.certs", "-C", meta.workDir, "."],
      { timeout: 180_000, signal: getShutdownAbortSignal() }
    );
    const archiveBuf = await fsp.readFile(tmpArchive);
    const relKey = `workspaces/${meta.workspaceId}/apps/${meta.id}/${fileName}`;
    const storedKey = await uploadBufferToProvider(provider, relKey, archiveBuf);

    const record: BackupRecord = {
      id,
      kind: "app",
      workspaceId: meta.workspaceId,
      serviceId: meta.id,
      serviceName: meta.name,
      providerId: provider.id,
      providerName: provider.name,
      providerType: provider.type,
      fileName,
      remoteKey: storedKey,
      sizeBytes: archiveBuf.length,
      note: (options?.note || "").trim().slice(0, 200),
      createdAt: now,
    };

    await getDb().put(id, record);
    void dispatchAppServiceWebhooks(
      meta.workspaceId,
      meta.id,
      "service.backup",
      `Backup "${fileName}" criado (${Math.round(archiveBuf.length / 1024)} KB) no provedor ${provider.name}.`
    );
    return record;
  } catch (err: any) {
    if (err instanceof RouteError) throw err;
    throw new RouteError(
      500,
      `Falha ao criar backup dos arquivos do app: ${err?.stderr || err?.message || "erro"}`
    );
  } finally {
    await fsp.rm(tmpArchive, { force: true }).catch(() => {});
  }
}

async function extractTarGzIntoDir(archiveBuffer: Buffer, targetDir: string): Promise<void> {
  const tmpArchive = path.join(os.tmpdir(), `sl-restore-${generateUuidV7Compact()}.tar.gz`);
  await fsp.writeFile(tmpArchive, archiveBuffer);

  try {
    // Valida entradas do tar contra path traversal antes de extrair
    const listRes = await execFileAsync("tar", ["-tzf", tmpArchive], {
      timeout: 30_000,
      signal: getShutdownAbortSignal(),
    });
    for (const entry of (listRes.stdout || "").split("\n")) {
      const clean = entry.trim();
      if (!clean) continue;
      if (clean.startsWith("/") || clean.split("/").includes("..")) {
        throw new RouteError(
          400,
          `Arquivo de backup contém caminho inseguro ("${clean}") e foi bloqueado.`
        );
      }
    }

    await fsp.mkdir(targetDir, { recursive: true });
    await execFileAsync(
      "tar",
      ["-xzf", tmpArchive, "--no-same-owner", "-C", targetDir],
      { timeout: 180_000, signal: getShutdownAbortSignal() }
    );
  } catch (err: any) {
    if (err instanceof RouteError) throw err;
    throw new RouteError(
      400,
      `Falha ao extrair backup (.tar.gz): ${err?.stderr || err?.message || "arquivo inválido"}`
    );
  } finally {
    await fsp.rm(tmpArchive, { force: true }).catch(() => {});
  }
}

export async function restoreAppServiceBackup(
  rawWorkspaceId: string,
  rawServiceId: string,
  backupId: string
): Promise<{ restored: true; fileName: string }> {
  const meta = getAppServiceFastMeta(rawWorkspaceId, rawServiceId);
  const record = getDb().get(backupId);
  if (!record || record.kind !== "app" || record.serviceId !== meta.id) {
    throw new RouteError(404, "Backup não encontrado para este serviço.");
  }

  const provider = getBackupProviderByIdRaw(record.providerId);
  const archiveBuf = await downloadBufferFromProvider(provider, record.remoteKey);
  await extractTarGzIntoDir(archiveBuf, meta.workDir);
  return { restored: true, fileName: record.fileName };
}

export async function importAppServiceBackupBuffer(
  rawWorkspaceId: string,
  rawServiceId: string,
  fileName: string,
  buffer: Buffer
): Promise<{ restored: true; fileName: string }> {
  const meta = getAppServiceFastMeta(rawWorkspaceId, rawServiceId);
  if (!buffer || buffer.length === 0) {
    throw new RouteError(400, "Arquivo de backup vazio.");
  }
  await extractTarGzIntoDir(buffer, meta.workDir);
  return { restored: true, fileName: fileName || "backup.tar.gz" };
}

// =============================
// BACKUPS DE BANCOS DE DADOS (DUMP & IMPORT)
// =============================

export async function createDatabaseBackup(
  rawWorkspaceId: string,
  rawEngine: string,
  rawDatabase: string,
  options?: { providerId?: string; note?: string }
): Promise<BackupRecord> {
  const workspaceId = assertValidWorkspaceId(rawWorkspaceId);
  const engine = assertValidEngine(rawEngine);
  const config = await getRunningServiceConfig(workspaceId, engine);
  const provider = getBackupProviderByIdRaw(options?.providerId);

  const database =
    engine === "redis"
      ? (rawDatabase || "db0").trim()
      : assertSafeIdentifier(rawDatabase, "Nome do banco");

  const now = Date.now();
  const id = generateUuidV7Compact();
  let dumpBuffer: Buffer;
  let ext = "sql.gz";

  if (engine === "postgres") {
    const res = await execInContainerBinary(
      config.containerName,
      [
        "pg_dump",
        "-U",
        config.username,
        "--clean",
        "--if-exists",
        "--no-owner",
        "--no-privileges",
        database,
      ],
      [`PGPASSWORD=${config.password}`]
    );
    if (res.exitCode !== 0) {
      throw new RouteError(
        500,
        `Falha ao executar pg_dump: ${res.stderr.trim() || "erro desconhecido"}`
      );
    }
    dumpBuffer = await gzipAsync(res.stdout);
    ext = "sql.gz";
  } else if (engine === "mysql" || engine === "mariadb") {
    const dumpBin = engine === "mariadb" ? "mariadb-dump" : "mysqldump";
    const res = await execInContainerBinary(config.containerName, [
      dumpBin,
      "-u",
      "root",
      `-p${config.password}`,
      "--single-transaction",
      "--routines",
      "--triggers",
      database,
    ]);
    if (res.exitCode !== 0) {
      throw new RouteError(
        500,
        `Falha ao executar ${dumpBin}: ${res.stderr.trim() || "erro desconhecido"}`
      );
    }
    dumpBuffer = await gzipAsync(res.stdout);
    ext = "sql.gz";
  } else if (engine === "mongodb") {
    const res = await execInContainerBinary(config.containerName, [
      "mongodump",
      "--username",
      config.username,
      "--password",
      config.password,
      "--authenticationDatabase",
      "admin",
      "--db",
      database,
      "--archive",
      "--gzip",
    ]);
    if (res.exitCode !== 0) {
      throw new RouteError(
        500,
        `Falha ao executar mongodump: ${res.stderr.trim() || "erro desconhecido"}`
      );
    }
    dumpBuffer = res.stdout;
    ext = "archive.gz";
  } else if (engine === "redis") {
    const saveRes = await execInContainerBinary(config.containerName, [
      "redis-cli",
      "-a",
      config.password,
      "--no-auth-warning",
      "SAVE",
    ]);
    if (saveRes.exitCode !== 0) {
      throw new RouteError(500, `Falha no SAVE Redis: ${saveRes.stderr.trim()}`);
    }
    const rdbPath = path.join(config.dataDir, "dump.rdb");
    if (!fs.existsSync(rdbPath)) {
      throw new RouteError(404, "Arquivo dump.rdb não encontrado no volume do Redis.");
    }
    const rawRdb = await fsp.readFile(rdbPath);
    dumpBuffer = await gzipAsync(rawRdb);
    ext = "rdb.gz";
  } else {
    throw new RouteError(400, "Motor de banco de dados não suportado para dump.");
  }

  const fileName = `db_${engine}_${sanitizeSlug(database)}_${formatTimestampForFile(now)}.${ext}`;
  const relKey = `workspaces/${workspaceId}/databases/${engine}/${sanitizeSlug(database)}/${fileName}`;
  const storedKey = await uploadBufferToProvider(provider, relKey, dumpBuffer);

  const record: BackupRecord = {
    id,
    kind: "database",
    workspaceId,
    engine,
    database,
    providerId: provider.id,
    providerName: provider.name,
    providerType: provider.type,
    fileName,
    remoteKey: storedKey,
    sizeBytes: dumpBuffer.length,
    note: (options?.note || "").trim().slice(0, 200),
    createdAt: now,
  };

  await getDb().put(id, record);
  return record;
}

export async function importDatabaseBackupBuffer(
  rawWorkspaceId: string,
  rawEngine: string,
  rawDatabase: string,
  fileName: string,
  rawBuffer: Buffer
): Promise<{ imported: true; fileName: string; database: string }> {
  const workspaceId = assertValidWorkspaceId(rawWorkspaceId);
  const engine = assertValidEngine(rawEngine);
  const config = await getRunningServiceConfig(workspaceId, engine);

  if (!rawBuffer || rawBuffer.length === 0) {
    throw new RouteError(400, "Arquivo de backup vazio.");
  }

  const database =
    engine === "redis"
      ? (rawDatabase || "db0").trim()
      : assertSafeIdentifier(rawDatabase, "Nome do banco");

  if (engine === "postgres") {
    const sqlBuf = isGzipBuffer(rawBuffer) ? await gunzipAsync(rawBuffer) : rawBuffer;
    const res = await execInContainerBinary(
      config.containerName,
      ["psql", "-U", config.username, "-d", database, "-v", "ON_ERROR_STOP=1"],
      [`PGPASSWORD=${config.password}`],
      sqlBuf
    );
    if (res.exitCode !== 0) {
      throw new RouteError(
        400,
        `Falha ao importar dump PostgreSQL: ${res.stderr.trim() || res.stdout.toString("utf8").trim()}`
      );
    }
    return { imported: true, fileName, database };
  }

  if (engine === "mysql" || engine === "mariadb") {
    const cli = engine === "mariadb" ? "mariadb" : "mysql";
    const sqlBuf = isGzipBuffer(rawBuffer) ? await gunzipAsync(rawBuffer) : rawBuffer;
    const res = await execInContainerBinary(
      config.containerName,
      [cli, "-u", "root", `-p${config.password}`, database],
      undefined,
      sqlBuf
    );
    if (res.exitCode !== 0) {
      throw new RouteError(
        400,
        `Falha ao importar dump ${engine}: ${res.stderr.trim() || res.stdout.toString("utf8").trim()}`
      );
    }
    return { imported: true, fileName, database };
  }

  if (engine === "mongodb") {
    const args = [
      "mongorestore",
      "--username",
      config.username,
      "--password",
      config.password,
      "--authenticationDatabase",
      "admin",
      `--nsInclude=${database}.*`,
      "--drop",
      "--archive",
    ];
    if (isGzipBuffer(rawBuffer)) {
      args.push("--gzip");
    }
    const res = await execInContainerBinary(config.containerName, args, undefined, rawBuffer);
    if (res.exitCode !== 0) {
      throw new RouteError(
        400,
        `Falha ao importar backup MongoDB: ${res.stderr.trim() || res.stdout.toString("utf8").trim()}`
      );
    }
    return { imported: true, fileName, database };
  }

  if (engine === "redis") {
    const rdbBuf = isGzipBuffer(rawBuffer) ? await gunzipAsync(rawBuffer) : rawBuffer;
    const rdbPath = path.join(config.dataDir, "dump.rdb");
    await fsp.mkdir(config.dataDir, { recursive: true });
    await fsp.writeFile(rdbPath, rdbBuf);
    await docker.getContainer(config.containerName).restart({ t: 10 });
    await waitForDatabaseReady(config, 20000);
    return { imported: true, fileName, database };
  }

  throw new RouteError(400, "Motor de banco de dados não suportado.");
}

export async function restoreDatabaseBackup(
  rawWorkspaceId: string,
  rawEngine: string,
  rawDatabase: string,
  backupId: string
): Promise<{ imported: true; fileName: string; database: string }> {
  const workspaceId = assertValidWorkspaceId(rawWorkspaceId);
  const engine = assertValidEngine(rawEngine);
  const record = getDb().get(backupId);
  if (
    !record ||
    record.kind !== "database" ||
    record.workspaceId !== workspaceId ||
    record.engine !== engine
  ) {
    throw new RouteError(404, "Backup de banco de dados não encontrado.");
  }

  const provider = getBackupProviderByIdRaw(record.providerId);
  const dumpBuf = await downloadBufferFromProvider(provider, record.remoteKey);
  const targetDb = rawDatabase || record.database || "";
  return await importDatabaseBackupBuffer(
    workspaceId,
    engine,
    targetDb,
    record.fileName,
    dumpBuf
  );
}

// =============================
// LISTAR, BAIXAR E REMOVER BACKUPS
// =============================

export function listBackups(filter: {
  kind?: "app" | "database";
  workspaceId?: string;
  serviceId?: string;
  engine?: WorkspaceDatabaseEngine;
  database?: string;
}): BackupRecord[] {
  const db = getDb();
  const list: BackupRecord[] = [];
  for (const { value } of db.getRange()) {
    if (!value) continue;
    if (filter.kind && value.kind !== filter.kind) continue;
    if (filter.workspaceId && value.workspaceId !== filter.workspaceId) continue;
    if (filter.serviceId && value.serviceId !== filter.serviceId) continue;
    if (filter.engine && value.engine !== filter.engine) continue;
    if (filter.database && value.database !== filter.database) continue;
    list.push(value);
  }
  list.sort((a, b) => b.createdAt - a.createdAt);
  return list;
}

export function getBackupRecordById(backupId: string): BackupRecord {
  const rec = getDb().get(backupId);
  if (!rec) throw new RouteError(404, "Backup não encontrado.");
  return rec;
}

export async function downloadBackupFile(
  backupId: string
): Promise<{ fileName: string; buffer: Buffer }> {
  const rec = getBackupRecordById(backupId);
  const provider = getBackupProviderByIdRaw(rec.providerId);
  const buffer = await downloadBufferFromProvider(provider, rec.remoteKey);
  return { fileName: rec.fileName, buffer };
}

export async function deleteBackupRecord(backupId: string): Promise<{ id: string; deleted: true }> {
  const rec = getDb().get(backupId);
  if (!rec) throw new RouteError(404, "Backup não encontrado.");
  try {
    const provider = getBackupProviderByIdRaw(rec.providerId);
    await deleteObjectFromProvider(provider, rec.remoteKey);
  } catch {
    // Se o provedor já foi removido, ainda assim remove o registro do índice
  }
  await getDb().remove(backupId);
  return { id: backupId, deleted: true };
}
