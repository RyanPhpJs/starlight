import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import { promisify } from "node:util";
import type { Request, Response, NextFunction } from "express";
import {
  isPanelSetupRequired,
  loadPanelCredentials,
  PANEL_CONF_PATH,
  savePanelCredentials,
} from "./config";

declare module "express-session" {
  interface SessionData {
    authenticated?: boolean;
    user?: string;
  }
}

const argon2Async = promisify(crypto.argon2);

// Parâmetros Argon2id calibrados para >= 100ms neste host (~150–180ms)
// seguindo recomendações OWASP (64 MiB, 3 iterações, paralelismo 1).
export const ARGON2_PARAMS = {
  algorithm: "argon2id" as const,
  version: 19,
  memory: 65536, // 64 MiB em KiB
  passes: 3,
  parallelism: 1,
  tagLength: 32,
  saltLength: 16,
};

// Rate limit de login: máximo de 3 tentativas por IP a cada 5 minutos
export const LOGIN_RATE_LIMIT_MAX_ATTEMPTS = 3;
export const LOGIN_RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;

// FakeTimer: normaliza a resposta de login para evitar enumeração de usuário por tempo/burst
const LOGIN_FAKE_TIMER_FLOOR_MS = 300;
const LOGIN_FAKE_TIMER_JITTER_MIN_MS = 40;
const LOGIN_FAKE_TIMER_JITTER_MAX_MS = 140;
const LOGIN_FAKE_TIMER_OVERFLOW_MIN_MS = 25;
const LOGIN_FAKE_TIMER_OVERFLOW_MAX_MS = 85;

const ARGON2_PHC_REGEX =
  /^\$(argon2id|argon2i|argon2d)\$v=(\d+)\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/=]+)\$([A-Za-z0-9+/=]+)$/;

// Hash dummy válido com os mesmos parâmetros Argon2id (executado quando usuário/hash é inválido
// para garantir tempo constante independente da existência do username).
let cachedDummyHash: string | null = null;
let migrationInFlight: Promise<string> | null = null;

function toBase64NoPad(buf: Buffer): string {
  return buf.toString("base64").replace(/=+$/g, "");
}

function fromBase64Flex(str: string): Buffer {
  const pad = str.length % 4 === 0 ? "" : "=".repeat(4 - (str.length % 4));
  return Buffer.from(str + pad, "base64");
}

function safeEqualString(a: string, b: string): boolean {
  const hashA = crypto.createHash("sha256").update(a, "utf8").digest();
  const hashB = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export function isArgon2Hash(value: string): boolean {
  return typeof value === "string" && ARGON2_PHC_REGEX.test(value);
}

export async function hashPasswordArgon2(password: string): Promise<string> {
  const nonce = crypto.randomBytes(ARGON2_PARAMS.saltLength);
  const derived = await argon2Async(ARGON2_PARAMS.algorithm, {
    message: password,
    nonce,
    parallelism: ARGON2_PARAMS.parallelism,
    tagLength: ARGON2_PARAMS.tagLength,
    memory: ARGON2_PARAMS.memory,
    passes: ARGON2_PARAMS.passes,
  });

  return `$${ARGON2_PARAMS.algorithm}$v=${ARGON2_PARAMS.version}$m=${ARGON2_PARAMS.memory},t=${ARGON2_PARAMS.passes},p=${ARGON2_PARAMS.parallelism}$${toBase64NoPad(
    nonce
  )}$${toBase64NoPad(derived)}`;
}

async function getDummyArgon2Hash(): Promise<string> {
  if (cachedDummyHash) return cachedDummyHash;
  cachedDummyHash = await hashPasswordArgon2(crypto.randomBytes(24).toString("hex"));
  return cachedDummyHash;
}

export async function verifyPasswordArgon2(
  password: string,
  storedHash: string
): Promise<boolean> {
  const match = ARGON2_PHC_REGEX.exec(storedHash);
  if (!match) {
    return false;
  }

  const algorithm = match[1] as "argon2id" | "argon2i" | "argon2d";
  const memory = Number(match[3]);
  const passes = Number(match[4]);
  const parallelism = Number(match[5]);
  const nonce = fromBase64Flex(match[6]);
  const expectedTag = fromBase64Flex(match[7]);

  if (
    !Number.isInteger(memory) ||
    memory < 8 ||
    !Number.isInteger(passes) ||
    passes < 1 ||
    !Number.isInteger(parallelism) ||
    parallelism < 1 ||
    nonce.length < 8 ||
    expectedTag.length < 16
  ) {
    return false;
  }

  const derived = await argon2Async(algorithm, {
    message: password,
    nonce,
    parallelism,
    tagLength: expectedTag.length,
    memory,
    passes,
  });

  if (derived.length !== expectedTag.length) {
    return false;
  }
  return crypto.timingSafeEqual(derived, expectedTag);
}

/**
 * Garante que a senha salva em conf/panel.json esteja criptografada com Argon2id.
 * Caso ainda esteja em texto puro (formato legado), migra automaticamente e persiste o hash.
 */
export async function ensurePanelPasswordHashed(): Promise<string | null> {
  if (isPanelSetupRequired()) {
    return null;
  }
  const creds = loadPanelCredentials();
  if (isArgon2Hash(creds.PANEL_PASS)) {
    return creds.PANEL_PASS;
  }

  if (migrationInFlight) {
    return await migrationInFlight;
  }

  migrationInFlight = (async () => {
    if (isPanelSetupRequired()) {
      return "";
    }
    const latest = loadPanelCredentials();
    if (isArgon2Hash(latest.PANEL_PASS)) {
      return latest.PANEL_PASS;
    }
    const hashed = await hashPasswordArgon2(latest.PANEL_PASS);
    savePanelCredentials(latest.PANEL_USER, hashed);
    console.log("[auth] Senha do painel migrada automaticamente para hash Argon2id em conf/panel.json.");
    return hashed;
  })();

  try {
    const result = await migrationInFlight;
    return result || null;
  } finally {
    migrationInFlight = null;
  }
}

/**
 * Verifica credenciais em tempo constante:
 * - Sempre executa a derivação Argon2id completa (mesmo se o username não existir),
 *   evitando vazamento de username por diferença de latência.
 */
export async function verifyCredentials(username: string, password: string): Promise<boolean> {
  if (isPanelSetupRequired()) {
    return false;
  }
  const storedHash = await ensurePanelPasswordHashed();
  if (!storedHash) {
    return false;
  }
  const creds = loadPanelCredentials();

  const userMatches = safeEqualString(username, creds.PANEL_USER);
  const targetHash = userMatches ? storedHash : await getDummyArgon2Hash();
  const passMatches = await verifyPasswordArgon2(password, targetHash);

  return userMatches && passMatches;
}

/**
 * FakeTimer anti-timing/anti-burst:
 * Segura a resposta por uma janela mínima normalizada + jitter aleatório criptográfico
 * para impedir que rajadas de requisições identifiquem usernames válidos pelo tempo de resposta.
 */
export async function applyLoginFakeTimer(startedAtMs: number): Promise<number> {
  const elapsedMs = performance.now() - startedAtMs;
  const jitterMs = crypto.randomInt(
    LOGIN_FAKE_TIMER_JITTER_MIN_MS,
    LOGIN_FAKE_TIMER_JITTER_MAX_MS + 1
  );
  const targetTotalMs = LOGIN_FAKE_TIMER_FLOOR_MS + jitterMs;

  let waitMs = Math.ceil(targetTotalMs - elapsedMs);
  if (waitMs <= 0) {
    // Mesmo sob carga pesada, adiciona um pequeno atraso aleatório para mascarar o tempo exato
    waitMs = crypto.randomInt(
      LOGIN_FAKE_TIMER_OVERFLOW_MIN_MS,
      LOGIN_FAKE_TIMER_OVERFLOW_MAX_MS + 1
    );
  }

  await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
  return waitMs;
}

// =============================
// RATE LIMITER DE LOGIN (3 tentativas / 5 min por IP)
// =============================

const loginAttemptsByIp = new Map<string, number[]>();

function normalizeIp(raw: string): string {
  let trimmed = (raw || "").trim();
  if (!trimmed) return "unknown";
  // Remove colchetes IPv6 (ex.: [::1] ou [2001:db8::1]:443)
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx > 1) {
      trimmed = trimmed.slice(1, closeIdx);
    }
  }
  // Remove zone ID IPv6 (ex.: fe80::1%eth0)
  const zoneIdx = trimmed.indexOf("%");
  if (zoneIdx !== -1) {
    trimmed = trimmed.slice(0, zoneIdx);
  }
  if (trimmed.toLowerCase().startsWith("::ffff:")) {
    const mapped = trimmed.slice(7);
    if (net.isIP(mapped) === 4) {
      return mapped;
    }
  }
  return trimmed.toLowerCase();
}

// Faixas oficiais de IP da Cloudflare (https://www.cloudflare.com/ips-v4 e /ips-v6)
const CLOUDFLARE_IPV4_CIDRS: readonly string[] = [
  "173.245.48.0/20",
  "103.21.244.0/22",
  "103.22.200.0/22",
  "103.31.4.0/22",
  "141.101.64.0/18",
  "108.162.192.0/18",
  "190.93.240.0/20",
  "188.114.96.0/20",
  "197.234.240.0/22",
  "198.41.128.0/17",
  "162.158.0.0/15",
  "104.16.0.0/13",
  "104.24.0.0/14",
  "172.64.0.0/13",
  "131.0.72.0/22",
];

const CLOUDFLARE_IPV6_CIDRS: readonly string[] = [
  "2400:cb00::/32",
  "2606:4700::/32",
  "2803:f800::/32",
  "2405:b500::/32",
  "2405:8100::/32",
  "2a06:98c0::/29",
  "2c0f:f248::/32",
];

function ipv4ToBigInt(ip: string): bigint | null {
  if (net.isIP(ip) !== 4) return null;
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0n;
  for (const part of parts) {
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    value = (value << 8n) | BigInt(n);
  }
  return value;
}

function ipv6ToBigInt(ip: string): bigint | null {
  if (net.isIP(ip) !== 6) return null;
  let normalized = ip.toLowerCase();
  const lastColon = normalized.lastIndexOf(":");
  if (lastColon !== -1 && normalized.slice(lastColon + 1).includes(".")) {
    const v4 = ipv4ToBigInt(normalized.slice(lastColon + 1));
    if (v4 === null) return null;
    const hi = Number((v4 >> 16n) & 0xffffn).toString(16);
    const lo = Number(v4 & 0xffffn).toString(16);
    normalized = `${normalized.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = normalized.split("::");
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 0) return null;

  const groups = [...left, ...Array<string>(Math.max(0, missing)).fill("0"), ...right];
  if (groups.length !== 8) return null;

  let value = 0n;
  for (const g of groups) {
    const parsed = parseInt(g, 16);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 0xffff) return null;
    value = (value << 16n) | BigInt(parsed);
  }
  return value;
}

export function isIpInCidr(rawIp: string, rawCidr: string): boolean {
  const ip = normalizeIp(rawIp);
  const cidr = (rawCidr || "").trim();
  if (!ip || ip === "unknown" || !cidr) return false;

  const slashIdx = cidr.indexOf("/");
  const baseIp = normalizeIp(slashIdx === -1 ? cidr : cidr.slice(0, slashIdx));
  const ipVer = net.isIP(ip);
  const baseVer = net.isIP(baseIp);
  if (ipVer === 0 || ipVer !== baseVer) return false;

  const maxBits = ipVer === 4 ? 32 : 128;
  const prefixLen =
    slashIdx === -1 ? maxBits : Number.parseInt(cidr.slice(slashIdx + 1).trim(), 10);
  if (!Number.isInteger(prefixLen) || prefixLen < 0 || prefixLen > maxBits) return false;

  const ipVal = ipVer === 4 ? ipv4ToBigInt(ip) : ipv6ToBigInt(ip);
  const baseVal = ipVer === 4 ? ipv4ToBigInt(baseIp) : ipv6ToBigInt(baseIp);
  if (ipVal === null || baseVal === null) return false;

  if (prefixLen === 0) return true;
  const shift = BigInt(maxBits - prefixLen);
  return (ipVal >> shift) === (baseVal >> shift);
}

export function isCloudflareIp(rawIp: string): boolean {
  const ip = normalizeIp(rawIp);
  const ver = net.isIP(ip);
  if (ver === 4) {
    return CLOUDFLARE_IPV4_CIDRS.some((cidr) => isIpInCidr(ip, cidr));
  }
  if (ver === 6) {
    return CLOUDFLARE_IPV6_CIDRS.some((cidr) => isIpInCidr(ip, cidr));
  }
  return false;
}

function parseTrustedProxiesList(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw
      .map((item) => (typeof item === "string" ? item.trim() : ""))
      .filter(Boolean);
  }
  if (typeof raw === "string") {
    return raw
      .split(/[\s,;]+/)
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

let cachedConfTrustedProxies: { mtimeMs: number; list: string[] } | null = null;

function readTrustedProxiesFromPanelConf(): string[] {
  try {
    const stat = fs.statSync(PANEL_CONF_PATH);
    if (cachedConfTrustedProxies && cachedConfTrustedProxies.mtimeMs === stat.mtimeMs) {
      return cachedConfTrustedProxies.list;
    }
    const parsed = JSON.parse(fs.readFileSync(PANEL_CONF_PATH, "utf-8")) as Record<string, unknown>;
    const list = parseTrustedProxiesList(parsed.TRUSTED_PROXIES ?? parsed.trustedProxies);
    cachedConfTrustedProxies = { mtimeMs: stat.mtimeMs, list };
    return list;
  } catch {
    return [];
  }
}

export function getConfiguredTrustedProxies(): string[] {
  const fromEnv = parseTrustedProxiesList(
    process.env.TRUSTED_PROXIES || process.env.PANEL_TRUSTED_PROXIES || ""
  );
  const fromConf = readTrustedProxiesFromPanelConf();
  return [...fromEnv, ...fromConf];
}

export function isTrustedProxyIp(rawIp: string, trustedProxies?: string[]): boolean {
  const ip = normalizeIp(rawIp);
  if (net.isIP(ip) === 0) return false;
  const list = trustedProxies ?? getConfiguredTrustedProxies();
  if (list.length === 0) return false;
  return list.some((entry) => isIpInCidr(ip, entry));
}

function parseValidHeaderIp(headerVal: string | string[] | undefined): string | null {
  const raw = Array.isArray(headerVal) ? headerVal[0] : headerVal;
  if (typeof raw !== "string" || !raw.trim()) return null;
  const normalized = normalizeIp(raw);
  return net.isIP(normalized) !== 0 ? normalized : null;
}

/**
 * Determina o IP real do cliente para rate limit de login sem confiar cegamente em
 * IPs privados/Docker (evitando bypass via CF-Connecting-IP/X-Forwarded-For forjados).
 *
 * Regras:
 * 1. Se a conexão TCP direta vier de um IP oficial da Cloudflare, aceita CF-Connecting-IP.
 * 2. Se a conexão TCP direta vier de um proxy explicitamente configurado em TRUSTED_PROXIES:
 *    - Percorre X-Forwarded-For da direita para a esquerda descartando apenas proxies confiáveis.
 *    - Se o peer imediatamente anterior ao proxy confiável for um IP oficial da Cloudflare,
 *      aceita CF-Connecting-IP; caso contrário usa o peer real (nunca confia em CF-Connecting-IP
 *      enviado por um visitante que não passou pela Cloudflare).
 * 3. Em todos os demais casos (incluindo IPs internos de bridge Docker/Rootless sem proxy
 *    explicitamente confiável), ignora headers encaminhados e usa socketIp diretamente.
 */
export function getLoginClientIp(req: Request, trustedProxiesOverride?: string[]): string {
  const socketIp = normalizeIp(req.socket?.remoteAddress || req.ip || "");
  if (!socketIp || socketIp === "unknown") {
    return "unknown";
  }

  // Caso 1: Conexão TCP direta de um edge server verificado da Cloudflare
  if (isCloudflareIp(socketIp)) {
    const cfIp = parseValidHeaderIp(req.headers["cf-connecting-ip"]);
    if (cfIp) {
      return cfIp;
    }
    return socketIp;
  }

  // Caso 2: Conexão TCP direta de um proxy explicitamente listado em TRUSTED_PROXIES
  const trustedList = trustedProxiesOverride ?? getConfiguredTrustedProxies();
  if (isTrustedProxyIp(socketIp, trustedList)) {
    const rawXff = Array.isArray(req.headers["x-forwarded-for"])
      ? req.headers["x-forwarded-for"].join(",")
      : req.headers["x-forwarded-for"];

    if (typeof rawXff === "string" && rawXff.trim()) {
      const chain = rawXff
        .split(",")
        .map((part) => normalizeIp(part))
        .filter((ip) => net.isIP(ip) !== 0);

      for (let i = chain.length - 1; i >= 0; i--) {
        const hop = chain[i];
        if (isTrustedProxyIp(hop, trustedList)) {
          continue;
        }
        if (isCloudflareIp(hop)) {
          const cfIp = parseValidHeaderIp(req.headers["cf-connecting-ip"]);
          if (cfIp) {
            return cfIp;
          }
        }
        return hop;
      }
    }

    const realIp = parseValidHeaderIp(req.headers["x-real-ip"]);
    if (realIp) {
      if (isCloudflareIp(realIp)) {
        const cfIp = parseValidHeaderIp(req.headers["cf-connecting-ip"]);
        if (cfIp) {
          return cfIp;
        }
      }
      return realIp;
    }
  }

  // Caso 3: Conexão direta ou gateway Docker/Rootless sem proxy confiável explícito
  return socketIp;
}

function pruneExpiredAttempts(now: number): void {
  const cutoff = now - LOGIN_RATE_LIMIT_WINDOW_MS;
  for (const [ip, timestamps] of loginAttemptsByIp.entries()) {
    const valid = timestamps.filter((ts) => ts > cutoff);
    if (valid.length === 0) {
      loginAttemptsByIp.delete(ip);
    } else if (valid.length !== timestamps.length) {
      loginAttemptsByIp.set(ip, valid);
    }
  }
}

export interface LoginRateLimitResult {
  allowed: boolean;
  ip: string;
  remainingAttempts: number;
  retryAfterSeconds: number;
}

/**
 * Consome 1 tentativa da cota do IP de forma síncrona (antes de qualquer await),
 * impedindo bypass por rajadas concorrentes (burst requests).
 */
export function consumeLoginRateLimit(
  req: Request,
  nowMs: number = Date.now()
): LoginRateLimitResult {
  const ip = getLoginClientIp(req);
  const cutoff = nowMs - LOGIN_RATE_LIMIT_WINDOW_MS;

  if (loginAttemptsByIp.size > 500) {
    pruneExpiredAttempts(nowMs);
  }

  const existing = (loginAttemptsByIp.get(ip) || []).filter((ts) => ts > cutoff);

  if (existing.length >= LOGIN_RATE_LIMIT_MAX_ATTEMPTS) {
    const oldest = existing[0];
    const retryAfterMs = Math.max(1000, oldest + LOGIN_RATE_LIMIT_WINDOW_MS - nowMs);
    loginAttemptsByIp.set(ip, existing);
    return {
      allowed: false,
      ip,
      remainingAttempts: 0,
      retryAfterSeconds: Math.ceil(retryAfterMs / 1000),
    };
  }

  existing.push(nowMs);
  loginAttemptsByIp.set(ip, existing);
  return {
    allowed: true,
    ip,
    remainingAttempts: Math.max(0, LOGIN_RATE_LIMIT_MAX_ATTEMPTS - existing.length),
    retryAfterSeconds: 0,
  };
}

export function resetLoginRateLimit(ipOrReq: string | Request): void {
  const ip = typeof ipOrReq === "string" ? normalizeIp(ipOrReq) : getLoginClientIp(ipOrReq);
  loginAttemptsByIp.delete(ip);
}

export function clearAllLoginRateLimits(): void {
  loginAttemptsByIp.clear();
}

export function formatRetryAfterPtBr(seconds: number): string {
  const sec = Math.max(1, Math.ceil(seconds));
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  if (mins > 0 && rem > 0) return `${mins}min ${rem}s`;
  if (mins > 0) return `${mins}min`;
  return `${rem}s`;
}

export function isAuthenticated(req: Request): boolean {
  return Boolean(req.session && req.session.authenticated === true && req.session.user);
}

export function requireAuthPage(req: Request, res: Response, next: NextFunction): void {
  if (isPanelSetupRequired()) {
    res.redirect("/setup");
    return;
  }
  if (isAuthenticated(req)) {
    next();
    return;
  }
  res.redirect("/login");
}

export function requireAuthApi(req: Request, res: Response, next: NextFunction): void {
  if (isPanelSetupRequired()) {
    res.status(401).json({
      ok: false,
      authenticated: false,
      setupRequired: true,
      error: "Configuração inicial pendente. Acesse /setup para criar o administrador.",
    });
    return;
  }
  if (isAuthenticated(req)) {
    next();
    return;
  }
  res.status(401).json({
    ok: false,
    authenticated: false,
    error: "Sessão expirada ou usuário não autenticado.",
  });
}
