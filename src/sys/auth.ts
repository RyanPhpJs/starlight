import crypto from "node:crypto";
import { promisify } from "node:util";
import type { Request, Response, NextFunction } from "express";
import {
  isPanelSetupRequired,
  loadPanelCredentials,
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
  const trimmed = (raw || "").trim();
  if (!trimmed) return "unknown";
  if (trimmed.startsWith("::ffff:")) {
    return trimmed.slice(7);
  }
  return trimmed;
}

function isLocalOrPrivateProxyIp(ip: string): boolean {
  return (
    ip === "127.0.0.1" ||
    ip === "::1" ||
    ip.startsWith("10.") ||
    ip.startsWith("192.168.") ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(ip)
  );
}

export function getLoginClientIp(req: Request): string {
  const socketIp = normalizeIp(req.socket?.remoteAddress || req.ip || "");

  // Só aceita headers encaminhados quando a conexão TCP direta vem de um proxy local/privado (ex.: Traefik)
  if (isLocalOrPrivateProxyIp(socketIp)) {
    const cfIp = req.headers["cf-connecting-ip"];
    if (typeof cfIp === "string" && cfIp.trim()) {
      return normalizeIp(cfIp);
    }
    const realIp = req.headers["x-real-ip"];
    if (typeof realIp === "string" && realIp.trim()) {
      return normalizeIp(realIp);
    }
    const xff = req.headers["x-forwarded-for"];
    if (typeof xff === "string" && xff.trim()) {
      const first = xff.split(",")[0];
      if (first && first.trim()) {
        return normalizeIp(first);
      }
    }
  }

  return socketIp || "unknown";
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
