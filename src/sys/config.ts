import crypto from "crypto";
import fs from "fs";
import path from "path";

export const ROOT_DIR = path.resolve(__dirname, "..", "..");
export const PANEL_CONF_PATH = path.join(ROOT_DIR, "conf", "panel.json");
export const SERVER_CONF_PATH = path.join(ROOT_DIR, "config", "server.json");
export const BASE_VIEW_PATH = path.join(ROOT_DIR, "views", "base.html");
export const PUBLIC_DIR = path.join(ROOT_DIR, "public");
export const ASSET_MANIFEST_PATH = path.join(PUBLIC_DIR, "assets", "manifest.json");

export interface AssetManifest {
  "app.js": string;
  "panel.css": string;
}

export interface ServerConfig {
  port: number;
  sslKeyPath: string;
  sslCertPath: string;
  sessionSecret?: string;
}

export interface PanelCredentials {
  PANEL_USER: string;
  PANEL_PASS: string;
}

interface RawPanelConfig {
  PANEL_USER?: string;
  PANEL_PASS?: string;
  PANEL_PORT?: number | string;
  PORT?: number | string;
  port?: number | string;
  SSL_KEY?: string;
  SSL_CERT?: string;
  sslKey?: string;
  sslCert?: string;
  ssl?: {
    key?: string;
    cert?: string;
  };
  PANEL_SESSION_SECRET?: string;
  sessionSecret?: string;
  TRAEFIK_TLS_TOKEN?: string;
}

export interface InitialViewState {
  page: "setup" | "login" | "dashboard" | "ide";
  authenticated: boolean;
  user: string | null;
  serviceId?: string | null;
  error?: string | null;
}

function parseValidPort(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 65535) {
    return value;
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value.trim());
    if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
      return parsed;
    }
  }
  return undefined;
}

function readRawPanelConfigFile(): Record<string, unknown> {
  if (!fs.existsSync(PANEL_CONF_PATH)) {
    return {};
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(PANEL_CONF_PATH, "utf-8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function writeRawPanelConfigFile(data: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(PANEL_CONF_PATH), { recursive: true });
  const tmpPath = `${PANEL_CONF_PATH}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmpPath, PANEL_CONF_PATH);
}

/**
 * Garante que conf/panel.json possua um PANEL_SESSION_SECRET criptograficamente forte e persistente.
 */
export function ensurePanelSessionSecret(): string {
  const existing = readRawPanelConfigFile();
  const currentSecret =
    (typeof existing.PANEL_SESSION_SECRET === "string" && existing.PANEL_SESSION_SECRET.trim()) ||
    (typeof existing.sessionSecret === "string" && existing.sessionSecret.trim()) ||
    "";

  if (currentSecret) {
    return currentSecret;
  }

  const generated = crypto.randomBytes(48).toString("hex");
  writeRawPanelConfigFile({
    ...existing,
    PANEL_SESSION_SECRET: generated,
  });
  return generated;
}

/**
 * Garante um token criptográfico persistente (256 bits) usado exclusivamente pelo
 * HTTP Provider interno do Traefik (`--providers.http`) para buscar certificados TLS
 * autoassinados do painel em memória, sem usar arquivos dinâmicos em disco.
 */
export function ensureTraefikTlsProviderToken(): string {
  const fromEnv = process.env.TRAEFIK_TLS_TOKEN?.trim();
  if (fromEnv) return fromEnv;

  const existing = readRawPanelConfigFile();
  const currentToken =
    typeof existing.TRAEFIK_TLS_TOKEN === "string" ? existing.TRAEFIK_TLS_TOKEN.trim() : "";
  if (currentToken) {
    return currentToken;
  }

  const generated = crypto.randomBytes(32).toString("hex");
  writeRawPanelConfigFile({
    ...existing,
    TRAEFIK_TLS_TOKEN: generated,
  });
  return generated;
}

export function loadServerConfig(): ServerConfig {
  let panelConfig: RawPanelConfig = {};
  let legacyConfig: Partial<{ port: number; sessionSecret: string }> = {};

  if (fs.existsSync(PANEL_CONF_PATH)) {
    const raw = fs.readFileSync(PANEL_CONF_PATH, "utf-8");
    panelConfig = JSON.parse(raw) as RawPanelConfig;
  }

  if (fs.existsSync(SERVER_CONF_PATH)) {
    const raw = fs.readFileSync(SERVER_CONF_PATH, "utf-8");
    legacyConfig = JSON.parse(raw) as Partial<{ port: number; sessionSecret: string }>;
  }

  const port =
    parseValidPort(process.env.PANEL_PORT) ??
    parseValidPort(process.env.PORT) ??
    parseValidPort(panelConfig.PANEL_PORT) ??
    parseValidPort(panelConfig.port) ??
    parseValidPort(panelConfig.PORT) ??
    parseValidPort(legacyConfig.port) ??
    2053;

  const rawKeyPath =
    panelConfig.SSL_KEY || panelConfig.sslKey || panelConfig.ssl?.key || "conf/ssl/key.pem";
  const rawCertPath =
    panelConfig.SSL_CERT || panelConfig.sslCert || panelConfig.ssl?.cert || "conf/ssl/cert.pem";

  const sessionSecret =
    process.env.PANEL_SESSION_SECRET ||
    panelConfig.PANEL_SESSION_SECRET ||
    panelConfig.sessionSecret ||
    legacyConfig.sessionSecret ||
    ensurePanelSessionSecret();

  return {
    port,
    sslKeyPath: path.resolve(ROOT_DIR, rawKeyPath),
    sslCertPath: path.resolve(ROOT_DIR, rawCertPath),
    sessionSecret,
  };
}

export function isPanelSetupRequired(): boolean {
  if (!fs.existsSync(PANEL_CONF_PATH)) {
    return true;
  }
  try {
    const raw = fs.readFileSync(PANEL_CONF_PATH, "utf-8");
    const parsed = JSON.parse(raw) as Partial<PanelCredentials>;
    const hasUser = typeof parsed.PANEL_USER === "string" && parsed.PANEL_USER.trim().length > 0;
    const hasPass = typeof parsed.PANEL_PASS === "string" && parsed.PANEL_PASS.trim().length > 0;
    return !(hasUser && hasPass);
  } catch {
    return true;
  }
}

export function loadPanelCredentials(): PanelCredentials {
  if (!fs.existsSync(PANEL_CONF_PATH)) {
    throw new Error(`Arquivo de credenciais não encontrado em ${PANEL_CONF_PATH}`);
  }

  const raw = fs.readFileSync(PANEL_CONF_PATH, "utf-8");
  const parsed = JSON.parse(raw) as Partial<PanelCredentials>;

  if (
    typeof parsed.PANEL_USER !== "string" ||
    parsed.PANEL_USER.length === 0 ||
    typeof parsed.PANEL_PASS !== "string" ||
    parsed.PANEL_PASS.length === 0
  ) {
    throw new Error(
      "conf/panel.json deve definir PANEL_USER e PANEL_PASS como strings não vazias."
    );
  }

  return {
    PANEL_USER: parsed.PANEL_USER,
    PANEL_PASS: parsed.PANEL_PASS,
  };
}

export function savePanelCredentials(nextUser: string, nextPass: string): PanelCredentials {
  const user = nextUser.trim();
  const pass = nextPass;
  if (!user || user.length < 2 || user.length > 64) {
    throw new Error("O username do painel deve ter entre 2 e 64 caracteres.");
  }
  if (!pass || pass.length < 8 || pass.length > 512) {
    throw new Error("A senha/hash do painel deve ter entre 8 e 512 caracteres.");
  }

  const existing = readRawPanelConfigFile();
  const existingSecret =
    (typeof existing.PANEL_SESSION_SECRET === "string" && existing.PANEL_SESSION_SECRET.trim()) ||
    (typeof existing.sessionSecret === "string" && existing.sessionSecret.trim()) ||
    "";

  const updated: Record<string, unknown> = {
    ...existing,
    PANEL_USER: user,
    PANEL_PASS: pass,
    ...(existingSecret
      ? {}
      : { PANEL_SESSION_SECRET: crypto.randomBytes(48).toString("hex") }),
  };

  writeRawPanelConfigFile(updated);

  return {
    PANEL_USER: user,
    PANEL_PASS: pass,
  };
}

function escapeJsonForHtml(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function loadAssetManifest(): AssetManifest {
  if (!fs.existsSync(ASSET_MANIFEST_PATH)) {
    throw new Error(
      `Manifesto de assets não encontrado em ${ASSET_MANIFEST_PATH}. Execute "npm run build:client".`
    );
  }

  const raw = fs.readFileSync(ASSET_MANIFEST_PATH, "utf-8");
  const parsed = JSON.parse(raw) as Partial<AssetManifest>;

  if (typeof parsed["app.js"] !== "string" || typeof parsed["panel.css"] !== "string") {
    throw new Error("public/assets/manifest.json inválido. Execute \"npm run build:client\".");
  }

  return {
    "app.js": parsed["app.js"],
    "panel.css": parsed["panel.css"],
  };
}

export function renderBaseView(title: string, state: InitialViewState): string {
  const template = fs.readFileSync(BASE_VIEW_PATH, "utf-8");
  const assets = loadAssetManifest();

  return template
    .replace("{{TITLE}}", title)
    .replace("{{PANEL_CSS}}", assets["panel.css"])
    .replace("{{APP_JS}}", assets["app.js"])
    .replace("{{INITIAL_STATE}}", escapeJsonForHtml(state));
}
