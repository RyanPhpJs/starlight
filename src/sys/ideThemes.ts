import { RouteError } from "@app/router";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import { ROOT_DIR } from "./config";

const THEMES_STORE_PATH =
  process.env.IDE_THEMES_STORE_PATH?.trim() || path.join(ROOT_DIR, "db", "ide-themes.json");
const MAX_VSIX_BYTES = 15 * 1024 * 1024; // 15MB
const SAFE_EXT_SEGMENT = /^[a-zA-Z0-9._-]{1,100}$/;

export type MonacoBaseTheme = "vs" | "vs-dark" | "hc-black" | "hc-light";

export interface MonacoTokenRule {
  token: string;
  foreground?: string;
  background?: string;
  fontStyle?: string;
}

export interface TextMateThemeRule {
  name?: string;
  scope?: string | string[];
  settings: {
    foreground?: string;
    background?: string;
    fontStyle?: string;
  };
}

export interface IdeUiPalette {
  bg: string;
  fg: string;
  muted: string;
  topbarBg: string;
  topbarFg: string;
  activityBg: string;
  activityFg: string;
  activityActiveFg: string;
  sidebarBg: string;
  sidebarFg: string;
  sidebarHeaderBg: string;
  border: string;
  contrastBorder: string;
  contrastActiveBorder: string;
  tabActiveBg: string;
  tabActiveFg: string;
  tabInactiveBg: string;
  tabInactiveFg: string;
  tabActiveBorderTop: string;
  selectionBg: string;
  selectionFg: string;
  hoverBg: string;
  statusbarBg: string;
  statusbarFg: string;
  inputBg: string;
  inputFg: string;
  inputBorder: string;
  menuBg: string;
  menuFg: string;
  menuBorder: string;
  accentBg: string;
  accentFg: string;
}

export interface InstalledThemeVariant {
  id: string; // ID seguro para monaco.editor.defineTheme (apenas [a-z0-9-])
  label: string;
  uiTheme: MonacoBaseTheme;
  isHighContrast: boolean;
  isLight: boolean;
  monacoTheme: {
    base: MonacoBaseTheme;
    inherit: boolean;
    rules: MonacoTokenRule[];
    colors: Record<string, string>;
  };
  textmateSettings: TextMateThemeRule[];
  uiPalette: IdeUiPalette;
}

export interface InstalledThemeExtension {
  id: string; // namespace.name
  namespace: string;
  name: string;
  displayName: string;
  version: string;
  description: string;
  iconUrl: string;
  installedAt: number;
  themes: InstalledThemeVariant[];
}

export interface OpenVsxSearchItem {
  id: string;
  namespace: string;
  name: string;
  displayName: string;
  version: string;
  description: string;
  downloadCount: number;
  iconUrl: string;
  installed: boolean;
}

// ===========================================================
// Persistência simples em db/ide-themes.json (cache em memória)
// ===========================================================

let installedCache: InstalledThemeExtension[] | null = null;

function readStoreSync(): InstalledThemeExtension[] {
  if (installedCache) return installedCache;
  try {
    if (!fs.existsSync(THEMES_STORE_PATH)) {
      installedCache = [];
      return installedCache;
    }
    const raw = fs.readFileSync(THEMES_STORE_PATH, "utf8");
    const parsed = JSON.parse(raw);
    const list: InstalledThemeExtension[] = Array.isArray(parsed) ? parsed : [];
    // Retrocompatibilidade: preenche textmateSettings em temas salvos antes desta atualização
    for (const ext of list) {
      if (!ext || !Array.isArray(ext.themes)) continue;
      for (const variant of ext.themes) {
        if (!Array.isArray(variant.textmateSettings) || variant.textmateSettings.length === 0) {
          const rules = variant.monacoTheme?.rules || [];
          variant.textmateSettings = [
            {
              settings: {
                foreground: variant.uiPalette?.fg || "#d4d4d4",
                background: variant.uiPalette?.bg || "#1e1e1e",
              },
            },
            ...rules.map((r) => ({
              scope: r.token || undefined,
              settings: {
                foreground: r.foreground ? (r.foreground.startsWith("#") ? r.foreground : "#" + r.foreground) : undefined,
                background: r.background ? (r.background.startsWith("#") ? r.background : "#" + r.background) : undefined,
                fontStyle: r.fontStyle,
              },
            })),
          ];
        }
      }
    }
    installedCache = list;
    return installedCache;
  } catch {
    installedCache = [];
    return installedCache;
  }
}

async function writeStore(list: InstalledThemeExtension[]): Promise<void> {
  installedCache = list;
  await fsp.mkdir(path.dirname(THEMES_STORE_PATH), { recursive: true });
  await fsp.writeFile(THEMES_STORE_PATH, JSON.stringify(list, null, 2), "utf8");
}

export function listInstalledIdeThemes(): InstalledThemeExtension[] {
  return readStoreSync();
}

export async function uninstallOpenVsxTheme(rawExtensionId: string): Promise<{
  ok: true;
  removedId: string;
  installed: InstalledThemeExtension[];
}> {
  const id = (rawExtensionId || "").trim().toLowerCase();
  const current = readStoreSync();
  const next = current.filter((ext) => ext.id.toLowerCase() !== id);
  await writeStore(next);
  return { ok: true, removedId: rawExtensionId, installed: next };
}

// ===========================================================
// Leitor ZIP puro para arquivos .vsix (sem dependências extras)
// ===========================================================

function extractZipEntries(zipBuf: Buffer): Map<string, Buffer> {
  // Localiza End of Central Directory (assinatura 0x06054b50)
  let eocdOffset = -1;
  const minOffset = Math.max(0, zipBuf.length - 65557);
  for (let i = zipBuf.length - 22; i >= minOffset; i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new RouteError(400, "Arquivo VSIX inválido (cabeçalho ZIP ausente).");
  }

  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  const entries = new Map<string, Buffer>();

  let offset = cdOffset;
  for (let idx = 0; idx < totalEntries; idx++) {
    if (offset + 46 > zipBuf.length) break;
    if (zipBuf.readUInt32LE(offset) !== 0x02014b50) break;

    const method = zipBuf.readUInt16LE(offset + 10);
    const compSize = zipBuf.readUInt32LE(offset + 20);
    const nameLen = zipBuf.readUInt16LE(offset + 28);
    const extraLen = zipBuf.readUInt16LE(offset + 30);
    const commentLen = zipBuf.readUInt16LE(offset + 32);
    const localHeaderOffset = zipBuf.readUInt32LE(offset + 42);

    const entryName = zipBuf
      .subarray(offset + 46, offset + 46 + nameLen)
      .toString("utf8")
      .replace(/\\/g, "/");

    offset += 46 + nameLen + extraLen + commentLen;

    // Extrai apenas package.json e arquivos .json de tema (ignora binários/JS/assets pesados)
    const lowerName = entryName.toLowerCase();
    if (!lowerName.endsWith(".json") && !lowerName.endsWith(".jsonc")) {
      continue;
    }

    if (localHeaderOffset + 30 > zipBuf.length) continue;
    if (zipBuf.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;

    const localNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > zipBuf.length) continue;

    const compressed = zipBuf.subarray(dataStart, dataEnd);
    try {
      if (method === 0) {
        entries.set(entryName, Buffer.from(compressed));
      } else if (method === 8) {
        entries.set(entryName, zlib.inflateRawSync(compressed));
      }
    } catch {
      // ignora entrada corrompida
    }
  }

  return entries;
}

// ===========================================================
// Parser JSONC seguro (suporta comentários e vírgulas finais)
// ===========================================================

function parseJsonc(raw: string): any {
  const input = raw.replace(/^\uFEFF/, "");
  let stripped = "";
  let inString = false;
  let escape = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    const next = input[i + 1];

    if (inString) {
      stripped += ch;
      if (escape) {
        escape = false;
      } else if (ch === "\\") {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      stripped += ch;
      continue;
    }

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < input.length && input[i] !== "\n") i++;
      if (i < input.length) stripped += "\n";
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) i++;
      i += 1;
      continue;
    }

    stripped += ch;
  }

  // Remove vírgulas finais antes de } ou ] fora de strings
  let cleaned = "";
  inString = false;
  escape = false;
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i];
    if (inString) {
      cleaned += ch;
      if (escape) {
        escape = false;
      } else if (ch === "\\") {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < stripped.length && /\s/.test(stripped[j])) j++;
      if (stripped[j] === "}" || stripped[j] === "]") {
        continue;
      }
    }
    cleaned += ch;
  }

  return JSON.parse(cleaned);
}

// ===========================================================
// Conversão de Tema VS Code -> Monaco + Paleta completa da IDE
// ===========================================================

function normalizeHexColor(val: unknown): string | undefined {
  if (typeof val !== "string") return undefined;
  const trimmed = val.trim();
  if (/^#[0-9a-fA-F]{3,8}$/.test(trimmed)) {
    return trimmed;
  }
  return undefined;
}

function stripHash(hex: string | undefined): string | undefined {
  if (!hex) return undefined;
  return hex.startsWith("#") ? hex.slice(1) : hex;
}

function sanitizeMonacoThemeId(raw: string): string {
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return "ovsx-" + (slug || "theme");
}

function resolveBaseTheme(
  rawUiTheme: unknown,
  themeType: unknown,
  colors: Record<string, string>
): { base: MonacoBaseTheme; isHighContrast: boolean; isLight: boolean } {
  const ui = typeof rawUiTheme === "string" ? rawUiTheme.toLowerCase() : "";
  const type = typeof themeType === "string" ? themeType.toLowerCase() : "";
  const hasContrastBorder = Boolean(
    colors["contrastBorder"] || colors["contrastActiveBorder"]
  );

  if (ui === "hc-light" || type === "hclight") {
    return { base: "hc-light", isHighContrast: true, isLight: true };
  }
  if (ui === "hc-black" || ui === "hc" || type === "hc" || type === "hcdark") {
    return { base: "hc-black", isHighContrast: true, isLight: false };
  }
  if (ui === "vs" || type === "light") {
    return {
      base: hasContrastBorder ? "hc-light" : "vs",
      isHighContrast: hasContrastBorder,
      isLight: true,
    };
  }
  return {
    base: hasContrastBorder ? "hc-black" : "vs-dark",
    isHighContrast: hasContrastBorder,
    isLight: false,
  };
}

function buildIdeUiPalette(
  colors: Record<string, string>,
  base: MonacoBaseTheme,
  isHighContrast: boolean,
  isLight: boolean
): IdeUiPalette {
  const c = (keys: string[], fallback: string): string => {
    for (const k of keys) {
      if (colors[k]) return colors[k];
    }
    return fallback;
  };

  if (isHighContrast && isLight) {
    const contrastBorder = c(["contrastBorder"], "#0f4a85");
    const contrastActive = c(["contrastActiveBorder", "focusBorder"], "#006bbd");
    return {
      bg: c(["editor.background"], "#ffffff"),
      fg: c(["editor.foreground", "foreground"], "#000000"),
      muted: c(["descriptionForeground"], "#292929"),
      topbarBg: c(["titleBar.activeBackground", "editor.background"], "#ffffff"),
      topbarFg: c(["titleBar.activeForeground", "foreground"], "#000000"),
      activityBg: c(["activityBar.background", "editor.background"], "#ffffff"),
      activityFg: c(["activityBar.inactiveForeground", "foreground"], "#292929"),
      activityActiveFg: c(["activityBar.foreground", "foreground"], "#000000"),
      sidebarBg: c(["sideBar.background", "editor.background"], "#ffffff"),
      sidebarFg: c(["sideBar.foreground", "foreground"], "#000000"),
      sidebarHeaderBg: c(["sideBarSectionHeader.background", "sideBar.background"], "#f2f2f2"),
      border: contrastBorder,
      contrastBorder,
      contrastActiveBorder: contrastActive,
      tabActiveBg: c(["tab.activeBackground", "editor.background"], "#ffffff"),
      tabActiveFg: c(["tab.activeForeground", "foreground"], "#000000"),
      tabInactiveBg: c(["tab.inactiveBackground", "editorGroupHeader.tabsBackground"], "#f2f2f2"),
      tabInactiveFg: c(["tab.inactiveForeground", "foreground"], "#292929"),
      tabActiveBorderTop: c(["tab.activeBorderTop", "contrastActiveBorder"], contrastActive),
      selectionBg: c(["list.activeSelectionBackground", "editor.selectionBackground"], "#0f4a85"),
      selectionFg: c(["list.activeSelectionForeground"], "#ffffff"),
      hoverBg: c(["list.hoverBackground"], "#e6f0fa"),
      statusbarBg: c(["statusBar.background", "editor.background"], "#ffffff"),
      statusbarFg: c(["statusBar.foreground", "foreground"], "#000000"),
      inputBg: c(["input.background", "editor.background"], "#ffffff"),
      inputFg: c(["input.foreground", "foreground"], "#000000"),
      inputBorder: c(["input.border", "contrastBorder"], contrastBorder),
      menuBg: c(["menu.background", "editor.background"], "#ffffff"),
      menuFg: c(["menu.foreground", "foreground"], "#000000"),
      menuBorder: c(["menu.border", "contrastBorder"], contrastBorder),
      accentBg: c(["button.background"], "#0f4a85"),
      accentFg: c(["button.foreground"], "#ffffff"),
    };
  }

  if (isHighContrast) {
    const contrastBorder = c(["contrastBorder"], "#6fc3df");
    const contrastActive = c(["contrastActiveBorder", "focusBorder"], "#f38518");
    return {
      bg: c(["editor.background"], "#000000"),
      fg: c(["editor.foreground", "foreground"], "#ffffff"),
      muted: c(["descriptionForeground"], "#d4d4d4"),
      topbarBg: c(["titleBar.activeBackground", "editor.background"], "#000000"),
      topbarFg: c(["titleBar.activeForeground", "foreground"], "#ffffff"),
      activityBg: c(["activityBar.background", "editor.background"], "#000000"),
      activityFg: c(["activityBar.inactiveForeground", "foreground"], "#d4d4d4"),
      activityActiveFg: c(["activityBar.foreground", "foreground"], "#ffffff"),
      sidebarBg: c(["sideBar.background", "editor.background"], "#000000"),
      sidebarFg: c(["sideBar.foreground", "foreground"], "#ffffff"),
      sidebarHeaderBg: c(["sideBarSectionHeader.background", "sideBar.background"], "#000000"),
      border: contrastBorder,
      contrastBorder,
      contrastActiveBorder: contrastActive,
      tabActiveBg: c(["tab.activeBackground", "editor.background"], "#000000"),
      tabActiveFg: c(["tab.activeForeground", "foreground"], "#ffffff"),
      tabInactiveBg: c(["tab.inactiveBackground", "editorGroupHeader.tabsBackground"], "#000000"),
      tabInactiveFg: c(["tab.inactiveForeground", "foreground"], "#d4d4d4"),
      tabActiveBorderTop: c(["tab.activeBorderTop", "contrastActiveBorder"], contrastActive),
      selectionBg: c(["list.activeSelectionBackground", "editor.selectionBackground"], "#003d73"),
      selectionFg: c(["list.activeSelectionForeground"], "#ffffff"),
      hoverBg: c(["list.hoverBackground"], "#111827"),
      statusbarBg: c(["statusBar.background", "editor.background"], "#000000"),
      statusbarFg: c(["statusBar.foreground", "foreground"], "#ffffff"),
      inputBg: c(["input.background", "editor.background"], "#000000"),
      inputFg: c(["input.foreground", "foreground"], "#ffffff"),
      inputBorder: c(["input.border", "contrastBorder"], contrastBorder),
      menuBg: c(["menu.background", "editor.background"], "#000000"),
      menuFg: c(["menu.foreground", "foreground"], "#ffffff"),
      menuBorder: c(["menu.border", "contrastBorder"], contrastBorder),
      accentBg: c(["button.background"], "#0e639c"),
      accentFg: c(["button.foreground"], "#ffffff"),
    };
  }

  if (isLight || base === "vs") {
    return {
      bg: c(["editor.background"], "#ffffff"),
      fg: c(["editor.foreground", "foreground"], "#1f2937"),
      muted: c(["descriptionForeground"], "#6b7280"),
      topbarBg: c(["titleBar.activeBackground"], "#dddddd"),
      topbarFg: c(["titleBar.activeForeground", "foreground"], "#1f2937"),
      activityBg: c(["activityBar.background"], "#2c2c2c"),
      activityFg: c(["activityBar.inactiveForeground"], "#b0b0b0"),
      activityActiveFg: c(["activityBar.foreground"], "#ffffff"),
      sidebarBg: c(["sideBar.background"], "#f3f3f3"),
      sidebarFg: c(["sideBar.foreground", "foreground"], "#1f2937"),
      sidebarHeaderBg: c(["sideBarSectionHeader.background", "sideBar.background"], "#e8e8e8"),
      border: c(["sideBar.border", "panel.border"], "#d4d4d8"),
      contrastBorder: "transparent",
      contrastActiveBorder: c(["focusBorder"], "#007acc"),
      tabActiveBg: c(["tab.activeBackground", "editor.background"], "#ffffff"),
      tabActiveFg: c(["tab.activeForeground", "foreground"], "#111827"),
      tabInactiveBg: c(["tab.inactiveBackground", "editorGroupHeader.tabsBackground"], "#ececec"),
      tabInactiveFg: c(["tab.inactiveForeground"], "#6b7280"),
      tabActiveBorderTop: c(["tab.activeBorderTop", "focusBorder"], "#007acc"),
      selectionBg: c(["list.activeSelectionBackground"], "#0060c0"),
      selectionFg: c(["list.activeSelectionForeground"], "#ffffff"),
      hoverBg: c(["list.hoverBackground"], "#e4e4e7"),
      statusbarBg: c(["statusBar.background"], "#007acc"),
      statusbarFg: c(["statusBar.foreground"], "#ffffff"),
      inputBg: c(["input.background"], "#ffffff"),
      inputFg: c(["input.foreground"], "#111827"),
      inputBorder: c(["input.border"], "#cbd5e1"),
      menuBg: c(["menu.background"], "#ffffff"),
      menuFg: c(["menu.foreground"], "#1f2937"),
      menuBorder: c(["menu.border"], "#cbd5e1"),
      accentBg: c(["button.background"], "#007acc"),
      accentFg: c(["button.foreground"], "#ffffff"),
    };
  }

  // Dark padrão customizado pelo tema OpenVSX
  const editorBg = c(["editor.background"], "#1e1e1e");
  const sidebarBg = c(["sideBar.background"], "#252526");
  const border = c(["sideBar.border", "panel.border", "editorGroup.border"], "#333333");
  return {
    bg: editorBg,
    fg: c(["editor.foreground", "foreground"], "#d4d4d4"),
    muted: c(["descriptionForeground"], "#9ca3af"),
    topbarBg: c(["titleBar.activeBackground"], sidebarBg),
    topbarFg: c(["titleBar.activeForeground", "foreground"], "#e5e7eb"),
    activityBg: c(["activityBar.background"], "#333333"),
    activityFg: c(["activityBar.inactiveForeground"], "#858585"),
    activityActiveFg: c(["activityBar.foreground"], "#ffffff"),
    sidebarBg,
    sidebarFg: c(["sideBar.foreground", "foreground"], "#cccccc"),
    sidebarHeaderBg: c(["sideBarSectionHeader.background"], sidebarBg),
    border,
    contrastBorder: "transparent",
    contrastActiveBorder: c(["focusBorder"], "#0e639c"),
    tabActiveBg: c(["tab.activeBackground"], editorBg),
    tabActiveFg: c(["tab.activeForeground", "foreground"], "#ffffff"),
    tabInactiveBg: c(["tab.inactiveBackground", "editorGroupHeader.tabsBackground"], "#2d2d2d"),
    tabInactiveFg: c(["tab.inactiveForeground"], "#969696"),
    tabActiveBorderTop: c(["tab.activeBorderTop", "focusBorder"], "#0e639c"),
    selectionBg: c(["list.activeSelectionBackground"], "#094771"),
    selectionFg: c(["list.activeSelectionForeground"], "#ffffff"),
    hoverBg: c(["list.hoverBackground"], "#2a2d2e"),
    statusbarBg: c(["statusBar.background"], "#007acc"),
    statusbarFg: c(["statusBar.foreground"], "#ffffff"),
    inputBg: c(["input.background"], editorBg),
    inputFg: c(["input.foreground"], "#ffffff"),
    inputBorder: c(["input.border"], "#3c3c3c"),
    menuBg: c(["menu.background"], sidebarBg),
    menuFg: c(["menu.foreground"], "#d4d4d4"),
    menuBorder: c(["menu.border"], "#454545"),
    accentBg: c(["button.background"], "#0e639c"),
    accentFg: c(["button.foreground"], "#ffffff"),
  };
}

function loadThemeJsonRecursive(
  zipEntries: Map<string, Buffer>,
  zipEntryPath: string,
  depth = 0
): { colors: Record<string, string>; tokenColors: any[]; type?: string } {
  if (depth > 4) return { colors: {}, tokenColors: [] };
  const norm = path.posix.normalize(zipEntryPath).replace(/^\/+/, "");
  let buf = zipEntries.get(norm);
  if (!buf) {
    // Busca case-insensitive fallback dentro do VSIX
    const lowerTarget = norm.toLowerCase();
    for (const [k, v] of zipEntries.entries()) {
      if (k.toLowerCase() === lowerTarget) {
        buf = v;
        break;
      }
    }
  }
  if (!buf) return { colors: {}, tokenColors: [] };

  const parsed = parseJsonc(buf.toString("utf8"));
  if (!parsed || typeof parsed !== "object") {
    return { colors: {}, tokenColors: [] };
  }

  let baseColors: Record<string, string> = {};
  let baseTokens: any[] = [];
  let baseType: string | undefined = typeof parsed.type === "string" ? parsed.type : undefined;

  if (typeof parsed.include === "string" && parsed.include.trim()) {
    const incPath = path.posix.join(path.posix.dirname(norm), parsed.include.trim());
    const parent = loadThemeJsonRecursive(zipEntries, incPath, depth + 1);
    baseColors = { ...parent.colors };
    baseTokens = [...parent.tokenColors];
    if (!baseType && parent.type) baseType = parent.type;
  }

  if (parsed.colors && typeof parsed.colors === "object") {
    for (const [k, v] of Object.entries(parsed.colors)) {
      const hex = normalizeHexColor(v);
      if (hex) baseColors[k] = hex;
    }
  }

  if (Array.isArray(parsed.tokenColors)) {
    baseTokens = baseTokens.concat(parsed.tokenColors);
  }

  return { colors: baseColors, tokenColors: baseTokens, type: baseType };
}

function sanitizeTextMateTokenColors(
  tokenColors: any[],
  colors: Record<string, string>,
  fallbackFg: string,
  fallbackBg: string
): TextMateThemeRule[] {
  const out: TextMateThemeRule[] = [
    {
      settings: {
        foreground: colors["editor.foreground"] || colors["foreground"] || fallbackFg,
        background: colors["editor.background"] || fallbackBg,
      },
    },
  ];

  for (const entry of tokenColors) {
    if (!entry || typeof entry !== "object" || !entry.settings) continue;
    const settings: TextMateThemeRule["settings"] = {};
    const fg = normalizeHexColor(entry.settings.foreground);
    const bg = normalizeHexColor(entry.settings.background);
    const fontStyle =
      typeof entry.settings.fontStyle === "string"
        ? entry.settings.fontStyle.trim()
        : undefined;

    if (fg) settings.foreground = fg;
    if (bg) settings.background = bg;
    if (fontStyle !== undefined) settings.fontStyle = fontStyle;

    if (
      settings.foreground === undefined &&
      settings.background === undefined &&
      settings.fontStyle === undefined
    ) {
      continue;
    }

    const rule: TextMateThemeRule = { settings };
    if (typeof entry.name === "string" && entry.name.trim()) {
      rule.name = entry.name.trim();
    }
    if (typeof entry.scope === "string" && entry.scope.trim()) {
      rule.scope = entry.scope.trim();
    } else if (Array.isArray(entry.scope)) {
      const scopes = entry.scope
        .filter((s: unknown) => typeof s === "string" && s.trim().length > 0)
        .map((s: string) => s.trim());
      if (scopes.length > 0) {
        rule.scope = scopes;
      }
    }
    out.push(rule);
  }

  return out;
}

function convertTokenColorsToMonacoRules(tokenColors: any[]): MonacoTokenRule[] {
  const rules: MonacoTokenRule[] = [];
  for (const entry of tokenColors) {
    if (!entry || typeof entry !== "object" || !entry.settings) continue;
    const fg = stripHash(normalizeHexColor(entry.settings.foreground));
    const bg = stripHash(normalizeHexColor(entry.settings.background));
    const fontStyle =
      typeof entry.settings.fontStyle === "string"
        ? entry.settings.fontStyle.trim()
        : undefined;

    if (!fg && !bg && !fontStyle) continue;

    const scopes: string[] = [];
    if (typeof entry.scope === "string") {
      for (const s of entry.scope.split(",")) {
        const t = s.trim();
        if (t) scopes.push(t);
      }
    } else if (Array.isArray(entry.scope)) {
      for (const s of entry.scope) {
        if (typeof s === "string" && s.trim()) scopes.push(s.trim());
      }
    } else if (!entry.scope) {
      scopes.push("");
    }

    for (const scope of scopes) {
      const rule: MonacoTokenRule = { token: scope };
      if (fg) rule.foreground = fg;
      if (bg) rule.background = bg;
      if (fontStyle) rule.fontStyle = fontStyle;
      rules.push(rule);
    }
  }
  return rules;
}

// ===========================================================
// OpenVSX API: Pesquisa e Instalação (SOMENTE TEMAS)
// ===========================================================

function isLikelyIconOnlyOrNonColorTheme(ext: any): boolean {
  const name = String(ext?.name || "").toLowerCase();
  const display = String(ext?.displayName || "").toLowerCase();
  // Filtra pacotes puramente de ícones ou extensões de linguagem conhecidas que marcam categoria Themes
  if (
    name.includes("icon-theme") ||
    name.includes("icons") ||
    display.includes("icon theme") ||
    display.includes("file icons") ||
    name === "powershell" ||
    name === "cpptools"
  ) {
    return true;
  }
  return false;
}

export async function searchOpenVsxThemes(
  rawQuery?: string,
  size = 24
): Promise<OpenVsxSearchItem[]> {
  const q = (rawQuery || "").trim();
  const safeSize = Math.max(1, Math.min(40, size));
  const url =
    "https://open-vsx.org/api/-/search?category=Themes&sortBy=downloadCount&sortOrder=desc&size=" +
    encodeURIComponent(String(safeSize)) +
    "&query=" +
    encodeURIComponent(q || "theme");

  let resp: Response;
  try {
    resp = await fetch(url, {
      headers: {
        Accept: "application/json",
        "User-Agent": "Starlight-IDE/1.0",
      },
    });
  } catch {
    throw new RouteError(502, "Não foi possível conectar ao catálogo OpenVSX.");
  }

  if (!resp.ok) {
    throw new RouteError(502, `OpenVSX retornou status ${resp.status}.`);
  }

  const data = (await resp.json()) as { extensions?: any[] };
  const installedIds = new Set(
    readStoreSync().map((e) => e.id.toLowerCase())
  );

  const list = Array.isArray(data?.extensions) ? data.extensions : [];
  const filtered = list.filter((ext) => !isLikelyIconOnlyOrNonColorTheme(ext));

  return filtered.map((ext) => {
    const namespace = String(ext.namespace || "");
    const name = String(ext.name || "");
    const id = `${namespace}.${name}`;
    return {
      id,
      namespace,
      name,
      displayName: String(ext.displayName || name),
      version: String(ext.version || ""),
      description: String(ext.description || ""),
      downloadCount: Number(ext.downloadCount) || 0,
      iconUrl: ext.files && typeof ext.files.icon === "string" ? ext.files.icon : "",
      installed: installedIds.has(id.toLowerCase()),
    };
  });
}

export async function installOpenVsxTheme(
  rawNamespace: string,
  rawName: string
): Promise<{
  extension: InstalledThemeExtension;
  installed: InstalledThemeExtension[];
}> {
  const namespace = (rawNamespace || "").trim();
  const name = (rawName || "").trim();

  if (!SAFE_EXT_SEGMENT.test(namespace) || !SAFE_EXT_SEGMENT.test(name)) {
    throw new RouteError(400, "Identificador de extensão OpenVSX inválido.");
  }

  const metaUrl = `https://open-vsx.org/api/${encodeURIComponent(namespace)}/${encodeURIComponent(name)}`;
  let metaResp: Response;
  try {
    metaResp = await fetch(metaUrl, {
      headers: { Accept: "application/json", "User-Agent": "Starlight-IDE/1.0" },
    });
  } catch {
    throw new RouteError(502, "Falha ao consultar metadados no OpenVSX.");
  }

  if (!metaResp.ok) {
    throw new RouteError(
      metaResp.status === 404 ? 404 : 502,
      "Extensão não encontrada no OpenVSX."
    );
  }

  const meta = (await metaResp.json()) as any;
  const downloadUrl = meta?.files?.download;
  if (typeof downloadUrl !== "string" || !downloadUrl.startsWith("https://")) {
    throw new RouteError(400, "Pacote VSIX indisponível para esta extensão.");
  }

  // Valida categoria Themes antes mesmo de baixar o VSIX
  const metaCategories: string[] = Array.isArray(meta.categories)
    ? meta.categories.map((c: unknown) => String(c).toLowerCase())
    : [];
  if (metaCategories.length > 0 && !metaCategories.includes("themes")) {
    throw new RouteError(
      400,
      "Apenas extensões de temas (Themes) são aceitas."
    );
  }

  let vsixResp: Response;
  try {
    vsixResp = await fetch(downloadUrl, {
      headers: { "User-Agent": "Starlight-IDE/1.0" },
    });
  } catch {
    throw new RouteError(502, "Falha ao baixar pacote VSIX do OpenVSX.");
  }

  if (!vsixResp.ok) {
    throw new RouteError(502, `Erro ao baixar VSIX (${vsixResp.status}).`);
  }

  const arrayBuf = await vsixResp.arrayBuffer();
  if (arrayBuf.byteLength > MAX_VSIX_BYTES) {
    throw new RouteError(413, "Pacote de tema excede o limite de 15MB.");
  }

  const zipEntries = extractZipEntries(Buffer.from(arrayBuf));
  const pkgBuf = zipEntries.get("extension/package.json");
  if (!pkgBuf) {
    throw new RouteError(400, "Pacote VSIX inválido (extension/package.json ausente).");
  }

  let pkg: any;
  try {
    pkg = parseJsonc(pkgBuf.toString("utf8"));
  } catch {
    throw new RouteError(400, "Não foi possível ler package.json do tema.");
  }

  const contributedThemes = pkg?.contributes?.themes;
  if (!Array.isArray(contributedThemes) || contributedThemes.length === 0) {
    throw new RouteError(
      400,
      "Esta extensão não possui temas de cores (contributes.themes). Apenas temas são aceitos."
    );
  }

  // Rejeita extensões que não são temas (ex: possuem comandos/linguagens/debuggers sem foco em tema)
  const contributes = pkg?.contributes || {};
  const disallowedContributes = [
    "debuggers",
    "taskDefinitions",
    "terminal",
    "notebooks",
    "customEditors",
  ];
  for (const key of disallowedContributes) {
    if (Array.isArray(contributes[key]) && contributes[key].length > 0) {
      throw new RouteError(
        400,
        "Apenas extensões exclusivas de temas são aceitas pelo OpenVSX nesta IDE."
      );
    }
  }

  const extId = `${namespace}.${name}`;
  const variants: InstalledThemeVariant[] = [];

  for (let i = 0; i < contributedThemes.length; i++) {
    const tDef = contributedThemes[i];
    if (!tDef || typeof tDef.path !== "string") continue;

    const label = String(tDef.label || tDef.id || `${name} ${i + 1}`).trim();
    const themeZipPath = path.posix.join("extension", tDef.path);
    const loaded = loadThemeJsonRecursive(zipEntries, themeZipPath);

    if (
      Object.keys(loaded.colors).length === 0 &&
      loaded.tokenColors.length === 0
    ) {
      continue;
    }

    const { base, isHighContrast, isLight } = resolveBaseTheme(
      tDef.uiTheme,
      loaded.type,
      loaded.colors
    );
    const rules = convertTokenColorsToMonacoRules(loaded.tokenColors);
    const uiPalette = buildIdeUiPalette(loaded.colors, base, isHighContrast, isLight);
    const textmateSettings = sanitizeTextMateTokenColors(
      loaded.tokenColors,
      loaded.colors,
      uiPalette.fg,
      uiPalette.bg
    );
    const variantId = sanitizeMonacoThemeId(`${namespace}-${name}-${label}-${i}`);

    variants.push({
      id: variantId,
      label,
      uiTheme: base,
      isHighContrast,
      isLight,
      monacoTheme: {
        base,
        inherit: true,
        rules,
        colors: loaded.colors,
      },
      textmateSettings,
      uiPalette,
    });
  }

  if (variants.length === 0) {
    throw new RouteError(
      400,
      "Nenhum arquivo de tema de cores válido foi encontrado dentro do pacote VSIX."
    );
  }

  const installedExt: InstalledThemeExtension = {
    id: extId,
    namespace,
    name,
    displayName: String(meta.displayName || pkg.displayName || name),
    version: String(meta.version || pkg.version || "1.0.0"),
    description: String(meta.description || pkg.description || ""),
    iconUrl: meta.files && typeof meta.files.icon === "string" ? meta.files.icon : "",
    installedAt: Date.now(),
    themes: variants,
  };

  const current = readStoreSync().filter(
    (item) => item.id.toLowerCase() !== extId.toLowerCase()
  );
  const next = [installedExt, ...current];
  await writeStore(next);

  return { extension: installedExt, installed: next };
}
