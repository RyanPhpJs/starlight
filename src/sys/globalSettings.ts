import { RouteError } from "@app/router";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { open, type RootDatabase } from "lmdb";
import {
  ensurePanelPasswordHashed,
  hashPasswordArgon2,
  verifyCredentials,
} from "./auth";
import { loadPanelCredentials, ROOT_DIR, savePanelCredentials } from "./config";
import { generateUuidV7Compact } from "./workspaces";

export const SETTINGS_DB_PATH = path.join(ROOT_DIR, "db", "settings.lmdb");
export const DEFAULT_LOCAL_BACKUPS_DIR =
  process.env.STARLIGHT_BACKUPS_DIR?.trim() ||
  (process.env.STARLIGHT_DATA_DIR?.trim()
    ? path.join(process.env.STARLIGHT_DATA_DIR.trim(), "backups")
    : path.join(ROOT_DIR, "data", "backups"));

export type BackupProviderType = "local" | "s3" | "webdav" | "sftp";

export interface BackupProviderConfig {
  id: string;
  name: string;
  type: BackupProviderType;
  isDefault: boolean;
  // Local
  localDir?: string;
  // S3 / R2 / MinIO / B2 (S3-compatible)
  s3Endpoint?: string;
  s3Region?: string;
  s3Bucket?: string;
  s3Prefix?: string;
  s3AccessKeyId?: string;
  s3SecretAccessKey?: string;
  s3ForcePathStyle?: boolean;
  // WebDAV (Nextcloud, OwnCloud, Storage Box)
  webdavUrl?: string;
  webdavUsername?: string;
  webdavPassword?: string;
  webdavBasePath?: string;
  // SFTP
  sftpHost?: string;
  sftpPort?: number;
  sftpUsername?: string;
  sftpPassword?: string;
  sftpRemoteDir?: string;
  sftpHostKey?: string;
  createdAt: number;
  updatedAt: number;
}

export interface BackupProviderPublic {
  id: string;
  name: string;
  type: BackupProviderType;
  isDefault: boolean;
  localDir?: string;
  s3Endpoint?: string;
  s3Region?: string;
  s3Bucket?: string;
  s3Prefix?: string;
  s3AccessKeyId?: string;
  hasS3Secret?: boolean;
  s3ForcePathStyle?: boolean;
  webdavUrl?: string;
  webdavUsername?: string;
  hasWebdavPassword?: boolean;
  webdavBasePath?: string;
  sftpHost?: string;
  sftpPort?: number;
  sftpUsername?: string;
  hasSftpPassword?: boolean;
  sftpRemoteDir?: string;
  sftpHostKey?: string;
  createdAt: number;
  updatedAt: number;
}

export interface GlobalGitSettings {
  userName: string;
  userEmail: string;
  accessToken: string;
  allowedHost: string;
  updatedAt: number;
}

export interface GlobalGitSettingsPublic {
  userName: string;
  userEmail: string;
  hasAccessToken: boolean;
  accessTokenPreview: string;
  allowedHost: string;
  updatedAt: number;
}

const KEY_BACKUP_PROVIDERS = "global:backup_providers";
const KEY_GIT_SETTINGS = "global:git";

let settingsDb: RootDatabase<any, string> | null = null;

function getDb(): RootDatabase<any, string> {
  if (settingsDb) return settingsDb;
  fs.mkdirSync(path.dirname(SETTINGS_DB_PATH), { recursive: true });
  settingsDb = open<any, string>({
    path: SETTINGS_DB_PATH,
    compression: true,
  });
  return settingsDb;
}

function ensureDefaultLocalProvider(list: BackupProviderConfig[]): BackupProviderConfig[] {
  if (list.length > 0) {
    if (!list.some((p) => p.isDefault)) {
      list[0] = { ...list[0], isDefault: true };
    }
    return list;
  }
  const now = Date.now();
  const localDefault: BackupProviderConfig = {
    id: "local-default",
    name: "Armazenamento Local (Servidor)",
    type: "local",
    isDefault: true,
    localDir: DEFAULT_LOCAL_BACKUPS_DIR,
    createdAt: now,
    updatedAt: now,
  };
  return [localDefault];
}

export function getBackupProvidersRaw(): BackupProviderConfig[] {
  const db = getDb();
  const stored = db.get(KEY_BACKUP_PROVIDERS);
  if (Array.isArray(stored) && stored.length > 0) {
    return ensureDefaultLocalProvider(stored as BackupProviderConfig[]);
  }
  const init = ensureDefaultLocalProvider([]);
  db.putSync(KEY_BACKUP_PROVIDERS, init);
  return init;
}

export function getBackupProviderByIdRaw(providerId?: string): BackupProviderConfig {
  const list = getBackupProvidersRaw();
  if (providerId && providerId.trim()) {
    const found = list.find((p) => p.id === providerId.trim());
    if (!found) {
      throw new RouteError(404, "Provedor de backup não encontrado.");
    }
    return found;
  }
  const def = list.find((p) => p.isDefault) || list[0];
  return def;
}

export function sanitizeBackupProvider(p: BackupProviderConfig): BackupProviderPublic {
  return {
    id: p.id,
    name: p.name,
    type: p.type,
    isDefault: p.isDefault,
    localDir: p.localDir,
    s3Endpoint: p.s3Endpoint,
    s3Region: p.s3Region,
    s3Bucket: p.s3Bucket,
    s3Prefix: p.s3Prefix,
    s3AccessKeyId: p.s3AccessKeyId,
    hasS3Secret: Boolean(p.s3SecretAccessKey && p.s3SecretAccessKey.length > 0),
    s3ForcePathStyle: p.s3ForcePathStyle !== false,
    webdavUrl: p.webdavUrl,
    webdavUsername: p.webdavUsername,
    hasWebdavPassword: Boolean(p.webdavPassword && p.webdavPassword.length > 0),
    webdavBasePath: p.webdavBasePath,
    sftpHost: p.sftpHost,
    sftpPort: p.sftpPort,
    sftpUsername: p.sftpUsername,
    hasSftpPassword: Boolean(p.sftpPassword && p.sftpPassword.length > 0),
    sftpRemoteDir: p.sftpRemoteDir,
    sftpHostKey: p.sftpHostKey,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  };
}

export function listBackupProviders(): BackupProviderPublic[] {
  return getBackupProvidersRaw().map(sanitizeBackupProvider);
}

export interface UpsertBackupProviderInput {
  name: string;
  type: BackupProviderType;
  isDefault?: boolean;
  localDir?: string;
  s3Endpoint?: string;
  s3Region?: string;
  s3Bucket?: string;
  s3Prefix?: string;
  s3AccessKeyId?: string;
  s3SecretAccessKey?: string;
  s3ForcePathStyle?: boolean;
  webdavUrl?: string;
  webdavUsername?: string;
  webdavPassword?: string;
  webdavBasePath?: string;
  sftpHost?: string;
  sftpPort?: number;
  sftpUsername?: string;
  sftpPassword?: string;
  sftpRemoteDir?: string;
  sftpHostKey?: string;
}

const SSH_PUBLIC_KEY_ALGOS = new Set([
  "ssh-ed25519",
  "ssh-rsa",
  "ecdsa-sha2-nistp256",
  "ecdsa-sha2-nistp384",
  "ecdsa-sha2-nistp521",
  "sk-ssh-ed25519@openssh.com",
  "sk-ecdsa-sha2-nistp256@openssh.com",
]);

export function validateAndNormalizeSftpHostKey(raw: string | undefined): string {
  const trimmed = (raw || "").trim();
  if (!trimmed) {
    throw new RouteError(
      400,
      "Informe a chave pública SSH ou fingerprint SHA256 do servidor SFTP (ex.: ssh-ed25519 AAAA... ou SHA256:...) para proteger contra interceptação (MITM)."
    );
  }
  if (/[\r\n\0]/.test(trimmed)) {
    throw new RouteError(400, "Chave/fingerprint SSH do host SFTP inválida (não pode conter quebras de linha).");
  }

  if (/^SHA256:[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) {
    const digestPart = trimmed.slice("SHA256:".length).replace(/=+$/, "");
    if (digestPart.length < 40 || digestPart.length > 48) {
      throw new RouteError(400, "Fingerprint SHA256 SSH inválida.");
    }
    return `SHA256:${digestPart}`;
  }

  const tokens = trimmed.split(/\s+/);
  let algo = "";
  let keyB64 = "";
  if (tokens.length >= 2 && SSH_PUBLIC_KEY_ALGOS.has(tokens[0])) {
    algo = tokens[0];
    keyB64 = tokens[1];
  } else if (tokens.length >= 3 && SSH_PUBLIC_KEY_ALGOS.has(tokens[1])) {
    algo = tokens[1];
    keyB64 = tokens[2];
  }

  if (!algo || !keyB64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(keyB64) || keyB64.length < 24) {
    throw new RouteError(
      400,
      "Formato de Host Key SSH inválido. Informe a chave pública (ex.: ssh-ed25519 AAAAC3...) ou fingerprint (ex.: SHA256:...)."
    );
  }

  return `${algo} ${keyB64}`;
}

function validateAndNormalizeProviderInput(
  input: UpsertBackupProviderInput,
  existing?: BackupProviderConfig
): Omit<BackupProviderConfig, "id" | "createdAt" | "updatedAt"> {
  const name = (input.name || "").trim();
  if (name.length < 2 || name.length > 80) {
    throw new RouteError(400, "O nome do provedor deve ter entre 2 e 80 caracteres.");
  }

  const type = input.type;
  if (!["local", "s3", "webdav", "sftp"].includes(type)) {
    throw new RouteError(400, "Tipo de provedor inválido (use: local, s3, webdav ou sftp).");
  }

  const base: Omit<BackupProviderConfig, "id" | "createdAt" | "updatedAt"> = {
    name,
    type,
    isDefault: Boolean(input.isDefault),
  };

  if (type === "local") {
    const dir = (input.localDir || DEFAULT_LOCAL_BACKUPS_DIR).trim();
    if (!dir.startsWith("/") || dir === "/") {
      throw new RouteError(400, "Informe um diretório absoluto válido para backups locais.");
    }
    base.localDir = path.posix.normalize(dir);
  } else if (type === "s3") {
    const bucket = (input.s3Bucket || "").trim();
    const accessKey = (input.s3AccessKeyId || "").trim();
    const secretKey =
      input.s3SecretAccessKey !== undefined && input.s3SecretAccessKey.trim() !== ""
        ? input.s3SecretAccessKey.trim()
        : existing?.s3SecretAccessKey || "";
    const endpoint = (input.s3Endpoint || "https://s3.amazonaws.com").trim().replace(/\/+$/, "");
    const region = (input.s3Region || "us-east-1").trim();

    if (!bucket) throw new RouteError(400, "Informe o nome do Bucket S3.");
    if (!accessKey) throw new RouteError(400, "Informe o Access Key ID S3.");
    if (!secretKey) throw new RouteError(400, "Informe o Secret Access Key S3.");
    if (!/^https?:\/\/.+/.test(endpoint)) {
      throw new RouteError(400, "Endpoint S3 inválido (deve iniciar com http:// ou https://).");
    }

    base.s3Endpoint = endpoint;
    base.s3Region = region || "us-east-1";
    base.s3Bucket = bucket;
    base.s3Prefix = (input.s3Prefix || "").trim().replace(/^\/+|\/+$/g, "");
    base.s3AccessKeyId = accessKey;
    base.s3SecretAccessKey = secretKey;
    base.s3ForcePathStyle = input.s3ForcePathStyle !== false;
  } else if (type === "webdav") {
    const url = (input.webdavUrl || "").trim().replace(/\/+$/, "");
    const username = (input.webdavUsername || "").trim();
    const password =
      input.webdavPassword !== undefined && input.webdavPassword !== ""
        ? input.webdavPassword
        : existing?.webdavPassword || "";
    if (!/^https?:\/\/.+/.test(url)) {
      throw new RouteError(400, "URL WebDAV inválida (deve iniciar com http:// ou https://).");
    }
    base.webdavUrl = url;
    base.webdavUsername = username;
    base.webdavPassword = password;
    base.webdavBasePath = (input.webdavBasePath || "").trim().replace(/^\/+|\/+$/g, "");
  } else if (type === "sftp") {
    const host = (input.sftpHost || "").trim();
    const port = Number(input.sftpPort) || 22;
    const username = (input.sftpUsername || "").trim();
    const password =
      input.sftpPassword !== undefined && input.sftpPassword !== ""
        ? input.sftpPassword
        : existing?.sftpPassword || "";
    const remoteDir = (input.sftpRemoteDir || "/backups").trim();
    const rawHostKey =
      input.sftpHostKey !== undefined && input.sftpHostKey.trim() !== ""
        ? input.sftpHostKey
        : existing?.sftpHostKey || "";

    if (!host || host.startsWith("-") || /[\s\r\n\0]/.test(host)) {
      throw new RouteError(400, "Informe um host SFTP válido.");
    }
    if (!username || username.startsWith("-") || /[\s\r\n\0]/.test(username)) {
      throw new RouteError(400, "Informe um usuário SFTP válido.");
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new RouteError(400, "Porta SFTP inválida (1–65535).");
    }
    const normalizedHostKey = validateAndNormalizeSftpHostKey(rawHostKey);

    base.sftpHost = host;
    base.sftpPort = port;
    base.sftpUsername = username;
    base.sftpPassword = password;
    base.sftpRemoteDir = remoteDir.replace(/\/+$/, "") || "/";
    base.sftpHostKey = normalizedHostKey;
  }

  return base;
}

export async function createBackupProvider(
  input: UpsertBackupProviderInput
): Promise<BackupProviderPublic[]> {
  const list = getBackupProvidersRaw();
  const normalized = validateAndNormalizeProviderInput(input);
  const now = Date.now();
  const nextItem: BackupProviderConfig = {
    ...normalized,
    id: generateUuidV7Compact(),
    createdAt: now,
    updatedAt: now,
  };

  const nextList = nextItem.isDefault
    ? list.map((p) => ({ ...p, isDefault: false })).concat([nextItem])
    : list.concat([nextItem]);

  await getDb().put(KEY_BACKUP_PROVIDERS, ensureDefaultLocalProvider(nextList));
  return listBackupProviders();
}

export async function updateBackupProvider(
  id: string,
  input: UpsertBackupProviderInput
): Promise<BackupProviderPublic[]> {
  const list = getBackupProvidersRaw();
  const existing = list.find((p) => p.id === id);
  if (!existing) {
    throw new RouteError(404, "Provedor de backup não encontrado.");
  }

  const normalized = validateAndNormalizeProviderInput(input, existing);
  const updatedItem: BackupProviderConfig = {
    ...normalized,
    id: existing.id,
    createdAt: existing.createdAt,
    updatedAt: Date.now(),
  };

  let nextList = list.map((p) => (p.id === id ? updatedItem : p));
  if (updatedItem.isDefault) {
    nextList = nextList.map((p) => ({ ...p, isDefault: p.id === id }));
  }

  await getDb().put(KEY_BACKUP_PROVIDERS, ensureDefaultLocalProvider(nextList));
  return listBackupProviders();
}

export async function setDefaultBackupProvider(id: string): Promise<BackupProviderPublic[]> {
  const list = getBackupProvidersRaw();
  if (!list.some((p) => p.id === id)) {
    throw new RouteError(404, "Provedor de backup não encontrado.");
  }
  const nextList = list.map((p) => ({
    ...p,
    isDefault: p.id === id,
    updatedAt: p.id === id ? Date.now() : p.updatedAt,
  }));
  await getDb().put(KEY_BACKUP_PROVIDERS, nextList);
  return listBackupProviders();
}

export async function deleteBackupProvider(id: string): Promise<BackupProviderPublic[]> {
  const list = getBackupProvidersRaw();
  if (!list.some((p) => p.id === id)) {
    throw new RouteError(404, "Provedor de backup não encontrado.");
  }
  if (list.length <= 1) {
    throw new RouteError(400, "É necessário manter ao menos um provedor de backup configurado.");
  }
  const filtered = list.filter((p) => p.id !== id);
  await getDb().put(KEY_BACKUP_PROVIDERS, ensureDefaultLocalProvider(filtered));
  return listBackupProviders();
}

// =============================
// CONFIGURAÇÕES GLOBAIS DO GIT
// =============================

export const DEFAULT_GIT_ALLOWED_HOST = "github.com";

export function normalizeGitAllowedHost(raw: string | undefined): string {
  const trimmed = (raw || "").trim().toLowerCase();
  if (!trimmed) return "";

  let candidate = trimmed;
  if (/^https?:\/\//i.test(candidate)) {
    try {
      const parsed = new URL(candidate);
      candidate = parsed.host.toLowerCase();
    } catch {
      throw new RouteError(400, "Host permitido do Git inválido (ex.: github.com ou gitlab.com).");
    }
  } else {
    candidate = candidate.replace(/^\/+|\/.*$/g, "");
  }

  if (!candidate || candidate.length > 253) {
    throw new RouteError(400, "Host permitido do Git inválido (ex.: github.com ou gitlab.com).");
  }

  // Aceita hostname[:porta] sem espaços, curingas ou credenciais
  if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?$/.test(candidate)) {
    throw new RouteError(
      400,
      "Host permitido do Git inválido. Informe apenas o domínio/host (ex.: github.com, gitlab.com ou git.empresa.com:8443)."
    );
  }

  const colonIdx = candidate.lastIndexOf(":");
  if (colonIdx !== -1) {
    const port = Number(candidate.slice(colonIdx + 1));
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new RouteError(400, "Porta inválida no host permitido do Git (1–65535).");
    }
  }

  return candidate;
}

export function getGlobalGitSettingsRaw(): GlobalGitSettings {
  const stored = getDb().get(KEY_GIT_SETTINGS) as Partial<GlobalGitSettings> | undefined;
  let allowedHost = DEFAULT_GIT_ALLOWED_HOST;
  if (typeof stored?.allowedHost === "string" && stored.allowedHost.trim()) {
    try {
      allowedHost = normalizeGitAllowedHost(stored.allowedHost) || DEFAULT_GIT_ALLOWED_HOST;
    } catch {
      allowedHost = DEFAULT_GIT_ALLOWED_HOST;
    }
  }
  return {
    userName: typeof stored?.userName === "string" ? stored.userName : "",
    userEmail: typeof stored?.userEmail === "string" ? stored.userEmail : "",
    accessToken: typeof stored?.accessToken === "string" ? stored.accessToken : "",
    allowedHost,
    updatedAt: typeof stored?.updatedAt === "number" ? stored.updatedAt : 0,
  };
}

function maskTokenPreview(token: string): string {
  if (!token) return "";
  if (token.length <= 8) return "••••••••";
  return `${token.slice(0, 4)}••••${token.slice(-4)}`;
}

export function getGlobalGitSettings(): GlobalGitSettingsPublic {
  const raw = getGlobalGitSettingsRaw();
  return {
    userName: raw.userName,
    userEmail: raw.userEmail,
    hasAccessToken: raw.accessToken.length > 0,
    accessTokenPreview: maskTokenPreview(raw.accessToken),
    allowedHost: raw.allowedHost,
    updatedAt: raw.updatedAt,
  };
}

export async function updateGlobalGitSettings(input: {
  userName?: string;
  userEmail?: string;
  accessToken?: string;
  allowedHost?: string;
  clearAccessToken?: boolean;
}): Promise<GlobalGitSettingsPublic> {
  const current = getGlobalGitSettingsRaw();
  const nextUserName =
    input.userName !== undefined ? input.userName.trim().slice(0, 120) : current.userName;
  const nextUserEmail =
    input.userEmail !== undefined ? input.userEmail.trim().slice(0, 160) : current.userEmail;
  const nextAllowedHost =
    input.allowedHost !== undefined
      ? normalizeGitAllowedHost(input.allowedHost) || DEFAULT_GIT_ALLOWED_HOST
      : current.allowedHost || DEFAULT_GIT_ALLOWED_HOST;

  let nextToken = current.accessToken;
  if (input.clearAccessToken) {
    nextToken = "";
  } else if (input.accessToken !== undefined && input.accessToken.trim() !== "") {
    nextToken = input.accessToken.trim().slice(0, 512);
  }

  const updated: GlobalGitSettings = {
    userName: nextUserName,
    userEmail: nextUserEmail,
    accessToken: nextToken,
    allowedHost: nextAllowedHost,
    updatedAt: Date.now(),
  };

  await getDb().put(KEY_GIT_SETTINGS, updated);
  return getGlobalGitSettings();
}

// =============================
// CONTA & SEGURANÇA DO PAINEL
// =============================

export function getPanelAccountInfo(): { username: string } {
  const creds = loadPanelCredentials();
  return { username: creds.PANEL_USER };
}

export async function updatePanelAccountCredentials(input: {
  currentPassword: string;
  newUsername?: string;
  newPassword?: string;
}): Promise<{ username: string; passwordChanged: boolean; usernameChanged: boolean }> {
  const storedHash = await ensurePanelPasswordHashed();
  if (!storedHash) {
    throw new RouteError(400, "Configuração inicial do painel ainda não foi concluída.");
  }
  const current = loadPanelCredentials();

  if (
    !input.currentPassword ||
    !(await verifyCredentials(current.PANEL_USER, input.currentPassword))
  ) {
    throw new RouteError(400, "Senha atual incorreta.");
  }

  const nextUser =
    input.newUsername !== undefined && input.newUsername.trim() !== ""
      ? input.newUsername.trim()
      : current.PANEL_USER;

  const hasNewPassword = input.newPassword !== undefined && input.newPassword !== "";
  if (nextUser.length < 2 || nextUser.length > 64) {
    throw new RouteError(400, "O username deve ter entre 2 e 64 caracteres.");
  }
  if (hasNewPassword && (input.newPassword!.length < 8 || input.newPassword!.length > 128)) {
    throw new RouteError(400, "A nova senha deve ter entre 8 e 128 caracteres.");
  }

  const nextStoredPass = hasNewPassword
    ? await hashPasswordArgon2(input.newPassword!)
    : storedHash;

  savePanelCredentials(nextUser, nextStoredPass);

  const passwordChanged =
    hasNewPassword && input.newPassword !== input.currentPassword;

  return {
    username: nextUser,
    usernameChanged: nextUser !== current.PANEL_USER,
    passwordChanged,
  };
}
