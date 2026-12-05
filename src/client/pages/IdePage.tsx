import React, { useEffect, useRef, useState } from "react";
// @ts-ignore — importado aqui pois a rota /ide não usa DashboardPage
import "../styles/style.scss";
import { api, isAbortError } from "../lib/api";
import {
  BUILTIN_IDE_THEMES,
  DEFAULT_IDE_EDITOR_SETTINGS,
  detectMonacoLanguage,
  MonacoEditor,
  preloadMonacoAmd,
  type IdeEditorSettings,
  type IdeEslintMarkerInput,
  type IdeUiPalette,
  type InstalledThemeExtension,
  type InstalledThemeVariant,
  type MonacoEditorHandle,
} from "../components/MonacoEditor";
import {
  IdeTerminal,
  type IdeTerminalStatus,
} from "../components/IdeTerminal";
import { IdeChatPanel } from "../components/IdeChatPanel";
import { IdeAcpPanel } from "../components/IdeAcpPanel";
import { IdeNotesPanel } from "../components/IdeNotesPanel";
import {
  evaluateFileRecovery,
  loadOpenTabsCache,
  removeRecoveryEntry,
  removeRecoveryPrefix,
  renameRecoveryPrefix,
  saveOpenTabsCache,
  saveRecoveryDraft,
} from "../lib/ideSessionCache";
import type {
  LspCatalogItem,
  LspServerCapability,
  LspStatusInfo,
} from "vscode-languageclient";
import type { ApiEnvelope } from "./workspaces/types";
import type { AppServiceDetails } from "./workspaces/service/types";

type FilePreviewKind = "directory" | "text" | "image" | "video" | "binary";

interface FileManagerEntry {
  name: string;
  relativePath: string;
  displayPath: string;
  isDirectory: boolean;
  size: number;
  mtimeMs: number;
  kind: FilePreviewKind;
}

interface FileListResult {
  serviceId: string;
  serviceName: string;
  displayRoot: string;
  currentRelativePath: string;
  currentDisplayPath: string;
  entries: FileManagerEntry[];
}

interface TextFileContent {
  name: string;
  relativePath: string;
  displayPath: string;
  size: number;
  content: string;
}

interface IdeRecoveryConflict {
  draftContent: string;
  originalHash: string;
  currentHash: string;
  updatedAt: number;
}

interface IdeTab {
  relativePath: string;
  displayPath: string;
  name: string;
  kind: Exclude<FilePreviewKind, "directory">;
  size: number;
  content: string;
  savedContent: string;
  loading: boolean;
  saving: boolean;
  error: string | null;
  recoveredFromCache?: boolean;
  recoveryConflict?: IdeRecoveryConflict | null;
}

interface ContextMenuState {
  x: number;
  y: number;
  entry: FileManagerEntry | null; // null = fundo da raiz do explorador
}

interface ClipboardState {
  mode: "copy" | "cut";
  paths: string[];
  label: string;
}

interface ModalDialogState {
  type: "touch" | "mkdir" | "rename" | "delete";
  targetDir: string;
  targetEntry: FileManagerEntry | null;
  value: string;
  busy: boolean;
  error: string | null;
}

interface IdeResolvedPath {
  requestedPath: string;
  relativePath: string;
  containerPath: string;
  displayRoot: string;
  autoOpenFile: string | null;
}

type EslintRuleLevel = "off" | "warn" | "error";

interface IdeFormattingConfig {
  prettier: {
    enabled: boolean;
    formatOnSave: boolean;
    useProjectConfig: boolean;
    semi: boolean;
    singleQuote: boolean;
    tabWidth: number;
    useTabs: boolean;
    printWidth: number;
    trailingComma: "all" | "es5" | "none";
    bracketSpacing: boolean;
    arrowParens: "always" | "avoid";
    endOfLine: "lf" | "crlf" | "auto";
  };
  eslint: {
    enabled: boolean;
    lintOnChange: boolean;
    fixOnSave: boolean;
    useProjectConfig: boolean;
    rules: {
      noUnusedVars: EslintRuleLevel;
      noConsole: EslintRuleLevel;
      eqeqeq: EslintRuleLevel;
      preferConst: EslintRuleLevel;
      semi: "off" | "always" | "never";
      quotes: "off" | "single" | "double";
    };
  };
}

var DEFAULT_IDE_FORMATTING_CONFIG: IdeFormattingConfig = {
  prettier: {
    enabled: true,
    formatOnSave: false,
    useProjectConfig: true,
    semi: true,
    singleQuote: false,
    tabWidth: 2,
    useTabs: false,
    printWidth: 80,
    trailingComma: "es5",
    bracketSpacing: true,
    arrowParens: "always",
    endOfLine: "lf",
  },
  eslint: {
    enabled: true,
    lintOnChange: true,
    fixOnSave: false,
    useProjectConfig: true,
    rules: {
      noUnusedVars: "warn",
      noConsole: "off",
      eqeqeq: "warn",
      preferConst: "warn",
      semi: "off",
      quotes: "off",
    },
  },
};

var PRETTIER_FILE_EXTS: Record<string, boolean> = {
  js: true,
  mjs: true,
  cjs: true,
  jsx: true,
  ts: true,
  mts: true,
  cts: true,
  tsx: true,
  json: true,
  jsonc: true,
  css: true,
  scss: true,
  less: true,
  html: true,
  htm: true,
  md: true,
  markdown: true,
  yml: true,
  yaml: true,
  graphql: true,
  gql: true,
  vue: true,
};

var ESLINT_FILE_EXTS: Record<string, boolean> = {
  js: true,
  mjs: true,
  cjs: true,
  jsx: true,
  ts: true,
  mts: true,
  cts: true,
  tsx: true,
};

function getLowerFileExtension(filename: string): string {
  var lower = (filename || "").toLowerCase();
  var idx = lower.lastIndexOf(".");
  if (idx === -1) return "";
  return lower.slice(idx + 1);
}

function isPrettierSupportedFile(filename: string): boolean {
  return Boolean(PRETTIER_FILE_EXTS[getLowerFileExtension(filename)]);
}

function isEslintSupportedFile(filename: string): boolean {
  return Boolean(ESLINT_FILE_EXTS[getLowerFileExtension(filename)]);
}

interface IdeServiceContext extends AppServiceDetails {
  idePath?: IdeResolvedPath;
  initialEntries?: FileManagerEntry[];
  lspServers?: LspServerCapability[];
  lspCatalog?: LspCatalogItem[];
  installedThemes?: InstalledThemeExtension[];
  formattingConfig?: IdeFormattingConfig;
}

interface OpenVsxSearchItem {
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

interface CachedTextFile {
  content: string;
  size: number;
  displayPath: string;
  cachedAt: number;
}

type SidebarTab =
  | "explorer"
  | "search"
  | "notes"
  | "lsp"
  | "formatting"
  | "chat"
  | "acp"
  | "extensions"
  | "settings";

var IDE_SETTINGS_STORAGE_KEY = "starlight_ide_editor_settings_v1";

function loadIdeEditorSettings(): IdeEditorSettings {
  try {
    var raw = window.localStorage.getItem(IDE_SETTINGS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_IDE_EDITOR_SETTINGS };
    var parsed = JSON.parse(raw);
    return {
      fontSize:
        typeof parsed.fontSize === "number" && parsed.fontSize >= 11 && parsed.fontSize <= 24
          ? parsed.fontSize
          : DEFAULT_IDE_EDITOR_SETTINGS.fontSize,
      tabSize: parsed.tabSize === 4 ? 4 : 2,
      wordWrap: parsed.wordWrap === "on" ? "on" : "off",
      minimap:
        typeof parsed.minimap === "boolean"
          ? parsed.minimap
          : DEFAULT_IDE_EDITOR_SETTINGS.minimap,
      renderWhitespace:
        parsed.renderWhitespace === "all" || parsed.renderWhitespace === "none"
          ? parsed.renderWhitespace
          : "selection",
      lineNumbers:
        parsed.lineNumbers === "relative" || parsed.lineNumbers === "off"
          ? parsed.lineNumbers
          : "on",
      theme:
        typeof parsed.theme === "string" && parsed.theme.trim()
          ? parsed.theme.trim()
          : "vs-dark",
    };
  } catch (_e) {
    return { ...DEFAULT_IDE_EDITOR_SETTINGS };
  }
}

function formatDownloadCount(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1000000) return (n / 1000000).toFixed(1) + "M";
  if (n >= 1000) return (n / 1000).toFixed(1) + "k";
  return String(n);
}

function paletteToCssVars(p: IdeUiPalette): React.CSSProperties {
  return {
    ["--ide-bg" as any]: p.bg,
    ["--ide-fg" as any]: p.fg,
    ["--ide-muted" as any]: p.muted,
    ["--ide-topbar-bg" as any]: p.topbarBg,
    ["--ide-topbar-fg" as any]: p.topbarFg,
    ["--ide-activity-bg" as any]: p.activityBg,
    ["--ide-activity-fg" as any]: p.activityFg,
    ["--ide-activity-active-fg" as any]: p.activityActiveFg,
    ["--ide-sidebar-bg" as any]: p.sidebarBg,
    ["--ide-sidebar-fg" as any]: p.sidebarFg,
    ["--ide-sidebar-header-bg" as any]: p.sidebarHeaderBg,
    ["--ide-border" as any]: p.border,
    ["--ide-contrast-border" as any]: p.contrastBorder,
    ["--ide-contrast-active-border" as any]: p.contrastActiveBorder,
    ["--ide-tab-active-bg" as any]: p.tabActiveBg,
    ["--ide-tab-active-fg" as any]: p.tabActiveFg,
    ["--ide-tab-inactive-bg" as any]: p.tabInactiveBg,
    ["--ide-tab-inactive-fg" as any]: p.tabInactiveFg,
    ["--ide-tab-active-border-top" as any]: p.tabActiveBorderTop,
    ["--ide-selection-bg" as any]: p.selectionBg,
    ["--ide-selection-fg" as any]: p.selectionFg,
    ["--ide-hover-bg" as any]: p.hoverBg,
    ["--ide-statusbar-bg" as any]: p.statusbarBg,
    ["--ide-statusbar-fg" as any]: p.statusbarFg,
    ["--ide-input-bg" as any]: p.inputBg,
    ["--ide-input-fg" as any]: p.inputFg,
    ["--ide-input-border" as any]: p.inputBorder,
    ["--ide-menu-bg" as any]: p.menuBg,
    ["--ide-menu-fg" as any]: p.menuFg,
    ["--ide-menu-border" as any]: p.menuBorder,
    ["--ide-accent-bg" as any]: p.accentBg,
    ["--ide-accent-fg" as any]: p.accentFg,
  };
}

function saveIdeEditorSettings(settings: IdeEditorSettings): void {
  try {
    window.localStorage.setItem(IDE_SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch (_e) {
    // ignora erro de quota/privacidade
  }
}

function ActivityBarIcon(props: { tab: SidebarTab }) {
  var svgProps = {
    xmlns: "http://www.w3.org/2000/svg",
    viewBox: "0 0 24 24",
    width: 22,
    height: 22,
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.8,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    className: "ide-activity-svg",
  };

  if (props.tab === "explorer") {
    return (
      <svg {...svgProps}>
        <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
        <polyline points="14 2 14 8 20 8" />
        <line x1="9" y1="13" x2="15" y2="13" />
        <line x1="9" y1="17" x2="13" y2="17" />
      </svg>
    );
  }

  if (props.tab === "search") {
    return (
      <svg {...svgProps}>
        <circle cx="11" cy="11" r="7" />
        <line x1="21" y1="21" x2="16.65" y2="16.65" />
      </svg>
    );
  }

  if (props.tab === "notes") {
    return (
      <svg {...svgProps}>
        <path d="M5 3h11l3 3v15a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z" />
        <polyline points="16 3 16 6 19 6" />
        <polyline points="8 11 9.5 12.5 12 10" />
        <line x1="14" y1="11.5" x2="17" y2="11.5" />
        <polyline points="8 16 9.5 17.5 12 15" />
        <line x1="14" y1="16.5" x2="17" y2="16.5" />
      </svg>
    );
  }

  if (props.tab === "lsp") {
    return (
      <svg {...svgProps}>
        <polyline points="16 18 22 12 16 6" />
        <polyline points="8 6 2 12 8 18" />
        <line x1="14" y1="4" x2="10" y2="20" />
      </svg>
    );
  }

  if (props.tab === "formatting") {
    return (
      <svg {...svgProps}>
        <line x1="4" y1="6" x2="20" y2="6" />
        <line x1="8" y1="11" x2="20" y2="11" />
        <line x1="8" y1="16" x2="16" y2="16" />
        <line x1="4" y1="20" x2="14" y2="20" />
        <polyline points="17 18 19 20 22 16" />
      </svg>
    );
  }

  if (props.tab === "chat") {
    return (
      <svg {...svgProps}>
        <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
        <line x1="8" y1="9" x2="16" y2="9" />
        <line x1="8" y1="13" x2="13" y2="13" />
      </svg>
    );
  }

  if (props.tab === "acp") {
    return (
      <svg {...svgProps}>
        <rect x="4" y="7" width="16" height="12" rx="2" />
        <line x1="12" y1="3" x2="12" y2="7" />
        <circle cx="12" cy="3" r="1" />
        <circle cx="9" cy="13" r="1.2" />
        <circle cx="15" cy="13" r="1.2" />
        <line x1="9" y1="16" x2="15" y2="16" />
      </svg>
    );
  }

  if (props.tab === "extensions") {
    return (
      <svg {...svgProps}>
        <rect x="3" y="3" width="8" height="8" rx="1" />
        <rect x="13" y="3" width="8" height="8" rx="1" />
        <rect x="3" y="13" width="8" height="8" rx="1" />
        <rect x="14" y="14" width="6" height="6" rx="1" />
      </svg>
    );
  }

  return (
    <svg {...svgProps}>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
  );
}

interface IdeTerminalTab {
  id: number;
  title: string;
  status: IdeTerminalStatus;
  reconnectNonce: number;
}

interface IdePageProps {
  serviceId: string;
  user: string;
}

function isPcOrChromebook(): boolean {
  if (typeof navigator === "undefined") return true;
  var ua = navigator.userAgent || "";
  if (/CrOS/i.test(ua)) return true; // Chromebook
  if (/Android|iPhone|iPad|iPod|Mobile|Tablet/i.test(ua)) return false;
  if (
    /Macintosh/i.test(ua) &&
    typeof navigator.maxTouchPoints === "number" &&
    navigator.maxTouchPoints > 1
  ) {
    return false;
  }
  return true;
}

function detectKindByName(filename: string): Exclude<FilePreviewKind, "directory"> {
  var lower = (filename || "").toLowerCase();
  var dot = lower.lastIndexOf(".");
  var ext = dot === -1 ? "" : lower.slice(dot + 1);
  if (
    ext === "png" ||
    ext === "jpg" ||
    ext === "jpeg" ||
    ext === "gif" ||
    ext === "webp" ||
    ext === "bmp" ||
    ext === "ico" ||
    ext === "svg"
  ) {
    return "image";
  }
  if (
    ext === "mp4" ||
    ext === "webm" ||
    ext === "ogg" ||
    ext === "ogv" ||
    ext === "mov" ||
    ext === "m4v"
  ) {
    return "video";
  }
  if (
    ext === "zip" ||
    ext === "tar" ||
    ext === "gz" ||
    ext === "7z" ||
    ext === "rar" ||
    ext === "pdf" ||
    ext === "exe" ||
    ext === "bin" ||
    ext === "wasm" ||
    ext === "woff" ||
    ext === "woff2" ||
    ext === "ttf" ||
    ext === "otf" ||
    ext === "mp3" ||
    ext === "wav"
  ) {
    return "binary";
  }
  return "text";
}

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  var units = ["B", "KB", "MB", "GB"];
  var idx = 0;
  var val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val = val / 1024;
    idx++;
  }
  return val.toFixed(idx === 0 ? 0 : 1) + " " + units[idx];
}

function getParentRelativePath(relPath: string): string {
  var idx = relPath.lastIndexOf("/");
  return idx === -1 ? "" : relPath.slice(0, idx);
}

function getBaseName(relPath: string): string {
  var idx = relPath.lastIndexOf("/");
  return idx === -1 ? relPath : relPath.slice(idx + 1);
}

function parseQueryParam(paramName: string): string | null {
  try {
    var search = window.location.search || "";
    if (!search || search.charAt(0) !== "?") return null;
    var pairs = search.slice(1).split("&");
    for (var i = 0; i < pairs.length; i++) {
      var eq = pairs[i].indexOf("=");
      var key = eq === -1 ? pairs[i] : pairs[i].slice(0, eq);
      if (decodeURIComponent(key) === paramName) {
        var raw = eq === -1 ? "" : pairs[i].slice(eq + 1);
        return decodeURIComponent(raw.replace(/\+/g, " "));
      }
    }
  } catch (_e) {
    return null;
  }
  return null;
}

function normalizeInitialRelativePath(
  rawFile: string,
  displayRoot: string,
  baseRelativePath: string
): string {
  var cleaned = rawFile.replace(/\\/g, "/").trim();
  var rootNorm = (displayRoot || "/home/container").replace(/\/+$/, "");
  var hadLeadingSlash = cleaned.charAt(0) === "/";
  if (cleaned === rootNorm) return "";
  if (cleaned.indexOf(rootNorm + "/") === 0) {
    cleaned = cleaned.slice(rootNorm.length + 1);
    hadLeadingSlash = true;
  }
  while (cleaned.charAt(0) === "/") {
    cleaned = cleaned.slice(1);
  }
  while (cleaned.length > 0 && cleaned.charAt(cleaned.length - 1) === "/") {
    cleaned = cleaned.slice(0, cleaned.length - 1);
  }
  if (
    cleaned &&
    baseRelativePath &&
    !hadLeadingSlash &&
    cleaned !== baseRelativePath &&
    cleaned.indexOf(baseRelativePath + "/") !== 0
  ) {
    return baseRelativePath + "/" + cleaned;
  }
  return cleaned;
}

function IdeEntryIcon(props: { kind: FilePreviewKind; open?: boolean }) {
  var svgProps = {
    xmlns: "http://www.w3.org/2000/svg",
    viewBox: "0 0 24 24",
    width: 15,
    height: 15,
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 2,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    className: "ide-tree-svg",
  };

  if (props.kind === "directory") {
    return (
      <span className="ide-tree-icon ide-icon-dir">
        <svg {...svgProps}>
          {props.open ? (
            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
          ) : (
            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
          )}
        </svg>
      </span>
    );
  }
  if (props.kind === "image") {
    return (
      <span className="ide-tree-icon ide-icon-img">
        <svg {...svgProps}>
          <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
          <circle cx="8.5" cy="8.5" r="1.5" />
          <polyline points="21 15 16 10 5 21" />
        </svg>
      </span>
    );
  }
  if (props.kind === "video") {
    return (
      <span className="ide-tree-icon ide-icon-vid">
        <svg {...svgProps}>
          <polygon points="23 7 16 12 23 17 23 7" />
          <rect x="1" y="5" width="15" height="14" rx="2" ry="2" />
        </svg>
      </span>
    );
  }
  if (props.kind === "binary") {
    return (
      <span className="ide-tree-icon ide-icon-bin">
        <svg {...svgProps}>
          <path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z" />
        </svg>
      </span>
    );
  }
  return (
    <span className="ide-tree-icon ide-icon-txt">
      <svg {...svgProps}>
        <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
        <polyline points="14 2 14 8 20 8" />
        <line x1="16" y1="13" x2="8" y2="13" />
        <line x1="16" y1="17" x2="8" y2="17" />
      </svg>
    </span>
  );
}

export function IdePage(props: IdePageProps) {
  const [service, setService] = useState<AppServiceDetails | null>(null);
  const [bootLoading, setBootLoading] = useState(true);
  const [bootError, setBootError] = useState<string | null>(null);

  const [displayRoot, setDisplayRoot] = useState("/home/container");
  const [baseRelativePath, setBaseRelativePath] = useState("");
  const [openedFolderDisplay, setOpenedFolderDisplay] = useState("/home/container");
  const [lspServers, setLspServers] = useState<LspServerCapability[]>([]);
  const [lspCatalog, setLspCatalog] = useState<LspCatalogItem[]>([]);
  const [lspViewMode, setLspViewMode] = useState<"installed" | "catalog">("installed");
  const [lspCatalogFilter, setLspCatalogFilter] = useState<"all" | "installable" | "additional">("all");
  const [lspCatalogLoading, setLspCatalogLoading] = useState(false);
  const [lspCatalogFullLoaded, setLspCatalogFullLoaded] = useState(false);
  const [lspCatalogOfficialError, setLspCatalogOfficialError] = useState<string | null>(null);
  const [lspCatalogLimit, setLspCatalogLimit] = useState(80);
  const [installingLspId, setInstallingLspId] = useState<string | null>(null);
  const [removingLspId, setRemovingLspId] = useState<string | null>(null);
  const [lspActionError, setLspActionError] = useState<string | null>(null);
  const [lspStatus, setLspStatus] = useState<LspStatusInfo>({
    state: "idle",
    serverName: null,
    language: null,
  });
  const [dirEntries, setDirEntries] = useState<Record<string, FileManagerEntry[]>>({});
  const [dirLoading, setDirLoading] = useState<Record<string, boolean>>({});
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [selectedTreePath, setSelectedTreePath] = useState<string | null>(null);

  const [tabs, setTabs] = useState<IdeTab[]>([]);
  const [activeTabPath, setActiveTabPath] = useState<string | null>(null);
  const [imageZoomActual, setImageZoomActual] = useState(false);

  const [sidebarOpenMobile, setSidebarOpenMobile] = useState(false);
  const [activeSidebarTab, setActiveSidebarTab] = useState<SidebarTab>("explorer");
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [layoutSignal, setLayoutSignal] = useState(0);
  const [searchQuery, setSearchQuery] = useState("");
  const [lspFilter, setLspFilter] = useState("");
  const [extViewMode, setExtViewMode] = useState<"browse" | "installed">("browse");
  const [ovsxQuery, setOvsxQuery] = useState("");
  const [ovsxResults, setOvsxResults] = useState<OpenVsxSearchItem[]>([]);
  const [ovsxLoading, setOvsxLoading] = useState(false);
  const [ovsxLoadedOnce, setOvsxLoadedOnce] = useState(false);
  const [ovsxError, setOvsxError] = useState<string | null>(null);
  const [installingThemeId, setInstallingThemeId] = useState<string | null>(null);
  const [removingThemeId, setRemovingThemeId] = useState<string | null>(null);
  const [installedThemeExts, setInstalledThemeExts] = useState<InstalledThemeExtension[]>([]);
  const [editorSettings, setEditorSettings] = useState<IdeEditorSettings>(
    loadIdeEditorSettings
  );
  const [formattingConfig, setFormattingConfig] = useState<IdeFormattingConfig>(
    DEFAULT_IDE_FORMATTING_CONFIG
  );
  const [formattingSubTab, setFormattingSubTab] = useState<"prettier" | "eslint">("prettier");
  const [formattingBusy, setFormattingBusy] = useState(false);
  const [eslintBusy, setEslintBusy] = useState(false);
  const [formattingSaving, setFormattingSaving] = useState(false);
  const [formattingError, setFormattingError] = useState<string | null>(null);
  const [eslintWarning, setEslintWarning] = useState<string | null>(null);
  const [eslintDiagnosticsByPath, setEslintDiagnosticsByPath] = useState<
    Record<string, IdeEslintMarkerInput[]>
  >({});
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [terminalHeight, setTerminalHeight] = useState(240);
  const [terminalTabs, setTerminalTabs] = useState<IdeTerminalTab[]>([]);
  const [activeTerminalId, setActiveTerminalId] = useState<number | null>(null);
  const nextTerminalIdRef = useRef(1);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [clipboard, setClipboard] = useState<ClipboardState | null>(null);
  const [modal, setModal] = useState<ModalDialogState | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);

  // Refs para long-press (somente quando não for PC / Chromebook) e acesso estável no Ctrl+S
  const longPressEnabledRef = useRef(!isPcOrChromebook());
  const longPressTimerRef = useRef<number | null>(null);
  const longPressStartRef = useRef<{ x: number; y: number } | null>(null);
  const longPressTriggeredRef = useRef(false);
  const noticeTimerRef = useRef<number | null>(null);
  const tabsRef = useRef<IdeTab[]>(tabs);
  tabsRef.current = tabs;
  const activeTabPathRef = useRef<string | null>(activeTabPath);
  activeTabPathRef.current = activeTabPath;
  const serviceRef = useRef<AppServiceDetails | null>(service);
  serviceRef.current = service;
  const monacoHandleRef = useRef<MonacoEditorHandle | null>(null);
  const formattingConfigRef = useRef<IdeFormattingConfig>(formattingConfig);
  formattingConfigRef.current = formattingConfig;
  const eslintDebounceRef = useRef<number | null>(null);
  const eslintRunSeqRef = useRef(0);
  const openTabsRestoredRef = useRef(false);
  const recoverySaveTimersRef = useRef<Record<string, number>>({});
  const fileContentCacheRef = useRef<Record<string, CachedTextFile>>({});
  const inflightPrefetchRef = useRef<
    Record<string, Promise<TextFileContent | null> | undefined>
  >({});
  const pendingRevealRef = useRef<{ relPath: string; line: number; col: number } | null>(null);

  function showNotice(msg: string) {
    setStatusError(null);
    setStatusNotice(msg);
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current);
    }
    noticeTimerRef.current = window.setTimeout(function () {
      setStatusNotice(null);
      noticeTimerRef.current = null;
    }, 3200);
  }

  function showError(msg: string) {
    setStatusNotice(null);
    setStatusError(msg);
  }

  function getFilesApiBase(svc?: AppServiceDetails | null): string | null {
    var target = svc || serviceRef.current;
    var svcId = target ? target.id : props.serviceId;
    if (!svcId) return null;
    return "/ide/" + encodeURIComponent(svcId) + "/files";
  }

  function loadDirectory(dirRel: string, svcOverride?: AppServiceDetails): Promise<FileListResult | null> {
    var apiBase = getFilesApiBase(svcOverride);
    if (!apiBase) return Promise.resolve(null);

    setDirLoading(function (prev) {
      var next: Record<string, boolean> = {};
      var keys = Object.keys(prev);
      for (var i = 0; i < keys.length; i++) next[keys[i]] = prev[keys[i]];
      next[dirRel] = true;
      return next;
    });

    return api
      .get<ApiEnvelope<FileListResult>>(apiBase, { params: { path: dirRel } })
      .then(function (res) {
        var data = res && res.data ? res.data : null;
        if (data) {
          var entries = data.entries || [];
          if (data.displayRoot) {
            setDisplayRoot(data.displayRoot);
          }
          setDirEntries(function (prev) {
            var next: Record<string, FileManagerEntry[]> = {};
            var keys = Object.keys(prev);
            for (var i = 0; i < keys.length; i++) next[keys[i]] = prev[keys[i]];
            next[dirRel] = entries;
            return next;
          });
        }
        return data;
      })
      .catch(function (err) {
        if (!isAbortError(err)) {
          showError(err && err.message ? err.message : "Erro ao listar diretório.");
        }
        return null;
      })
      .then(function (data) {
        setDirLoading(function (prev) {
          var next: Record<string, boolean> = {};
          var keys = Object.keys(prev);
          for (var i = 0; i < keys.length; i++) next[keys[i]] = prev[keys[i]];
          next[dirRel] = false;
          return next;
        });
        return data;
      });
  }

  function fetchTextFileFast(
    relPath: string,
    svcOverride?: AppServiceDetails
  ): Promise<TextFileContent | null> {
    var apiBase = getFilesApiBase(svcOverride);
    if (!apiBase) return Promise.resolve(null);

    var existingReq = inflightPrefetchRef.current[relPath];
    if (existingReq) {
      return existingReq;
    }

    var req = api
      .get<ApiEnvelope<TextFileContent>>(apiBase + "/content", {
        params: { path: relPath },
      })
      .then(function (res) {
        delete inflightPrefetchRef.current[relPath];
        var payload = res && res.data ? res.data : null;
        if (payload) {
          fileContentCacheRef.current[relPath] = {
            content: payload.content,
            size: payload.size,
            displayPath: payload.displayPath,
            cachedAt: Date.now(),
          };
        }
        return payload;
      })
      .catch(function (err) {
        delete inflightPrefetchRef.current[relPath];
        throw err;
      });

    inflightPrefetchRef.current[relPath] = req;
    return req;
  }

  function prefetchTextFile(entry: FileManagerEntry) {
    if (entry.isDirectory || entry.kind !== "text") return;
    if (entry.size > 512 * 1024) return;
    var cached = fileContentCacheRef.current[entry.relativePath];
    if (cached && Date.now() - cached.cachedAt < 15000) return;
    if (inflightPrefetchRef.current[entry.relativePath]) return;

    fetchTextFileFast(entry.relativePath).catch(function () {
      // prefetch silencioso
    });
  }

  function scheduleRecoveryDraftSave(
    relPath: string,
    originalContent: string,
    draftContent: string
  ) {
    var svc = serviceRef.current;
    if (!svc || !relPath) return;
    var existingTimer = recoverySaveTimersRef.current[relPath];
    if (existingTimer !== undefined) {
      window.clearTimeout(existingTimer);
    }
    var wsId = svc.workspaceId;
    var svcId = svc.id;
    recoverySaveTimersRef.current[relPath] = window.setTimeout(function () {
      delete recoverySaveTimersRef.current[relPath];
      saveRecoveryDraft(wsId, svcId, relPath, originalContent, draftContent);
    }, 250);
  }

  function clearScheduledRecoveryTimer(relPath: string) {
    var existingTimer = recoverySaveTimersRef.current[relPath];
    if (existingTimer !== undefined) {
      window.clearTimeout(existingTimer);
      delete recoverySaveTimersRef.current[relPath];
    }
  }

  function handleApplyRecoveryDraft(relPath: string) {
    var svc = serviceRef.current;
    var tab = tabsRef.current.find(function (t) {
      return t.relativePath === relPath;
    });
    if (!tab || !tab.recoveryConflict) return;
    var draft = tab.recoveryConflict.draftContent;
    if (svc) {
      saveRecoveryDraft(svc.workspaceId, svc.id, relPath, tab.savedContent, draft);
    }
    setTabs(function (prev) {
      return prev.map(function (t) {
        if (t.relativePath !== relPath) return t;
        return {
          ...t,
          content: draft,
          recoveredFromCache: true,
          recoveryConflict: null,
        };
      });
    });
    setLayoutSignal(function (n) {
      return n + 1;
    });
    showNotice('Alterações em cache aplicadas em "' + tab.name + '". Salve com Ctrl+S se desejar manter.');
  }

  function handleDiscardRecoveryDraft(relPath: string) {
    var svc = serviceRef.current;
    var tab = tabsRef.current.find(function (t) {
      return t.relativePath === relPath;
    });
    clearScheduledRecoveryTimer(relPath);
    if (svc) {
      removeRecoveryEntry(svc.workspaceId, svc.id, relPath);
    }
    setTabs(function (prev) {
      return prev.map(function (t) {
        if (t.relativePath !== relPath) return t;
        return {
          ...t,
          recoveredFromCache: false,
          recoveryConflict: null,
        };
      });
    });
    setLayoutSignal(function (n) {
      return n + 1;
    });
    if (tab) {
      showNotice('Alterações em cache de "' + tab.name + '" descartadas.');
    }
  }

  function openFileEntry(
    entry: FileManagerEntry,
    svcOverride?: AppServiceDetails,
    revealPos?: { line: number; col: number },
    opts?: { activate?: boolean; fromSessionRestore?: boolean }
  ) {
    if (entry.isDirectory) return;

    var svcTarget = svcOverride || serviceRef.current;
    var apiBase = getFilesApiBase(svcOverride);
    if (!apiBase) return;

    var shouldActivate = !opts || opts.activate !== false;
    var fromSessionRestore = Boolean(opts && opts.fromSessionRestore);

    if (shouldActivate) {
      setSelectedTreePath(entry.relativePath);
      setSidebarOpenMobile(false);
      setImageZoomActual(false);
    }

    var existing = tabsRef.current.find(function (t) {
      return t.relativePath === entry.relativePath;
    });
    if (existing) {
      if (shouldActivate) {
        setActiveTabPath(existing.relativePath);
      }
      if (revealPos && monacoHandleRef.current) {
        window.setTimeout(function () {
          if (monacoHandleRef.current) {
            monacoHandleRef.current.revealPosition(revealPos.line, revealPos.col);
          }
        }, 20);
      }
      return;
    }

    var fileKind: Exclude<FilePreviewKind, "directory"> =
      entry.kind === "directory" ? detectKindByName(entry.name) : entry.kind;

    var cached =
      fileKind === "text" ? fileContentCacheRef.current[entry.relativePath] : undefined;
    var hasFreshCache = Boolean(cached && Date.now() - cached.cachedAt < 15000);

    var initialContent = hasFreshCache && cached ? cached.content : "";
    var initialSavedContent = initialContent;
    var initialRecovered = false;
    var initialConflict: IdeRecoveryConflict | null = null;

    if (fileKind === "text" && hasFreshCache && svcTarget) {
      var cacheEval = evaluateFileRecovery(
        svcTarget.workspaceId,
        svcTarget.id,
        entry.relativePath,
        initialSavedContent
      );
      if (cacheEval.status === "recovered") {
        initialContent = cacheEval.draftContent;
        initialRecovered = true;
      } else if (cacheEval.status === "conflict") {
        initialConflict = {
          draftContent: cacheEval.draftContent,
          originalHash: cacheEval.originalHash,
          currentHash: cacheEval.serverHash,
          updatedAt: cacheEval.updatedAt,
        };
      }
    }

    var newTab: IdeTab = {
      relativePath: entry.relativePath,
      displayPath: hasFreshCache && cached ? cached.displayPath : entry.displayPath,
      name: entry.name,
      kind: fileKind,
      size: hasFreshCache && cached ? cached.size : entry.size || 0,
      content: initialContent,
      savedContent: initialSavedContent,
      loading: fileKind === "text" && !hasFreshCache,
      saving: false,
      error: null,
      recoveredFromCache: initialRecovered,
      recoveryConflict: initialConflict,
    };

    if (revealPos) {
      pendingRevealRef.current = {
        relPath: entry.relativePath,
        line: revealPos.line,
        col: revealPos.col,
      };
    }

    setTabs(function (prev) {
      if (
        prev.some(function (t) {
          return t.relativePath === entry.relativePath;
        })
      ) {
        return prev;
      }
      return prev.concat([newTab]);
    });
    if (shouldActivate) {
      setActiveTabPath(entry.relativePath);
    }

    if (fileKind === "text" && hasFreshCache) {
      if (initialRecovered) {
        showNotice('Alterações locais de "' + entry.name + '" recuperadas do cache.');
      } else if (initialConflict) {
        setLayoutSignal(function (n) {
          return n + 1;
        });
        showNotice('Aviso: "' + entry.name + '" sofreu uma edição externa desde o último cache.');
      }
      if (revealPos && monacoHandleRef.current) {
        window.setTimeout(function () {
          if (monacoHandleRef.current) {
            monacoHandleRef.current.revealPosition(revealPos.line, revealPos.col);
          }
          pendingRevealRef.current = null;
        }, 30);
      }
      return;
    }

    if (fileKind === "text") {
      fetchTextFileFast(entry.relativePath, svcOverride)
        .then(function (payload) {
          var serverText = payload ? payload.content : "";
          var activeSvc = svcOverride || serviceRef.current;
          var nextContent = serverText;
          var isRecovered = false;
          var conflict: IdeRecoveryConflict | null = null;

          if (activeSvc) {
            var evalRes = evaluateFileRecovery(
              activeSvc.workspaceId,
              activeSvc.id,
              entry.relativePath,
              serverText
            );
            if (evalRes.status === "recovered") {
              nextContent = evalRes.draftContent;
              isRecovered = true;
            } else if (evalRes.status === "conflict") {
              conflict = {
                draftContent: evalRes.draftContent,
                originalHash: evalRes.originalHash,
                currentHash: evalRes.serverHash,
                updatedAt: evalRes.updatedAt,
              };
            }
          }

          setTabs(function (prev) {
            return prev.map(function (t) {
              if (t.relativePath !== entry.relativePath) return t;
              return {
                ...t,
                loading: false,
                content: nextContent,
                savedContent: serverText,
                size: payload ? payload.size : t.size,
                displayPath:
                  payload && payload.displayPath ? payload.displayPath : t.displayPath,
                error: null,
                recoveredFromCache: isRecovered,
                recoveryConflict: conflict,
              };
            });
          });

          if (isRecovered) {
            showNotice('Alterações locais de "' + entry.name + '" recuperadas do cache.');
          } else if (conflict) {
            setLayoutSignal(function (n) {
              return n + 1;
            });
            showNotice(
              'Aviso: "' + entry.name + '" sofreu uma edição externa desde o último cache.'
            );
          }

          var rev = pendingRevealRef.current;
          if (rev && rev.relPath === entry.relativePath) {
            var revLine = rev.line;
            var revCol = rev.col;
            pendingRevealRef.current = null;
            window.setTimeout(function () {
              if (monacoHandleRef.current) {
                monacoHandleRef.current.revealPosition(revLine, revCol);
              }
            }, 30);
          }
        })
        .catch(function (err) {
          if (isAbortError(err)) return;
          if (fromSessionRestore) {
            // Se o arquivo salvo na sessão anterior não existe mais, remove da lista silenciosamente
            var activeSvc = svcOverride || serviceRef.current;
            if (activeSvc) {
              removeRecoveryEntry(activeSvc.workspaceId, activeSvc.id, entry.relativePath);
            }
            setTabs(function (prev) {
              var nextTabs = prev.filter(function (t) {
                return t.relativePath !== entry.relativePath;
              });
              if (activeTabPathRef.current === entry.relativePath) {
                setActiveTabPath(nextTabs.length > 0 ? nextTabs[0].relativePath : null);
              }
              return nextTabs;
            });
            return;
          }
          setTabs(function (prev) {
            return prev.map(function (t) {
              if (t.relativePath !== entry.relativePath) return t;
              return {
                ...t,
                loading: false,
                error: err && err.message ? err.message : "Erro ao abrir arquivo.",
              };
            });
          });
        });
    }
  }

  function reloadTextTab(tab: IdeTab) {
    var apiBase = getFilesApiBase();
    if (!apiBase || tab.kind !== "text") return;
    clearScheduledRecoveryTimer(tab.relativePath);
    if (serviceRef.current) {
      removeRecoveryEntry(serviceRef.current.workspaceId, serviceRef.current.id, tab.relativePath);
    }
    setTabs(function (prev) {
      return prev.map(function (t) {
        return t.relativePath === tab.relativePath
          ? {
              ...t,
              loading: true,
              error: null,
              recoveredFromCache: false,
              recoveryConflict: null,
            }
          : t;
      });
    });

    api
      .get<ApiEnvelope<TextFileContent>>(apiBase + "/content", {
        params: { path: tab.relativePath },
      })
      .then(function (res) {
        var payload = res && res.data ? res.data : null;
        var text = payload ? payload.content : "";
        setTabs(function (prev) {
          return prev.map(function (t) {
            if (t.relativePath !== tab.relativePath) return t;
            return {
              ...t,
              loading: false,
              content: text,
              savedContent: text,
              error: null,
              recoveredFromCache: false,
              recoveryConflict: null,
            };
          });
        });
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setTabs(function (prev) {
          return prev.map(function (t) {
            if (t.relativePath !== tab.relativePath) return t;
            return {
              ...t,
              loading: false,
              error: err && err.message ? err.message : "Erro ao recarregar arquivo.",
            };
          });
        });
      });
  }

  function persistFormattingConfig(nextCfg: IdeFormattingConfig) {
    setFormattingConfig(nextCfg);
    formattingConfigRef.current = nextCfg;
    var svc = serviceRef.current;
    if (!svc) return;
    setFormattingSaving(true);
    setFormattingError(null);
    api
      .put<ApiEnvelope<{ config: IdeFormattingConfig }>>(
        "/ide/" + encodeURIComponent(svc.id) + "/formatting",
        { config: nextCfg }
      )
      .then(function (res) {
        if (res && res.data && res.data.config) {
          setFormattingConfig(res.data.config);
          formattingConfigRef.current = res.data.config;
        }
      })
      .catch(function (err) {
        if (!isAbortError(err)) {
          setFormattingError(
            err && err.message ? err.message : "Erro ao salvar configurações de formatação."
          );
        }
      })
      .then(function () {
        setFormattingSaving(false);
      });
  }

  function updatePrettierOption<K extends keyof IdeFormattingConfig["prettier"]>(
    key: K,
    value: IdeFormattingConfig["prettier"][K]
  ) {
    var cur = formattingConfigRef.current;
    var next: IdeFormattingConfig = {
      prettier: { ...cur.prettier, [key]: value },
      eslint: cur.eslint,
    };
    persistFormattingConfig(next);
  }

  function updateEslintOption<K extends keyof IdeFormattingConfig["eslint"]>(
    key: K,
    value: IdeFormattingConfig["eslint"][K]
  ) {
    var cur = formattingConfigRef.current;
    var next: IdeFormattingConfig = {
      prettier: cur.prettier,
      eslint: { ...cur.eslint, [key]: value },
    };
    persistFormattingConfig(next);
    if (key === "enabled" && !value) {
      setEslintDiagnosticsByPath({});
      setEslintWarning(null);
      if (monacoHandleRef.current) {
        monacoHandleRef.current.clearEslintMarkers();
      }
    }
  }

  function updateEslintRule<K extends keyof IdeFormattingConfig["eslint"]["rules"]>(
    key: K,
    value: IdeFormattingConfig["eslint"]["rules"][K]
  ) {
    var cur = formattingConfigRef.current;
    var next: IdeFormattingConfig = {
      prettier: cur.prettier,
      eslint: {
        ...cur.eslint,
        rules: { ...cur.eslint.rules, [key]: value },
      },
    };
    persistFormattingConfig(next);
  }

  function resetFormattingConfig() {
    persistFormattingConfig({
      prettier: { ...DEFAULT_IDE_FORMATTING_CONFIG.prettier },
      eslint: {
        ...DEFAULT_IDE_FORMATTING_CONFIG.eslint,
        rules: { ...DEFAULT_IDE_FORMATTING_CONFIG.eslint.rules },
      },
    });
    showNotice("Configurações de formatação restauradas para o padrão.");
  }

  function runEslintTool(
    relPath: string,
    displayPath: string,
    fileName: string,
    content: string,
    fix: boolean,
    silent?: boolean
  ): Promise<{
    diagnostics: IdeEslintMarkerInput[];
    fixedContent: string;
    changed: boolean;
  } | null> {
    var svc = serviceRef.current;
    var cfg = formattingConfigRef.current;
    if (!svc || !cfg.eslint.enabled || !isEslintSupportedFile(fileName)) {
      if (monacoHandleRef.current && displayPath) {
        monacoHandleRef.current.clearEslintMarkers(displayPath);
      }
      return Promise.resolve(null);
    }

    var seq = ++eslintRunSeqRef.current;
    if (!silent) {
      setEslintBusy(true);
      setFormattingError(null);
    }

    return api
      .post<
        ApiEnvelope<{
          ok: true;
          diagnostics: IdeEslintMarkerInput[];
          fixedContent: string;
          changed: boolean;
          unsupported?: boolean;
          warning?: string | null;
        }>
      >("/ide/" + encodeURIComponent(svc.id) + "/formatting", {
        action: fix ? "fix" : "lint",
        path: relPath,
        content: content,
        config: cfg,
      })
      .then(function (res) {
        var payload = res && res.data ? res.data : null;
        if (!payload) return null;
        var diags = Array.isArray(payload.diagnostics) ? payload.diagnostics : [];
        if (seq === eslintRunSeqRef.current || !silent) {
          setEslintWarning(payload.warning || null);
          setEslintDiagnosticsByPath(function (prev) {
            var next: Record<string, IdeEslintMarkerInput[]> = {};
            var ks = Object.keys(prev);
            for (var i = 0; i < ks.length; i++) next[ks[i]] = prev[ks[i]];
            next[relPath] = diags;
            return next;
          });
          if (monacoHandleRef.current) {
            monacoHandleRef.current.setEslintMarkers(displayPath, diags);
          }
        }
        return {
          diagnostics: diags,
          fixedContent:
            typeof payload.fixedContent === "string" ? payload.fixedContent : content,
          changed: Boolean(payload.changed),
        };
      })
      .catch(function (err) {
        if (!silent && !isAbortError(err)) {
          setFormattingError(
            err && err.message ? err.message : "Erro ao executar ESLint no container."
          );
        }
        return null;
      })
      .then(function (result) {
        if (!silent) setEslintBusy(false);
        return result;
      });
  }

  function runPrettierTool(
    relPath: string,
    fileName: string,
    content: string,
    silent?: boolean
  ): Promise<{ formatted: string; changed: boolean; unsupported?: boolean } | null> {
    var svc = serviceRef.current;
    var cfg = formattingConfigRef.current;
    if (!svc || !cfg.prettier.enabled || !isPrettierSupportedFile(fileName)) {
      return Promise.resolve(null);
    }
    if (!silent) {
      setFormattingBusy(true);
      setFormattingError(null);
    }

    return api
      .post<
        ApiEnvelope<{
          ok: true;
          formatted: string;
          changed: boolean;
          unsupported?: boolean;
          ignored?: boolean;
        }>
      >("/ide/" + encodeURIComponent(svc.id) + "/formatting", {
        action: "format",
        path: relPath,
        content: content,
        config: cfg,
      })
      .then(function (res) {
        var payload = res && res.data ? res.data : null;
        if (!payload) return null;
        return {
          formatted: typeof payload.formatted === "string" ? payload.formatted : content,
          changed: Boolean(payload.changed),
          unsupported: Boolean(payload.unsupported || payload.ignored),
        };
      })
      .catch(function (err) {
        if (!silent && !isAbortError(err)) {
          setFormattingError(
            err && err.message ? err.message : "Erro ao formatar com Prettier."
          );
        }
        return null;
      })
      .then(function (result) {
        if (!silent) setFormattingBusy(false);
        return result;
      });
  }

  function handleFormatActiveWithPrettier() {
    var currentPath = activeTabPathRef.current;
    if (!currentPath) return;
    var tab = tabsRef.current.find(function (t) {
      return t.relativePath === currentPath;
    });
    if (!tab || tab.kind !== "text" || tab.loading) return;
    if (!formattingConfigRef.current.prettier.enabled) {
      showError("Prettier está desativado na aba Formatações.");
      return;
    }
    if (!isPrettierSupportedFile(tab.name)) {
      showNotice('Prettier não possui parser para "' + tab.name + '".');
      return;
    }
    var targetRel = tab.relativePath;
    var targetName = tab.name;
    var targetSavedContent = tab.savedContent;
    runPrettierTool(targetRel, targetName, tab.content, false).then(function (res) {
      if (!res) return;
      if (res.unsupported) {
        showNotice('Arquivo "' + targetName + '" ignorado ou sem suporte no Prettier.');
        return;
      }
      if (res.changed) {
        scheduleRecoveryDraftSave(targetRel, targetSavedContent, res.formatted);
        setTabs(function (prev) {
          return prev.map(function (t) {
            return t.relativePath === targetRel ? { ...t, content: res.formatted } : t;
          });
        });
        showNotice('Arquivo "' + targetName + '" formatado com Prettier.');
      } else {
        showNotice('Arquivo "' + targetName + '" já está formatado.');
      }
    });
  }

  function handleRunEslintOnActive(fix: boolean) {
    var currentPath = activeTabPathRef.current;
    if (!currentPath) return;
    var tab = tabsRef.current.find(function (t) {
      return t.relativePath === currentPath;
    });
    if (!tab || tab.kind !== "text" || tab.loading) return;
    if (!formattingConfigRef.current.eslint.enabled) {
      showError("ESLint está desativado na aba Formatações.");
      return;
    }
    if (!isEslintSupportedFile(tab.name)) {
      showNotice('ESLint suporta apenas arquivos JS/JSX/TS/TSX ("' + tab.name + '").');
      return;
    }
    var targetRel = tab.relativePath;
    var targetName = tab.name;
    var targetSavedContent = tab.savedContent;
    runEslintTool(targetRel, tab.displayPath, targetName, tab.content, fix, false).then(
      function (res) {
        if (!res) return;
        if (fix && res.changed) {
          scheduleRecoveryDraftSave(targetRel, targetSavedContent, res.fixedContent);
          setTabs(function (prev) {
            return prev.map(function (t) {
              return t.relativePath === targetRel ? { ...t, content: res.fixedContent } : t;
            });
          });
          showNotice(
            'ESLint corrigiu "' +
              targetName +
              '" (' +
              res.diagnostics.length +
              " restante(s))."
          );
        } else {
          showNotice(
            'ESLint em "' +
              targetName +
              '": ' +
              res.diagnostics.length +
              " problema(s)."
          );
        }
      }
    );
  }

  function handleMonacoFormatDocument(
    targetDisplayPath: string,
    _language: string,
    content: string
  ): Promise<string | null> {
    if (!formattingConfigRef.current.prettier.enabled) {
      return Promise.resolve(null);
    }
    var tab = tabsRef.current.find(function (t) {
      return t.displayPath === targetDisplayPath;
    });
    var relPath = tab
      ? tab.relativePath
      : normalizeInitialRelativePath(targetDisplayPath, displayRoot, "");
    var fileName = tab ? tab.name : getBaseName(relPath);
    if (!relPath || !isPrettierSupportedFile(fileName)) {
      return Promise.resolve(null);
    }
    return runPrettierTool(relPath, fileName, content, false).then(function (res) {
      if (!res || res.unsupported) return null;
      return res.formatted;
    });
  }

  function saveActiveTab() {
    var currentPath = activeTabPathRef.current;
    if (!currentPath) return;
    var targetSavePath: string = currentPath;
    var tab = tabsRef.current.find(function (t) {
      return t.relativePath === targetSavePath;
    });
    if (!tab || tab.kind !== "text" || tab.loading || tab.saving) return;

    var apiBase = getFilesApiBase();
    if (!apiBase) return;

    var savedTabName = tab.name;
    var savedDisplayPath = tab.displayPath;
    var savedLang = detectMonacoLanguage(tab.name);
    var initialContent = tab.content;
    var cfg = formattingConfigRef.current;

    setTabs(function (prev) {
      return prev.map(function (t) {
        return t.relativePath === targetSavePath ? { ...t, saving: true } : t;
      });
    });

    // Pipeline ao salvar: ESLint Auto-Fix (opcional) -> Prettier Format (opcional) -> Salvar
    var pipeline: Promise<{ content: string; autoApplied: string[] }> = Promise.resolve({
      content: initialContent,
      autoApplied: [],
    });

    if (cfg.eslint.enabled && cfg.eslint.fixOnSave && isEslintSupportedFile(savedTabName)) {
      pipeline = pipeline.then(function (state) {
        return runEslintTool(
          targetSavePath,
          savedDisplayPath,
          savedTabName,
          state.content,
          true,
          true
        ).then(function (res) {
          if (res && res.changed) {
            return {
              content: res.fixedContent,
              autoApplied: state.autoApplied.concat(["ESLint"]),
            };
          }
          return state;
        });
      });
    }

    if (
      cfg.prettier.enabled &&
      cfg.prettier.formatOnSave &&
      isPrettierSupportedFile(savedTabName)
    ) {
      pipeline = pipeline.then(function (state) {
        return runPrettierTool(targetSavePath, savedTabName, state.content, true).then(
          function (res) {
            if (res && !res.unsupported && res.changed) {
              return {
                content: res.formatted,
                autoApplied: state.autoApplied.concat(["Prettier"]),
              };
            }
            return state;
          }
        );
      });
    }

    pipeline
      .then(function (finalState) {
        var contentToSave = finalState.content;
        var appliedLabel =
          finalState.autoApplied.length > 0
            ? " (" + finalState.autoApplied.join(" + ") + ")"
            : "";

        return api
          .put(apiBase + "/content", {
            path: targetSavePath,
            content: contentToSave,
          })
          .then(function () {
            fileContentCacheRef.current[targetSavePath] = {
              content: contentToSave,
              size: contentToSave.length,
              displayPath: savedDisplayPath,
              cachedAt: Date.now(),
            };
            clearScheduledRecoveryTimer(targetSavePath);
            if (serviceRef.current) {
              removeRecoveryEntry(
                serviceRef.current.workspaceId,
                serviceRef.current.id,
                targetSavePath
              );
            }
            if (monacoHandleRef.current) {
              monacoHandleRef.current.notifySaved(savedDisplayPath, savedLang, contentToSave);
            }
            setTabs(function (prev) {
              return prev.map(function (t) {
                if (t.relativePath !== targetSavePath) return t;
                return {
                  ...t,
                  saving: false,
                  content: contentToSave,
                  savedContent: contentToSave,
                  recoveredFromCache: false,
                  recoveryConflict: null,
                };
              });
            });
            showNotice('Arquivo "' + savedTabName + '" salvo' + appliedLabel + ".");

            // Atualiza diagnósticos ESLint após o save caso o código tenha sido formatado
            if (
              formattingConfigRef.current.eslint.enabled &&
              isEslintSupportedFile(savedTabName)
            ) {
              runEslintTool(
                targetSavePath,
                savedDisplayPath,
                savedTabName,
                contentToSave,
                false,
                true
              );
            }
          });
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setTabs(function (prev) {
          return prev.map(function (t) {
            return t.relativePath === targetSavePath ? { ...t, saving: false } : t;
          });
        });
        showError(err && err.message ? err.message : "Erro ao salvar arquivo.");
      });
  }

  function closeTab(relPath: string, event?: React.MouseEvent) {
    if (event) {
      event.stopPropagation();
    }
    clearScheduledRecoveryTimer(relPath);
    if (serviceRef.current) {
      removeRecoveryEntry(serviceRef.current.workspaceId, serviceRef.current.id, relPath);
    }
    var closing = tabsRef.current.find(function (t) {
      return t.relativePath === relPath;
    });
    if (closing && closing.kind === "text" && monacoHandleRef.current) {
      monacoHandleRef.current.closeFileModel(
        closing.displayPath,
        detectMonacoLanguage(closing.name)
      );
    }
    setTabs(function (prev) {
      var idx = -1;
      for (var i = 0; i < prev.length; i++) {
        if (prev[i].relativePath === relPath) {
          idx = i;
          break;
        }
      }
      var nextTabs = prev.filter(function (t) {
        return t.relativePath !== relPath;
      });
      if (activeTabPathRef.current === relPath) {
        if (nextTabs.length === 0) {
          setActiveTabPath(null);
        } else {
          var nextIdx = idx >= nextTabs.length ? nextTabs.length - 1 : idx;
          setActiveTabPath(nextTabs[nextIdx].relativePath);
        }
      }
      return nextTabs;
    });
  }

  // Carregamento inicial do serviço na pasta definida pela query ?path= (+ ?file= e cache de abas abertas)
  useEffect(
    function () {
      var cancelled = false;
      openTabsRestoredRef.current = false;
      setBootLoading(true);
      setBootError(null);

      // Pré-carrega o Monaco Editor em paralelo com a API para abertura instantânea
      preloadMonacoAmd().catch(function () {
        // erro será tratado no componente MonacoEditor se necessário
      });

      var queryPath = parseQueryParam("path");

      api
        .get<ApiEnvelope<IdeServiceContext>>(
          "/ide/" + encodeURIComponent(props.serviceId),
          queryPath ? { params: { path: queryPath } } : undefined
        )
        .then(function (res) {
          if (cancelled) return;
          var svc = res && res.data ? res.data : null;
          if (!svc) {
            setBootError("Serviço não encontrado.");
            setBootLoading(false);
            return;
          }
          var loadedSvc: IdeServiceContext = svc;
          setService(loadedSvc);
          serviceRef.current = loadedSvc;

          var rootPath =
            (loadedSvc.idePath && loadedSvc.idePath.displayRoot) ||
            loadedSvc.containerWorkDir ||
            "/home/container";
          var initialBaseRel =
            loadedSvc.idePath && loadedSvc.idePath.relativePath
              ? loadedSvc.idePath.relativePath
              : "";
          var initialFolderDisp =
            (loadedSvc.idePath && loadedSvc.idePath.containerPath) || rootPath;
          var autoOpenFromPath =
            loadedSvc.idePath && loadedSvc.idePath.autoOpenFile
              ? loadedSvc.idePath.autoOpenFile
              : null;

          setDisplayRoot(rootPath);
          setBaseRelativePath(initialBaseRel);
          setOpenedFolderDisplay(initialFolderDisp);
          setLspServers(Array.isArray(loadedSvc.lspServers) ? loadedSvc.lspServers : []);
          setLspCatalog(Array.isArray(loadedSvc.lspCatalog) ? loadedSvc.lspCatalog : []);
          setInstalledThemeExts(
            Array.isArray(loadedSvc.installedThemes) ? loadedSvc.installedThemes : []
          );
          if (loadedSvc.formattingConfig) {
            setFormattingConfig(loadedSvc.formattingConfig);
            formattingConfigRef.current = loadedSvc.formattingConfig;
          }
          document.title = loadedSvc.name + " — Starlight IDE";

          // Usa initialEntries direto do /api/ide/:serviceId (evita 2º round-trip!)
          var rootPromise: Promise<FileListResult | null>;
          if (Array.isArray(loadedSvc.initialEntries)) {
            var initialList = loadedSvc.initialEntries;
            setDirEntries(function (prev) {
              var next: Record<string, FileManagerEntry[]> = {};
              var ks = Object.keys(prev);
              for (var i = 0; i < ks.length; i++) next[ks[i]] = prev[ks[i]];
              next[initialBaseRel] = initialList;
              return next;
            });
            rootPromise = Promise.resolve({
              serviceId: loadedSvc.id,
              serviceName: loadedSvc.name,
              displayRoot: rootPath,
              currentRelativePath: initialBaseRel,
              currentDisplayPath: initialFolderDisp,
              entries: initialList,
            });
          } else {
            rootPromise = loadDirectory(initialBaseRel, loadedSvc);
          }

          setBootLoading(false);

          return rootPromise.then(function (rootResult) {
            if (cancelled) return;
            var actualRoot =
              rootResult && rootResult.displayRoot ? rootResult.displayRoot : rootPath;
            var queryFile = parseQueryParam("file");
            var relTarget = queryFile
              ? normalizeInitialRelativePath(queryFile, actualRoot, initialBaseRel)
              : autoOpenFromPath || "";

            // Recupera lista de arquivos abertos da sessão anterior no localStorage (workspace + serviço)
            var cachedSession = loadOpenTabsCache(loadedSvc.workspaceId, loadedSvc.id);
            var rootEntries =
              rootResult && Array.isArray(rootResult.entries) ? rootResult.entries : [];

            for (var ci = 0; ci < cachedSession.files.length; ci++) {
              var cachedRef = cachedSession.files[ci];
              if (relTarget && cachedRef.relativePath === relTarget) {
                continue;
              }
              var matchedRoot: FileManagerEntry | null = null;
              for (var reIdx = 0; reIdx < rootEntries.length; reIdx++) {
                if (rootEntries[reIdx].relativePath === cachedRef.relativePath) {
                  matchedRoot = rootEntries[reIdx];
                  break;
                }
              }
              var restoreEntry: FileManagerEntry = matchedRoot || {
                name: cachedRef.name,
                relativePath: cachedRef.relativePath,
                displayPath: actualRoot.replace(/\/+$/, "") + "/" + cachedRef.relativePath,
                isDirectory: false,
                size: 0,
                mtimeMs: Date.now(),
                kind: cachedRef.kind,
              };
              if (!restoreEntry.isDirectory) {
                openFileEntry(restoreEntry, loadedSvc, undefined, {
                  activate: !relTarget && cachedSession.activePath === cachedRef.relativePath,
                  fromSessionRestore: true,
                });
              }
            }

            if (!relTarget) {
              if (cachedSession.activePath) {
                setActiveTabPath(cachedSession.activePath);
                setSelectedTreePath(cachedSession.activePath);
              }
              openTabsRestoredRef.current = true;
              return;
            }

            // Expande e carrega os diretórios intermediários entre a pasta aberta e o arquivo
            var parentDirs: string[] = [];
            var insideBase =
              !initialBaseRel ||
              relTarget.indexOf(initialBaseRel + "/") === 0;
            if (insideBase) {
              var subPath = initialBaseRel
                ? relTarget.slice(initialBaseRel.length + 1)
                : relTarget;
              var segments = subPath.split("/").filter(Boolean);
              var acc = initialBaseRel;
              for (var i = 0; i < segments.length - 1; i++) {
                acc = acc ? acc + "/" + segments[i] : segments[i];
                parentDirs.push(acc);
              }
            }

            if (parentDirs.length > 0) {
              setExpandedDirs(function (prev) {
                var next: Record<string, boolean> = {};
                var ks = Object.keys(prev);
                for (var j = 0; j < ks.length; j++) next[ks[j]] = prev[ks[j]];
                for (var k = 0; k < parentDirs.length; k++) next[parentDirs[k]] = true;
                return next;
              });
            }

            var chain: Promise<FileListResult | null> = Promise.resolve(rootResult);
            for (var p = 0; p < parentDirs.length; p++) {
              (function (dirToLoad) {
                chain = chain.then(function () {
                  return loadDirectory(dirToLoad, loadedSvc);
                });
              })(parentDirs[p]);
            }

            chain.then(function (lastDirResult) {
              if (cancelled) return;
              var found: FileManagerEntry | null = null;
              if (lastDirResult && lastDirResult.entries) {
                for (var m = 0; m < lastDirResult.entries.length; m++) {
                  if (lastDirResult.entries[m].relativePath === relTarget) {
                    found = lastDirResult.entries[m];
                    break;
                  }
                }
              }
              if (found) {
                if (!found.isDirectory) {
                  openFileEntry(found, loadedSvc);
                }
              } else {
                var fileName = getBaseName(relTarget);
                openFileEntry(
                  {
                    name: fileName,
                    relativePath: relTarget,
                    displayPath: actualRoot.replace(/\/+$/, "") + "/" + relTarget,
                    isDirectory: false,
                    size: 0,
                    mtimeMs: Date.now(),
                    kind: detectKindByName(fileName),
                  },
                  loadedSvc
                );
              }
              openTabsRestoredRef.current = true;
            });
          });
        })
        .catch(function (err) {
          if (cancelled || isAbortError(err)) return;
          setBootError(
            err && err.message ? err.message : "Erro ao carregar dados da IDE."
          );
          setBootLoading(false);
        });

      return function () {
        cancelled = true;
      };
    },
    [props.serviceId]
  );

  // Persiste apenas a lista de arquivos abertos no localStorage por workspace + serviço
  useEffect(
    function () {
      if (!service || !openTabsRestoredRef.current) return;
      var refs = tabs.map(function (t) {
        return {
          relativePath: t.relativePath,
          name: t.name,
          kind: t.kind,
        };
      });
      saveOpenTabsCache(service.workspaceId, service.id, refs, activeTabPath);
    },
    [service, tabs, activeTabPath]
  );

  // Garante flush síncrono das abas abertas e edições em rascunho antes de recarregar/fechar a página
  useEffect(function () {
    function handleBeforeUnload() {
      var svc = serviceRef.current;
      if (!svc) return;
      var currentTabs = tabsRef.current;
      if (openTabsRestoredRef.current) {
        saveOpenTabsCache(
          svc.workspaceId,
          svc.id,
          currentTabs.map(function (t) {
            return { relativePath: t.relativePath, name: t.name, kind: t.kind };
          }),
          activeTabPathRef.current
        );
      }
      for (var i = 0; i < currentTabs.length; i++) {
        var tab = currentTabs[i];
        if (tab.kind === "text" && !tab.loading && !tab.error && !tab.recoveryConflict) {
          if (tab.content !== tab.savedContent) {
            saveRecoveryDraft(
              svc.workspaceId,
              svc.id,
              tab.relativePath,
              tab.savedContent,
              tab.content
            );
          }
        }
      }
    }

    window.addEventListener("beforeunload", handleBeforeUnload);
    return function () {
      window.removeEventListener("beforeunload", handleBeforeUnload);
      var timerKeys = Object.keys(recoverySaveTimersRef.current);
      for (var ti = 0; ti < timerKeys.length; ti++) {
        window.clearTimeout(recoverySaveTimersRef.current[timerKeys[ti]]);
      }
      recoverySaveTimersRef.current = {};
    };
  }, []);

  // Conexão WebSocket silenciosa de presença da IDE (/ws/ide/:serviceId/session)
  // Mantém LSPs e container vivos enquanto o editor estiver conectado, sem polling HTTP de ping.
  // O servidor só inicia a contagem de 5 minutos offline quando TODAS as conexões WebSocket caírem.
  useEffect(
    function () {
      if (!service) return;
      var sid = service.id;
      var disposed = false;
      var ws: WebSocket | null = null;
      var reconnectTimer: number | null = null;
      var reconnectAttempts = 0;

      function clearTimer() {
        if (reconnectTimer !== null) {
          window.clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
      }

      function scheduleReconnect() {
        if (disposed || reconnectTimer !== null) return;
        var delay = Math.min(15000, 1500 * Math.pow(2, Math.min(reconnectAttempts, 4)));
        reconnectAttempts++;
        reconnectTimer = window.setTimeout(function () {
          reconnectTimer = null;
          connectSessionWs();
        }, delay);
      }

      function connectSessionWs() {
        if (disposed) return;
        if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
          return;
        }
        var proto = window.location.protocol === "https:" ? "wss:" : "ws:";
        var url =
          proto +
          "//" +
          window.location.host +
          "/ws/ide/" +
          encodeURIComponent(sid) +
          "/session";
        try {
          ws = new WebSocket(url);
        } catch (_e) {
          scheduleReconnect();
          return;
        }
        ws.onopen = function () {
          if (disposed) {
            try {
              ws?.close();
            } catch (_e) {
              // ignora
            }
            return;
          }
          reconnectAttempts = 0;
        };
        ws.onclose = function () {
          ws = null;
          if (!disposed) {
            scheduleReconnect();
          }
        };
        ws.onerror = function () {
          // onclose fará o agendamento da reconexão
        };
      }

      function handleOnline() {
        if (disposed) return;
        clearTimer();
        reconnectAttempts = 0;
        connectSessionWs();
      }

      connectSessionWs();
      window.addEventListener("online", handleOnline);

      return function () {
        disposed = true;
        clearTimer();
        window.removeEventListener("online", handleOnline);
        if (ws) {
          try {
            ws.close(1000, "IDE fechada");
          } catch (_e) {
            // ignora
          }
          ws = null;
        }
      };
    },
    [service ? service.id : null]
  );

  // Fechar menu de contexto ao clicar fora, redimensionar ou apertar Escape; Ctrl+S e Ctrl+` globais
  useEffect(function () {
    function handleWindowClick() {
      setContextMenu(null);
    }
    function handleWindowKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        setContextMenu(null);
        setModal(null);
        return;
      }
      if ((e.ctrlKey || e.metaKey) && (e.key === "s" || e.key === "S")) {
        e.preventDefault();
        saveActiveTab();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && (e.key === "`" || e.key === "'")) {
        e.preventDefault();
        toggleTerminalPanel();
      }
    }
    function handleWindowResize() {
      setContextMenu(null);
    }

    window.addEventListener("click", handleWindowClick);
    window.addEventListener("keydown", handleWindowKeyDown);
    window.addEventListener("resize", handleWindowResize);
    return function () {
      window.removeEventListener("click", handleWindowClick);
      window.removeEventListener("keydown", handleWindowKeyDown);
      window.removeEventListener("resize", handleWindowResize);
    };
  }, []);

  function openContextMenuAt(clientX: number, clientY: number, entry: FileManagerEntry | null) {
    var menuWidth = 210;
    var menuHeight = entry ? (entry.isDirectory ? 290 : 210) : 140;
    var winW = window.innerWidth || 1024;
    var winH = window.innerHeight || 768;
    var x = clientX;
    var y = clientY;
    if (x + menuWidth > winW - 8) {
      x = Math.max(8, winW - menuWidth - 8);
    }
    if (y + menuHeight > winH - 8) {
      y = Math.max(8, winH - menuHeight - 8);
    }
    if (entry) {
      setSelectedTreePath(entry.relativePath);
    }
    setContextMenu({ x: x, y: y, entry: entry });
  }

  function handleItemContextMenu(e: React.MouseEvent, entry: FileManagerEntry | null) {
    e.preventDefault();
    e.stopPropagation();
    openContextMenuAt(e.clientX, e.clientY, entry);
  }

  function clearLongPressTimer() {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    longPressStartRef.current = null;
  }

  function handleItemTouchStart(e: React.TouchEvent, entry: FileManagerEntry | null) {
    // Clique longo ativo apenas quando não for PC / Chromebook
    if (!longPressEnabledRef.current) return;
    if (!e.touches || e.touches.length !== 1) return;

    e.stopPropagation();
    clearLongPressTimer();
    longPressTriggeredRef.current = false;

    var touch = e.touches[0];
    var startX = touch.clientX;
    var startY = touch.clientY;
    longPressStartRef.current = { x: startX, y: startY };

    longPressTimerRef.current = window.setTimeout(function () {
      longPressTriggeredRef.current = true;
      longPressTimerRef.current = null;
      openContextMenuAt(startX, startY, entry);
    }, 550);
  }

  function handleItemTouchMove(e: React.TouchEvent) {
    if (!longPressStartRef.current || !e.touches || e.touches.length !== 1) return;
    var touch = e.touches[0];
    var dx = Math.abs(touch.clientX - longPressStartRef.current.x);
    var dy = Math.abs(touch.clientY - longPressStartRef.current.y);
    if (dx > 10 || dy > 10) {
      clearLongPressTimer();
    }
  }

  function handleItemTouchEnd() {
    clearLongPressTimer();
  }

  function toggleDirectory(entry: FileManagerEntry) {
    var rel = entry.relativePath;
    setSelectedTreePath(rel);
    var currentlyOpen = Boolean(expandedDirs[rel]);
    setExpandedDirs(function (prev) {
      var next: Record<string, boolean> = {};
      var ks = Object.keys(prev);
      for (var i = 0; i < ks.length; i++) next[ks[i]] = prev[ks[i]];
      next[rel] = !currentlyOpen;
      return next;
    });
    if (!currentlyOpen && !dirEntries[rel]) {
      loadDirectory(rel);
    }
  }

  function handleTreeRowClick(entry: FileManagerEntry) {
    if (longPressTriggeredRef.current) {
      longPressTriggeredRef.current = false;
      return;
    }
    setContextMenu(null);
    if (entry.isDirectory) {
      toggleDirectory(entry);
    } else {
      openFileEntry(entry);
    }
  }

  function refreshAllLoadedDirectories() {
    fileContentCacheRef.current = {};
    loadDirectory(baseRelativePath);
    var loadedKeys = Object.keys(expandedDirs);
    for (var i = 0; i < loadedKeys.length; i++) {
      if (expandedDirs[loadedKeys[i]]) {
        loadDirectory(loadedKeys[i]);
      }
    }
  }

  function openCreateModal(type: "touch" | "mkdir", targetDir: string) {
    setContextMenu(null);
    setModal({
      type: type,
      targetDir: targetDir,
      targetEntry: null,
      value: "",
      busy: false,
      error: null,
    });
  }

  function openRenameModal(entry: FileManagerEntry) {
    setContextMenu(null);
    setModal({
      type: "rename",
      targetDir: getParentRelativePath(entry.relativePath),
      targetEntry: entry,
      value: entry.name,
      busy: false,
      error: null,
    });
  }

  function openDeleteModal(entry: FileManagerEntry) {
    setContextMenu(null);
    setModal({
      type: "delete",
      targetDir: getParentRelativePath(entry.relativePath),
      targetEntry: entry,
      value: entry.name,
      busy: false,
      error: null,
    });
  }

  function handleClipboardAction(mode: "copy" | "cut", entry: FileManagerEntry) {
    setContextMenu(null);
    setClipboard({
      mode: mode,
      paths: [entry.relativePath],
      label: entry.name,
    });
    showNotice(
      (mode === "copy" ? "Copiado: " : "Recortado: ") + entry.name
    );
  }

  function handlePasteInto(destinationDir: string) {
    setContextMenu(null);
    if (!clipboard || clipboard.paths.length === 0) return;
    var apiBase = getFilesApiBase();
    if (!apiBase) return;

    var action = clipboard.mode === "copy" ? "copy" : "move";
    api
      .post<ApiEnvelope<{ message: string }>>(apiBase + "/action", {
        action: action,
        paths: clipboard.paths,
        destination: destinationDir,
      })
      .then(function (res) {
        if (clipboard.mode === "cut") {
          setClipboard(null);
        }
        showNotice(res && res.data ? res.data.message : "Colado com sucesso.");
        refreshAllLoadedDirectories();
      })
      .catch(function (err) {
        if (!isAbortError(err)) {
          showError(err && err.message ? err.message : "Erro ao colar.");
        }
      });
  }

  function handleDownloadEntry(entry: FileManagerEntry) {
    setContextMenu(null);
    var apiBase = getFilesApiBase();
    if (!apiBase) return;
    var url =
      "/api" +
      apiBase +
      "/download?paths=" +
      encodeURIComponent(JSON.stringify([entry.relativePath]));
    window.location.href = url;
  }

  function handleModalSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!modal || modal.busy) return;
    var apiBase = getFilesApiBase();
    if (!apiBase) return;

    var trimmed = modal.value.trim();
    if (modal.type !== "delete" && !trimmed) {
      setModal({ ...modal, error: "Informe um nome válido." });
      return;
    }

    setModal({ ...modal, busy: true, error: null });

    var body: Record<string, unknown> = { action: modal.type };
    if (modal.type === "touch" || modal.type === "mkdir") {
      body.path = modal.targetDir;
      body.name = trimmed;
    } else if (modal.type === "rename" && modal.targetEntry) {
      body.path = modal.targetEntry.relativePath;
      body.name = trimmed;
    } else if (modal.type === "delete" && modal.targetEntry) {
      body.paths = [modal.targetEntry.relativePath];
    }

    var currentModal = modal;

    api
      .post<ApiEnvelope<{ message: string }>>(apiBase + "/action", body)
      .then(function (res) {
        setModal(null);
        showNotice(res && res.data ? res.data.message : "Operação concluída.");

        // Se renomeou ou excluiu, atualiza/fecha abas afetadas e limpa cache/modelos Monaco
        if (currentModal.type === "delete" && currentModal.targetEntry) {
          var removedPath = currentModal.targetEntry.relativePath;
          delete fileContentCacheRef.current[removedPath];
          clearScheduledRecoveryTimer(removedPath);
          if (serviceRef.current) {
            removeRecoveryPrefix(
              serviceRef.current.workspaceId,
              serviceRef.current.id,
              removedPath
            );
          }
          for (var di = 0; di < tabsRef.current.length; di++) {
            var dt = tabsRef.current[di];
            if (
              dt.relativePath === removedPath ||
              dt.relativePath.indexOf(removedPath + "/") === 0
            ) {
              delete fileContentCacheRef.current[dt.relativePath];
              if (dt.kind === "text" && monacoHandleRef.current) {
                monacoHandleRef.current.closeFileModel(
                  dt.displayPath,
                  detectMonacoLanguage(dt.name)
                );
              }
            }
          }
          setTabs(function (prev) {
            return prev.filter(function (t) {
              return (
                t.relativePath !== removedPath &&
                t.relativePath.indexOf(removedPath + "/") !== 0
              );
            });
          });
          if (
            activeTabPathRef.current === removedPath ||
            (activeTabPathRef.current &&
              activeTabPathRef.current.indexOf(removedPath + "/") === 0)
          ) {
            setActiveTabPath(null);
          }
        } else if (currentModal.type === "rename" && currentModal.targetEntry) {
          var oldPath = currentModal.targetEntry.relativePath;
          delete fileContentCacheRef.current[oldPath];
          for (var ri = 0; ri < tabsRef.current.length; ri++) {
            var rt = tabsRef.current[ri];
            if (
              rt.relativePath === oldPath ||
              rt.relativePath.indexOf(oldPath + "/") === 0
            ) {
              delete fileContentCacheRef.current[rt.relativePath];
              if (rt.kind === "text" && monacoHandleRef.current) {
                monacoHandleRef.current.closeFileModel(
                  rt.displayPath,
                  detectMonacoLanguage(rt.name)
                );
              }
            }
          }
          var parentDir = getParentRelativePath(oldPath);
          var newRelPath = parentDir ? parentDir + "/" + trimmed : trimmed;
          var newDispPath =
            displayRoot.replace(/\/+$/, "") + "/" + newRelPath;
          clearScheduledRecoveryTimer(oldPath);
          if (serviceRef.current) {
            renameRecoveryPrefix(
              serviceRef.current.workspaceId,
              serviceRef.current.id,
              oldPath,
              newRelPath
            );
          }

          setTabs(function (prev) {
            return prev.map(function (t) {
              if (t.relativePath === oldPath) {
                return {
                  ...t,
                  relativePath: newRelPath,
                  displayPath: newDispPath,
                  name: trimmed,
                };
              }
              if (t.relativePath.indexOf(oldPath + "/") === 0) {
                var suffix = t.relativePath.slice(oldPath.length);
                var updatedRel = newRelPath + suffix;
                return {
                  ...t,
                  relativePath: updatedRel,
                  displayPath: displayRoot.replace(/\/+$/, "") + "/" + updatedRel,
                };
              }
              return t;
            });
          });
          if (activeTabPathRef.current === oldPath) {
            setActiveTabPath(newRelPath);
          }
        }

        // Expande pasta alvo se criou dentro dela
        if (
          (currentModal.type === "touch" || currentModal.type === "mkdir") &&
          currentModal.targetDir
        ) {
          setExpandedDirs(function (prev) {
            var next: Record<string, boolean> = {};
            var ks = Object.keys(prev);
            for (var i = 0; i < ks.length; i++) next[ks[i]] = prev[ks[i]];
            next[currentModal.targetDir] = true;
            return next;
          });
        }

        loadDirectory(currentModal.targetDir).then(function (listData) {
          // Se criou arquivo novo, abre automaticamente no editor
          if (currentModal.type === "touch" && listData && listData.entries) {
            var createdRel = currentModal.targetDir
              ? currentModal.targetDir + "/" + trimmed
              : trimmed;
            for (var i = 0; i < listData.entries.length; i++) {
              if (listData.entries[i].relativePath === createdRel) {
                openFileEntry(listData.entries[i]);
                break;
              }
            }
          }
        });
        if (currentModal.targetDir !== baseRelativePath) {
          loadDirectory(baseRelativePath);
        }
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setModal(function (prev) {
          return prev
            ? {
                ...prev,
                busy: false,
                error: err && err.message ? err.message : "Erro na operação.",
              }
            : null;
        });
      });
  }

  function renderTreeBranch(dirRel: string, depth: number): React.ReactNode {
    var items = dirEntries[dirRel] || [];
    var isLoading = Boolean(dirLoading[dirRel]);

    if (isLoading && items.length === 0) {
      return (
        <div
          className="ide-tree-empty"
          style={{ paddingLeft: 14 + depth * 14 + "px" }}
        >
          Carregando...
        </div>
      );
    }

    if (items.length === 0) {
      return (
        <div
          className="ide-tree-empty"
          style={{ paddingLeft: 14 + depth * 14 + "px" }}
        >
          Pasta vazia
        </div>
      );
    }

    return items.map(function (entry) {
      var isOpen = Boolean(expandedDirs[entry.relativePath]);
      var isSelected =
        selectedTreePath === entry.relativePath ||
        activeTabPath === entry.relativePath;
      var isCutTarget =
        clipboard &&
        clipboard.mode === "cut" &&
        clipboard.paths.indexOf(entry.relativePath) !== -1;

      return (
        <div key={entry.relativePath}>
          <div
            className={
              "ide-tree-row" +
              (isSelected ? " is-selected" : "") +
              (isCutTarget ? " is-cut" : "")
            }
            style={{ paddingLeft: 10 + depth * 14 + "px" }}
            title={entry.displayPath}
            onMouseEnter={function () {
              prefetchTextFile(entry);
            }}
            onClick={function () {
              handleTreeRowClick(entry);
            }}
            onContextMenu={function (e) {
              handleItemContextMenu(e, entry);
            }}
            onTouchStart={function (e) {
              handleItemTouchStart(e, entry);
            }}
            onTouchMove={handleItemTouchMove}
            onTouchEnd={handleItemTouchEnd}
            onTouchCancel={handleItemTouchEnd}
          >
            <span className="ide-tree-chevron">
              {entry.isDirectory ? (isOpen ? "▾" : "▸") : ""}
            </span>
            <IdeEntryIcon kind={entry.kind} open={isOpen} />
            <span className="ide-tree-name">{entry.name}</span>
          </div>
          {entry.isDirectory && isOpen
            ? renderTreeBranch(entry.relativePath, depth + 1)
            : null}
        </div>
      );
    });
  }

  function createNewTerminalTab() {
    var nextId = nextTerminalIdRef.current++;
    var newTerm: IdeTerminalTab = {
      id: nextId,
      title: "shell " + nextId,
      status: "connecting",
      reconnectNonce: 0,
    };
    setTerminalTabs(function (prev) {
      return prev.concat([newTerm]);
    });
    setActiveTerminalId(nextId);
    setTerminalOpen(true);
    setLayoutSignal(function (n) {
      return n + 1;
    });
  }

  function toggleTerminalPanel() {
    setTerminalOpen(function (wasOpen) {
      var nextOpen = !wasOpen;
      if (nextOpen) {
        setTerminalTabs(function (prev) {
          if (prev.length > 0) return prev;
          var nextId = nextTerminalIdRef.current++;
          setActiveTerminalId(nextId);
          return [
            {
              id: nextId,
              title: "shell " + nextId,
              status: "connecting",
              reconnectNonce: 0,
            },
          ];
        });
      }
      return nextOpen;
    });
    setLayoutSignal(function (n) {
      return n + 1;
    });
  }

  function closeTerminalTab(termId: number, e?: React.MouseEvent) {
    if (e) e.stopPropagation();
    setTerminalTabs(function (prev) {
      var next = prev.filter(function (t) {
        return t.id !== termId;
      });
      if (next.length === 0) {
        setActiveTerminalId(null);
        setTerminalOpen(false);
      } else if (activeTerminalId === termId) {
        setActiveTerminalId(next[next.length - 1].id);
      }
      return next;
    });
    setLayoutSignal(function (n) {
      return n + 1;
    });
  }

  function reconnectTerminalTab(termId: number) {
    setTerminalTabs(function (prev) {
      return prev.map(function (t) {
        return t.id === termId
          ? { ...t, status: "connecting", reconnectNonce: t.reconnectNonce + 1 }
          : t;
      });
    });
  }

  function updateTerminalTabStatus(termId: number, status: IdeTerminalStatus) {
    setTerminalTabs(function (prev) {
      return prev.map(function (t) {
        return t.id === termId ? { ...t, status: status } : t;
      });
    });
  }

  function handleTerminalResizerMouseDown(e: React.MouseEvent) {
    e.preventDefault();
    var startY = e.clientY;
    var startHeight = terminalHeight;
    var maxH = Math.max(180, Math.floor((window.innerHeight || 720) * 0.72));

    function onMove(ev: MouseEvent) {
      var delta = startY - ev.clientY;
      var nextH = Math.max(120, Math.min(maxH, startHeight + delta));
      setTerminalHeight(nextH);
    }

    function onUp() {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      setLayoutSignal(function (n) {
        return n + 1;
      });
    }

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }

  function handleActivityTabClick(tab: SidebarTab) {
    setContextMenu(null);
    var isMobile = typeof window !== "undefined" && window.innerWidth <= 768;
    if (isMobile) {
      if (sidebarOpenMobile && activeSidebarTab === tab) {
        setSidebarOpenMobile(false);
      } else {
        setActiveSidebarTab(tab);
        setSidebarOpenMobile(true);
      }
      return;
    }

    if (!sidebarCollapsed && activeSidebarTab === tab) {
      setSidebarCollapsed(true);
    } else {
      setActiveSidebarTab(tab);
      setSidebarCollapsed(false);
    }
    setLayoutSignal(function (n) {
      return n + 1;
    });
  }

  function updateEditorSetting<K extends keyof IdeEditorSettings>(
    key: K,
    value: IdeEditorSettings[K]
  ) {
    setEditorSettings(function (prev) {
      var next: IdeEditorSettings = { ...prev };
      next[key] = value;
      saveIdeEditorSettings(next);
      return next;
    });
  }

  function resetEditorSettings() {
    var defaults: IdeEditorSettings = { ...DEFAULT_IDE_EDITOR_SETTINGS };
    saveIdeEditorSettings(defaults);
    setEditorSettings(defaults);
    showNotice("Configurações padrão restauradas.");
  }

  function getLoadedEntriesFlat(): FileManagerEntry[] {
    var out: FileManagerEntry[] = [];
    var seen: Record<string, boolean> = {};
    var dirKeys = Object.keys(dirEntries);
    for (var i = 0; i < dirKeys.length; i++) {
      var list = dirEntries[dirKeys[i]] || [];
      for (var j = 0; j < list.length; j++) {
        var item = list[j];
        if (!seen[item.relativePath]) {
          seen[item.relativePath] = true;
          out.push(item);
        }
      }
    }
    return out;
  }

  function findOpenTabTextMatches(query: string): Array<{
    tab: IdeTab;
    line: number;
    preview: string;
  }> {
    var q = query.trim().toLowerCase();
    if (q.length < 2) return [];
    var matches: Array<{ tab: IdeTab; line: number; preview: string }> = [];
    for (var i = 0; i < tabs.length; i++) {
      var tab = tabs[i];
      if (tab.kind !== "text" || tab.loading) continue;
      var lines = tab.content.split("\n");
      for (var ln = 0; ln < lines.length; ln++) {
        if (lines[ln].toLowerCase().indexOf(q) !== -1) {
          matches.push({
            tab: tab,
            line: ln + 1,
            preview: lines[ln].trim().slice(0, 80),
          });
          if (matches.length >= 60) return matches;
        }
      }
    }
    return matches;
  }

  function mergeLspCatalogInstallState(
    currentList: LspCatalogItem[],
    updatedInstallables: LspCatalogItem[]
  ): LspCatalogItem[] {
    if (!currentList || currentList.length <= updatedInstallables.length) {
      return updatedInstallables;
    }
    var updatedById: Record<string, LspCatalogItem> = {};
    for (var i = 0; i < updatedInstallables.length; i++) {
      updatedById[updatedInstallables[i].id] = updatedInstallables[i];
    }
    return currentList.map(function (entry) {
      return updatedById[entry.id] ? updatedById[entry.id] : entry;
    });
  }

  function loadFullLspCatalog(forceReload?: boolean) {
    if (!service || lspCatalogLoading) return;
    if (lspCatalogFullLoaded && !forceReload) return;
    setLspCatalogLoading(true);
    setLspCatalogOfficialError(null);
    api
      .get<
        ApiEnvelope<{
          servers: LspServerCapability[];
          catalog: LspCatalogItem[];
          officialCount?: number;
          officialError?: string | null;
        }>
      >("/ide/" + encodeURIComponent(service.id) + "/lsp", {
        params: { full: "1" },
      })
      .then(function (res) {
        var payload = res && res.data ? res.data : null;
        if (payload) {
          if (Array.isArray(payload.servers)) setLspServers(payload.servers);
          if (Array.isArray(payload.catalog)) setLspCatalog(payload.catalog);
          setLspCatalogOfficialError(payload.officialError || null);
          setLspCatalogFullLoaded(true);
        }
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setLspCatalogOfficialError(
          err && err.message
            ? err.message
            : "Erro ao carregar catálogo oficial de servidores LSP."
        );
      })
      .then(function () {
        setLspCatalogLoading(false);
      });
  }

  function handleInstallWorkspaceLsp(item: LspCatalogItem) {
    if (!service || installingLspId) return;
    setInstallingLspId(item.id);
    setLspActionError(null);

    api
      .post<
        ApiEnvelope<{
          servers: LspServerCapability[];
          catalog: LspCatalogItem[];
        }>
      >("/ide/" + encodeURIComponent(service.id) + "/lsp", { lspId: item.id })
      .then(function (res) {
        var payload = res && res.data ? res.data : null;
        if (payload) {
          if (Array.isArray(payload.servers)) setLspServers(payload.servers);
          if (Array.isArray(payload.catalog)) {
            setLspCatalog(function (prev) {
              return mergeLspCatalogInstallState(prev, payload!.catalog);
            });
          }
        }
        showNotice(
          item.installMethod === "container-binary"
            ? 'LSP "' + item.name + '" ativado no workspace.'
            : 'LSP "' + item.name + '" instalado no workspace.'
        );
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setLspActionError(
          err && err.message ? err.message : "Erro ao instalar LSP no workspace."
        );
      })
      .then(function () {
        setInstallingLspId(null);
      });
  }

  function handleUninstallWorkspaceLsp(lspId: string, lspName: string) {
    if (!service || removingLspId) return;
    setRemovingLspId(lspId);
    setLspActionError(null);

    api
      .delete<
        ApiEnvelope<{
          servers: LspServerCapability[];
          catalog: LspCatalogItem[];
        }>
      >("/ide/" + encodeURIComponent(service.id) + "/lsp", { lspId: lspId })
      .then(function (res) {
        var payload = res && res.data ? res.data : null;
        if (payload) {
          if (Array.isArray(payload.servers)) setLspServers(payload.servers);
          if (Array.isArray(payload.catalog)) {
            setLspCatalog(function (prev) {
              return mergeLspCatalogInstallState(prev, payload!.catalog);
            });
          }
        }
        showNotice('LSP "' + lspName + '" removido do workspace.');
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setLspActionError(
          err && err.message ? err.message : "Erro ao remover LSP do workspace."
        );
      })
      .then(function () {
        setRemovingLspId(null);
      });
  }

  function searchOpenVsx(queryText?: string) {
    var q = queryText !== undefined ? queryText : ovsxQuery;
    setOvsxLoading(true);
    setOvsxError(null);
    api
      .get<ApiEnvelope<{ items: OpenVsxSearchItem[] }>>(
        "/ide/" + encodeURIComponent(props.serviceId) + "/themes/search",
        {
        params: { q: q.trim() || "theme", size: 20 },
      })
      .then(function (res) {
        var items = res && res.data && Array.isArray(res.data.items) ? res.data.items : [];
        setOvsxResults(items);
        setOvsxLoadedOnce(true);
        setOvsxLoading(false);
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setOvsxError(
          err && err.message ? err.message : "Erro ao consultar catálogo OpenVSX."
        );
        setOvsxLoading(false);
      });
  }

  function handleInstallOpenVsxTheme(item: OpenVsxSearchItem) {
    if (installingThemeId) return;
    setInstallingThemeId(item.id);
    setOvsxError(null);

    api
      .post<
        ApiEnvelope<{
          extension: InstalledThemeExtension;
          installed: InstalledThemeExtension[];
        }>
      >("/ide/" + encodeURIComponent(props.serviceId) + "/themes", {
        namespace: item.namespace,
        name: item.name,
      })
      .then(function (res) {
        var payload = res && res.data ? res.data : null;
        if (payload && Array.isArray(payload.installed)) {
          setInstalledThemeExts(payload.installed);
        }
        setOvsxResults(function (prev) {
          return prev.map(function (r) {
            return r.id.toLowerCase() === item.id.toLowerCase()
              ? { ...r, installed: true }
              : r;
          });
        });
        if (payload && payload.extension && payload.extension.themes.length > 0) {
          var firstVariant = payload.extension.themes[0];
          updateEditorSetting("theme", firstVariant.id);
          showNotice('Tema "' + firstVariant.label + '" instalado e aplicado.');
        } else {
          showNotice('Tema "' + item.displayName + '" instalado.');
        }
        setExtViewMode("installed");
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setOvsxError(
          err && err.message ? err.message : "Não foi possível instalar o tema."
        );
      })
      .then(function () {
        setInstallingThemeId(null);
      });
  }

  function handleUninstallOpenVsxTheme(ext: InstalledThemeExtension) {
    if (removingThemeId) return;
    setRemovingThemeId(ext.id);
    setOvsxError(null);

    var removedVariantIds: Record<string, boolean> = {};
    for (var i = 0; i < ext.themes.length; i++) {
      removedVariantIds[ext.themes[i].id] = true;
    }

    api
      .delete<ApiEnvelope<{ installed: InstalledThemeExtension[] }>>(
        "/ide/" + encodeURIComponent(props.serviceId) + "/themes",
        {
        extensionId: ext.id,
      })
      .then(function (res) {
        var nextInstalled =
          res && res.data && Array.isArray(res.data.installed)
            ? res.data.installed
            : [];
        setInstalledThemeExts(nextInstalled);
        setOvsxResults(function (prev) {
          return prev.map(function (r) {
            return r.id.toLowerCase() === ext.id.toLowerCase()
              ? { ...r, installed: false }
              : r;
          });
        });
        if (removedVariantIds[editorSettings.theme]) {
          updateEditorSetting("theme", "vs-dark");
        }
        showNotice('Tema "' + ext.displayName + '" removido.');
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setOvsxError(
          err && err.message ? err.message : "Erro ao remover tema."
        );
      })
      .then(function () {
        setRemovingThemeId(null);
      });
  }

  // Carrega automaticamente temas populares do OpenVSX na primeira abertura da aba Temas
  useEffect(
    function () {
      if (
        activeSidebarTab === "extensions" &&
        !sidebarCollapsed &&
        !ovsxLoadedOnce &&
        !ovsxLoading
      ) {
        searchOpenVsx(ovsxQuery);
      }
    },
    [activeSidebarTab, sidebarCollapsed, ovsxLoadedOnce]
  );

  // Analisa automaticamente o arquivo ativo com ESLint (debounce 700ms) quando habilitado
  var activeTabForLint: IdeTab | null = null;
  for (var ltIdx = 0; ltIdx < tabs.length; ltIdx++) {
    if (tabs[ltIdx].relativePath === activeTabPath) {
      activeTabForLint = tabs[ltIdx];
      break;
    }
  }
  var activeLintRel = activeTabForLint ? activeTabForLint.relativePath : "";
  var activeLintDisplay = activeTabForLint ? activeTabForLint.displayPath : "";
  var activeLintName = activeTabForLint ? activeTabForLint.name : "";
  var activeLintContent =
    activeTabForLint && activeTabForLint.kind === "text" && !activeTabForLint.loading
      ? activeTabForLint.content
      : null;

  useEffect(
    function () {
      if (eslintDebounceRef.current !== null) {
        window.clearTimeout(eslintDebounceRef.current);
        eslintDebounceRef.current = null;
      }
      if (!service || !activeLintRel || activeLintContent === null) return;
      if (!formattingConfig.eslint.enabled || !formattingConfig.eslint.lintOnChange) {
        if (!formattingConfig.eslint.enabled && monacoHandleRef.current && activeLintDisplay) {
          monacoHandleRef.current.clearEslintMarkers(activeLintDisplay);
        }
        return;
      }
      if (!isEslintSupportedFile(activeLintName)) {
        if (monacoHandleRef.current && activeLintDisplay) {
          monacoHandleRef.current.clearEslintMarkers(activeLintDisplay);
        }
        return;
      }

      var relSnap = activeLintRel;
      var dispSnap = activeLintDisplay;
      var nameSnap = activeLintName;
      var contentSnap = activeLintContent;
      eslintDebounceRef.current = window.setTimeout(function () {
        eslintDebounceRef.current = null;
        runEslintTool(relSnap, dispSnap, nameSnap, contentSnap, false, true);
      }, 700);

      return function () {
        if (eslintDebounceRef.current !== null) {
          window.clearTimeout(eslintDebounceRef.current);
          eslintDebounceRef.current = null;
        }
      };
    },
    [
      service ? service.id : "",
      activeLintRel,
      activeLintDisplay,
      activeLintName,
      activeLintContent,
      formattingConfig.eslint,
    ]
  );

  var allInstalledVariants: InstalledThemeVariant[] = [];
  for (var ei = 0; ei < installedThemeExts.length; ei++) {
    var extThemes = installedThemeExts[ei].themes || [];
    for (var vi = 0; vi < extThemes.length; vi++) {
      allInstalledVariants.push(extThemes[vi]);
    }
  }

  var activeThemePalette: IdeUiPalette = BUILTIN_IDE_THEMES[0].uiPalette;
  var activeThemeIsHighContrast = false;
  var activeThemeIsLight = false;
  var matchedActiveTheme = false;

  for (var ci = 0; ci < allInstalledVariants.length; ci++) {
    if (allInstalledVariants[ci].id === editorSettings.theme) {
      activeThemePalette = allInstalledVariants[ci].uiPalette;
      activeThemeIsHighContrast = allInstalledVariants[ci].isHighContrast;
      activeThemeIsLight = allInstalledVariants[ci].isLight;
      matchedActiveTheme = true;
      break;
    }
  }
  if (!matchedActiveTheme) {
    for (var bi = 0; bi < BUILTIN_IDE_THEMES.length; bi++) {
      if (BUILTIN_IDE_THEMES[bi].id === editorSettings.theme) {
        activeThemePalette = BUILTIN_IDE_THEMES[bi].uiPalette;
        activeThemeIsHighContrast = BUILTIN_IDE_THEMES[bi].isHighContrast;
        activeThemeIsLight = BUILTIN_IDE_THEMES[bi].isLight;
        break;
      }
    }
  }

  var themeRootStyle = paletteToCssVars(activeThemePalette);
  var rootThemeClasses =
    "ide-root" +
    (sidebarCollapsed ? " is-sidebar-collapsed" : "") +
    (activeThemeIsHighContrast ? " is-high-contrast" : "") +
    (activeThemeIsLight ? " is-light-theme" : "");

  var activeTab: IdeTab | null = null;
  for (var ti = 0; ti < tabs.length; ti++) {
    if (tabs[ti].relativePath === activeTabPath) {
      activeTab = tabs[ti];
      break;
    }
  }

  var activeTabDirty = Boolean(
    activeTab &&
      activeTab.kind === "text" &&
      !activeTab.loading &&
      activeTab.content !== activeTab.savedContent
  );

  var apiBaseForMedia = getFilesApiBase();
  var activeRawUrl =
    activeTab && apiBaseForMedia
      ? "/api" +
        apiBaseForMedia +
        "/raw?path=" +
        encodeURIComponent(activeTab.relativePath)
      : "";

  if (bootLoading) {
    return (
      <div className="ide-root">
        <div className="ide-boot-screen">
          <div className="ide-boot-card">
            <div className="ide-boot-title">Starlight IDE</div>
            <div className="ide-boot-sub">Carregando ambiente do serviço...</div>
          </div>
        </div>
      </div>
    );
  }

  if (bootError || !service) {
    var hasPathQuery = Boolean(parseQueryParam("path"));
    return (
      <div className="ide-root">
        <div className="ide-boot-screen">
          <div className="ide-boot-card">
            <div className="ide-boot-title">Starlight IDE</div>
            <div className="ide-boot-error">
              {bootError || "Serviço não encontrado."}
            </div>
            <div>
              {hasPathQuery ? (
                <a
                  className="ide-btn ide-btn-primary"
                  href={"/ide/" + encodeURIComponent(props.serviceId)}
                  style={{ marginRight: "8px" }}
                >
                  Abrir raiz do workdir
                </a>
              ) : null}
              <a className="ide-btn ide-btn-ghost" href="/workspaces">
                Voltar aos Workspaces
              </a>
            </div>
          </div>
        </div>
      </div>
    );
  }

  var backToServiceUrl =
    "/workspaces/" +
    encodeURIComponent(service.workspaceId) +
    "/services/" +
    encodeURIComponent(service.id) +
    "/files";

  var activeLangLabel = !activeTab
    ? "Pronto"
    : activeTab.kind === "text"
      ? detectMonacoLanguage(activeTab.name)
      : activeTab.kind === "image"
        ? "Imagem"
        : activeTab.kind === "video"
          ? "Vídeo"
          : "Binário";

  var trimmedSearch = searchQuery.trim().toLowerCase();
  var searchFileResults = trimmedSearch
    ? getLoadedEntriesFlat().filter(function (entry) {
        return (
          entry.name.toLowerCase().indexOf(trimmedSearch) !== -1 ||
          entry.relativePath.toLowerCase().indexOf(trimmedSearch) !== -1
        );
      })
    : [];
  var searchTextMatches = trimmedSearch ? findOpenTabTextMatches(trimmedSearch) : [];

  var lspFilterNorm = lspFilter.trim().toLowerCase();
  var filteredLspServers = lspServers
    .map(function (srv) {
      var isConnected =
        lspStatus.state === "ready" && lspStatus.serverName === srv.name;
      var isConnecting =
        lspStatus.state === "connecting" && lspStatus.serverName === srv.name;
      return {
        id: srv.id,
        name: srv.name,
        description:
          srv.description ||
          "Autocomplete, hover, diagnósticos, ir à definição e formatação via LSP.",
        source: srv.source || "default",
        languages: srv.languages,
        statusLabel: isConnected
          ? "Conectado"
          : isConnecting
            ? "Conectando..."
            : "Disponível",
        statusClass: isConnected
          ? "is-ready"
          : isConnecting
            ? "is-connecting"
            : "is-idle",
      };
    })
    .filter(function (srv) {
      if (!lspFilterNorm) return true;
      return (
        srv.name.toLowerCase().indexOf(lspFilterNorm) !== -1 ||
        srv.languages.join(" ").toLowerCase().indexOf(lspFilterNorm) !== -1
      );
    });

  var lspCatalogInstallableCount = 0;
  var lspCatalogAdditionalCount = 0;
  for (var lci = 0; lci < lspCatalog.length; lci++) {
    var lItem = lspCatalog[lci];
    if (lItem.installMethod !== "external") lspCatalogInstallableCount++;
    if (lItem.source === "additional") lspCatalogAdditionalCount++;
  }

  var filteredLspCatalog = lspCatalog.filter(function (item) {
    if (lspCatalogFilter === "installable" && item.installMethod === "external") {
      return false;
    }
    if (lspCatalogFilter === "additional" && item.source !== "additional") {
      return false;
    }
    if (!lspFilterNorm) return true;
    return (
      item.name.toLowerCase().indexOf(lspFilterNorm) !== -1 ||
      (item.category || "").toLowerCase().indexOf(lspFilterNorm) !== -1 ||
      (item.maintainer || "").toLowerCase().indexOf(lspFilterNorm) !== -1 ||
      (item.implLanguage || "").toLowerCase().indexOf(lspFilterNorm) !== -1 ||
      (item.packageName || "").toLowerCase().indexOf(lspFilterNorm) !== -1 ||
      item.languages.join(" ").toLowerCase().indexOf(lspFilterNorm) !== -1 ||
      item.description.toLowerCase().indexOf(lspFilterNorm) !== -1
    );
  });

  var visibleLspCatalog = filteredLspCatalog.slice(0, lspCatalogLimit);

  return (
    <div id="ide-root-container" className={rootThemeClasses} style={themeRootStyle}>
      {/* Barra superior da IDE */}
      <header className="ide-topbar clearfix">
        <div className="ide-topbar-left">
          <button
            type="button"
            className="ide-btn ide-mobile-toggle"
            title="Alternar Barra Lateral"
            onClick={function () {
              setSidebarOpenMobile(!sidebarOpenMobile);
            }}
          >
            ☰
          </button>
          <span className="ide-brand">Starlight IDE</span>
          <span className="ide-sep">/</span>
          <span className="ide-service-name">{service.name}</span>
          <span className="ide-root-pill" title="Pasta aberta no container">
            {openedFolderDisplay}
          </span>
        </div>

        <div className="ide-topbar-right">
          {statusNotice ? (
            <span className="ide-toast-ok">{statusNotice}</span>
          ) : null}
          {statusError ? (
            <span className="ide-toast-err" title={statusError}>
              {statusError}
            </span>
          ) : null}

          {activeTab && activeTab.kind === "text" ? (
            <button
              type="button"
              className={
                "ide-btn " + (activeTabDirty ? "ide-btn-primary" : "ide-btn-ghost")
              }
              disabled={activeTab.saving || activeTab.loading}
              onClick={saveActiveTab}
              title="Salvar arquivo (Ctrl+S)"
            >
              {activeTab.saving
                ? "Salvando..."
                : activeTabDirty
                  ? "Salvar ●"
                  : "Salvo"}
            </button>
          ) : null}

          <button
            type="button"
            className={"ide-btn " + (terminalOpen ? "ide-btn-primary" : "ide-btn-ghost")}
            onClick={toggleTerminalPanel}
            title="Alternar Terminal do Container (Ctrl+`)"
          >
            &gt;_ Terminal
          </button>

          <a className="ide-btn ide-btn-ghost" href={backToServiceUrl}>
            Painel
          </a>
        </div>
      </header>

      {/* Activity Bar vertical esquerda (troca entre Arquivos, Pesquisa, Extensões, Configurações) */}
      <nav className="ide-activitybar" aria-label="Abas da IDE">
        <div className="ide-activitybar-top">
          <button
            type="button"
            className={
              "ide-activity-btn" +
              (!sidebarCollapsed && activeSidebarTab === "explorer" ? " is-active" : "")
            }
            title="Explorador de Arquivos"
            aria-label="Explorador de Arquivos"
            onClick={function () {
              handleActivityTabClick("explorer");
            }}
          >
            <ActivityBarIcon tab="explorer" />
          </button>

          <button
            type="button"
            className={
              "ide-activity-btn" +
              (!sidebarCollapsed && activeSidebarTab === "search" ? " is-active" : "")
            }
            title="Pesquisar Arquivos e Texto"
            aria-label="Pesquisar"
            onClick={function () {
              handleActivityTabClick("search");
            }}
          >
            <ActivityBarIcon tab="search" />
          </button>

          <button
            type="button"
            className={
              "ide-activity-btn" +
              (!sidebarCollapsed && activeSidebarTab === "notes" ? " is-active" : "")
            }
            title="Note Block (Tarefas, Blocos e Arquivos de Texto)"
            aria-label="Note Block"
            onClick={function () {
              handleActivityTabClick("notes");
            }}
          >
            <ActivityBarIcon tab="notes" />
          </button>

          <button
            type="button"
            className={
              "ide-activity-btn" +
              (!sidebarCollapsed && activeSidebarTab === "lsp" ? " is-active" : "")
            }
            title="Servidores LSP Disponíveis"
            aria-label="Servidores LSP"
            onClick={function () {
              handleActivityTabClick("lsp");
            }}
          >
            <ActivityBarIcon tab="lsp" />
          </button>

          <button
            type="button"
            className={
              "ide-activity-btn" +
              (!sidebarCollapsed && activeSidebarTab === "formatting" ? " is-active" : "")
            }
            title="Formatações (Prettier e ESLint)"
            aria-label="Formatações"
            onClick={function () {
              handleActivityTabClick("formatting");
            }}
          >
            <ActivityBarIcon tab="formatting" />
          </button>

          <button
            type="button"
            className={
              "ide-activity-btn" +
              (!sidebarCollapsed && activeSidebarTab === "chat" ? " is-active" : "")
            }
            title="Chat LLM (Arquivos, Tools e Comandos)"
            aria-label="Chat LLM"
            onClick={function () {
              handleActivityTabClick("chat");
            }}
          >
            <ActivityBarIcon tab="chat" />
          </button>

          <button
            type="button"
            className={
              "ide-activity-btn" +
              (!sidebarCollapsed && activeSidebarTab === "acp" ? " is-active" : "")
            }
            title="Agentes de Código (ACP — Antigravity, Claude, Gemini)"
            aria-label="Agentes ACP"
            onClick={function () {
              handleActivityTabClick("acp");
            }}
          >
            <ActivityBarIcon tab="acp" />
          </button>

          <button
            type="button"
            className={
              "ide-activity-btn" +
              (!sidebarCollapsed && activeSidebarTab === "extensions" ? " is-active" : "")
            }
            title="Temas"
            aria-label="Temas"
            onClick={function () {
              handleActivityTabClick("extensions");
            }}
          >
            <ActivityBarIcon tab="extensions" />
          </button>
        </div>

        <div className="ide-activitybar-bottom">
          <button
            type="button"
            className={
              "ide-activity-btn" +
              (!sidebarCollapsed && activeSidebarTab === "settings" ? " is-active" : "")
            }
            title="Configurações do Editor"
            aria-label="Configurações"
            onClick={function () {
              handleActivityTabClick("settings");
            }}
          >
            <ActivityBarIcon tab="settings" />
          </button>
        </div>
      </nav>

      {/* Backdrop mobile quando o painel lateral estiver aberto */}
      {sidebarOpenMobile ? (
        <div
          className="ide-sidebar-backdrop"
          onClick={function () {
            setSidebarOpenMobile(false);
          }}
        />
      ) : null}

      {/* Painel lateral alternável (Arquivos / Pesquisa / Extensões / Configurações) */}
      <aside
        className={
          "ide-sidebar" +
          (sidebarOpenMobile ? " is-open" : "") +
          (!sidebarCollapsed &&
          (activeSidebarTab === "chat" ||
            activeSidebarTab === "acp" ||
            activeSidebarTab === "notes")
            ? " is-chat-wide"
            : "")
        }
      >
        {activeSidebarTab === "explorer" ? (
          <>
            <div className="ide-sidebar-header clearfix">
              <span className="ide-sidebar-title">EXPLORADOR</span>
              <div className="ide-sidebar-actions">
                <button
                  type="button"
                  className="ide-icon-btn"
                  title="Novo Arquivo na pasta atual"
                  onClick={function () {
                    openCreateModal("touch", baseRelativePath);
                  }}
                >
                  +Arq
                </button>
                <button
                  type="button"
                  className="ide-icon-btn"
                  title="Nova Pasta na pasta atual"
                  onClick={function () {
                    openCreateModal("mkdir", baseRelativePath);
                  }}
                >
                  +Dir
                </button>
                <button
                  type="button"
                  className="ide-icon-btn"
                  title="Atualizar árvore"
                  onClick={refreshAllLoadedDirectories}
                >
                  ↻
                </button>
              </div>
            </div>

            <div className="ide-sidebar-root-label clearfix" title={openedFolderDisplay}>
              <span className="ide-sidebar-root-text">{openedFolderDisplay}</span>
              {baseRelativePath ? (
                <a
                  className="ide-sidebar-root-up"
                  href={"/ide/" + encodeURIComponent(service.id)}
                  title={"Abrir raiz do workdir (" + displayRoot + ")"}
                >
                  Raiz
                </a>
              ) : null}
            </div>

            <div
              className="ide-tree-scroll"
              onContextMenu={function (e) {
                handleItemContextMenu(e, null);
              }}
              onTouchStart={function (e) {
                handleItemTouchStart(e, null);
              }}
              onTouchMove={handleItemTouchMove}
              onTouchEnd={handleItemTouchEnd}
              onTouchCancel={handleItemTouchEnd}
            >
              {renderTreeBranch(baseRelativePath, 0)}
            </div>
          </>
        ) : activeSidebarTab === "search" ? (
          <>
            <div className="ide-sidebar-header clearfix">
              <span className="ide-sidebar-title">PESQUISAR</span>
              {searchQuery ? (
                <div className="ide-sidebar-actions">
                  <button
                    type="button"
                    className="ide-icon-btn"
                    title="Limpar busca"
                    onClick={function () {
                      setSearchQuery("");
                    }}
                  >
                    Limpar
                  </button>
                </div>
              ) : null}
            </div>

            <div className="ide-panel-body">
              <input
                type="text"
                className="ide-panel-input"
                value={searchQuery}
                onChange={function (e) {
                  setSearchQuery(e.target.value);
                }}
                placeholder="Filtrar arquivos ou texto aberto..."
              />

              {!trimmedSearch ? (
                <div className="ide-panel-hint">
                  Digite para filtrar arquivos das pastas carregadas e buscar ocorrências
                  nos arquivos abertos.
                </div>
              ) : (
                <div>
                  <div className="ide-panel-section-title">
                    ARQUIVOS ({searchFileResults.length})
                  </div>
                  {searchFileResults.length === 0 ? (
                    <div className="ide-panel-empty">Nenhum arquivo encontrado.</div>
                  ) : (
                    searchFileResults.map(function (entry) {
                      return (
                        <button
                          key={entry.relativePath}
                          type="button"
                          className="ide-search-result-btn"
                          title={entry.displayPath}
                          onClick={function () {
                            if (entry.isDirectory) {
                              setActiveSidebarTab("explorer");
                              toggleDirectory(entry);
                            } else {
                              openFileEntry(entry);
                            }
                          }}
                        >
                          <div className="ide-search-result-name">
                            <IdeEntryIcon kind={entry.kind} />
                            <span>{entry.name}</span>
                          </div>
                          <div className="ide-search-result-path">
                            {entry.displayPath}
                          </div>
                        </button>
                      );
                    })
                  )}

                  {trimmedSearch.length >= 2 ? (
                    <div>
                      <div className="ide-panel-section-title">
                        NOS ARQUIVOS ABERTOS ({searchTextMatches.length})
                      </div>
                      {searchTextMatches.length === 0 ? (
                        <div className="ide-panel-empty">
                          Nenhuma ocorrência nas abas abertas.
                        </div>
                      ) : (
                        searchTextMatches.map(function (m, idx) {
                          return (
                            <button
                              key={m.tab.relativePath + ":" + m.line + ":" + idx}
                              type="button"
                              className="ide-search-result-btn"
                              onClick={function () {
                                setActiveTabPath(m.tab.relativePath);
                                setSelectedTreePath(m.tab.relativePath);
                                setSidebarOpenMobile(false);
                                window.setTimeout(function () {
                                  if (monacoHandleRef.current) {
                                    monacoHandleRef.current.revealPosition(m.line, 1);
                                  }
                                }, 25);
                              }}
                            >
                              <div className="ide-search-result-name">
                                <span>{m.tab.name}</span>
                                <span className="ide-search-line-badge">:{m.line}</span>
                              </div>
                              <div className="ide-search-result-path">{m.preview}</div>
                            </button>
                          );
                        })
                      )}
                    </div>
                  ) : null}
                </div>
              )}
            </div>
          </>
        ) : activeSidebarTab === "lsp" ? (
          <>
            <div className="ide-sidebar-header clearfix">
              <span className="ide-sidebar-title">SERVIDORES LSP</span>
              {lspViewMode === "catalog" ? (
                <div className="ide-sidebar-actions">
                  <button
                    type="button"
                    className="ide-icon-btn"
                    title="Atualizar catálogo oficial Microsoft LSP"
                    disabled={lspCatalogLoading}
                    onClick={function () {
                      loadFullLspCatalog(true);
                    }}
                  >
                    ↻
                  </button>
                </div>
              ) : null}
            </div>

            <div className="ide-panel-body">
              <div className="ide-ovsx-tabs">
                <button
                  type="button"
                  className={
                    "ide-ovsx-tab-btn" + (lspViewMode === "installed" ? " is-active" : "")
                  }
                  onClick={function () {
                    setLspViewMode("installed");
                  }}
                >
                  Instalados ({lspServers.length})
                </button>
                <button
                  type="button"
                  className={
                    "ide-ovsx-tab-btn" + (lspViewMode === "catalog" ? " is-active" : "")
                  }
                  onClick={function () {
                    setLspViewMode("catalog");
                    loadFullLspCatalog(false);
                  }}
                >
                  Catálogo ({lspCatalog.length})
                </button>
              </div>

              <input
                type="text"
                className="ide-panel-input"
                value={lspFilter}
                onChange={function (e) {
                  setLspFilter(e.target.value);
                  setLspCatalogLimit(80);
                }}
                placeholder={
                  lspViewMode === "installed"
                    ? "Filtrar LSP instalado ou linguagem..."
                    : "Buscar no catálogo (ex: Prisma, ZenStack, Python, Go)..."
                }
              />

              {lspActionError ? (
                <div className="ide-modal-error">{lspActionError}</div>
              ) : null}

              {lspViewMode === "installed" ? (
                <div>
                  <div className="ide-panel-section-title">
                    INSTALADOS ({filteredLspServers.length})
                  </div>

                  {filteredLspServers.length === 0 ? (
                    <div className="ide-panel-empty">
                      Nenhum Language Server instalado encontrado.
                    </div>
                  ) : (
                    filteredLspServers.map(function (srv) {
                      var isRemoving = removingLspId === srv.id;
                      return (
                        <div key={srv.id} className="ide-ext-card">
                          <div className="ide-ext-top clearfix">
                            <span className="ide-ext-name">{srv.name}</span>
                            <span className={"ide-ext-badge " + srv.statusClass}>
                              {srv.statusLabel}
                            </span>
                          </div>
                          <div className="ide-ext-desc">{srv.description}</div>
                          <div className="ide-ext-meta">
                            <span className="ide-ext-cat">
                              {srv.source === "workspace" ? "Workspace" : "Padrão (data/lsp)"}
                            </span>
                            <span className="ide-ext-langs">
                              {srv.languages.join(", ")}
                            </span>
                          </div>
                          {srv.source === "workspace" ? (
                            <div className="ide-ovsx-footer clearfix">
                              <span className="ide-ovsx-downloads">workspaces/[id]/lsp</span>
                              <div className="ide-ovsx-btn-right">
                                <button
                                  type="button"
                                  className="ide-btn ide-btn-danger"
                                  disabled={isRemoving}
                                  onClick={function () {
                                    handleUninstallWorkspaceLsp(srv.id, srv.name);
                                  }}
                                >
                                  {isRemoving ? "Removendo..." : "Remover"}
                                </button>
                              </div>
                            </div>
                          ) : null}
                        </div>
                      );
                    })
                  )}
                </div>
              ) : (
                <div>
                  <div className="ide-lsp-filter-bar">
                    <button
                      type="button"
                      className={
                        "ide-lsp-filter-pill" +
                        (lspCatalogFilter === "all" ? " is-active" : "")
                      }
                      onClick={function () {
                        setLspCatalogFilter("all");
                        setLspCatalogLimit(80);
                      }}
                    >
                      Todos ({lspCatalog.length})
                    </button>
                    <button
                      type="button"
                      className={
                        "ide-lsp-filter-pill" +
                        (lspCatalogFilter === "installable" ? " is-active" : "")
                      }
                      onClick={function () {
                        setLspCatalogFilter("installable");
                        setLspCatalogLimit(80);
                      }}
                    >
                      Instaláveis ({lspCatalogInstallableCount})
                    </button>
                    <button
                      type="button"
                      className={
                        "ide-lsp-filter-pill" +
                        (lspCatalogFilter === "additional" ? " is-active" : "")
                      }
                      onClick={function () {
                        setLspCatalogFilter("additional");
                        setLspCatalogLimit(80);
                      }}
                    >
                      Adicionais ({lspCatalogAdditionalCount})
                    </button>
                  </div>

                  <div className="ide-lsp-source-note">
                    Catálogo oficial{" "}
                    <a
                      href="https://microsoft.github.io/language-server-protocol/implementors/servers/"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="ide-lsp-source-link"
                    >
                      Microsoft LSP
                    </a>{" "}
                    + adicionais (Prisma, ZenStack v3/v2).
                  </div>

                  {lspCatalogLoading ? (
                    <div className="ide-panel-hint">
                      Sincronizando lista oficial Microsoft LSP...
                    </div>
                  ) : null}

                  {lspCatalogOfficialError ? (
                    <div className="ide-modal-error">{lspCatalogOfficialError}</div>
                  ) : null}

                  <div className="ide-panel-section-title">
                    DISPONÍVEIS ({filteredLspCatalog.length})
                  </div>

                  {visibleLspCatalog.length === 0 ? (
                    <div className="ide-panel-empty">
                      Nenhum servidor encontrado no catálogo para esse filtro.
                    </div>
                  ) : (
                    visibleLspCatalog.map(function (item) {
                      var isInstalling = installingLspId === item.id;
                      var isInstallable = item.installMethod !== "external";
                      var badgeText = item.installed
                        ? "Instalado"
                        : item.defaultInstalled
                          ? "Padrão"
                          : item.source === "additional"
                            ? "Adicional"
                            : item.installMethod === "container-binary"
                              ? "Container"
                              : item.installMethod === "npm" ||
                                  item.installMethod === "openvsx-vsix"
                                ? "1-Clique"
                                : "Microsoft LSP";
                      var badgeClass =
                        item.installed || item.defaultInstalled
                          ? "is-ready"
                          : item.source === "additional"
                            ? "is-additional"
                            : "is-idle";
                      var methodLabel =
                        item.installMethod === "npm"
                          ? "npm • workspaces/[id]/lsp/" + item.id
                          : item.installMethod === "openvsx-vsix"
                            ? "OpenVSX • workspaces/[id]/lsp/" + item.id
                            : item.installMethod === "container-binary"
                              ? "Binário no container"
                              : item.implLanguage
                                ? "Impl: " + item.implLanguage
                                : "Lista oficial LSP";

                      return (
                        <div key={item.id} className="ide-ext-card">
                          <div className="ide-ext-top clearfix">
                            <span className="ide-ext-name">{item.name}</span>
                            <span className={"ide-ext-badge " + badgeClass}>
                              {badgeText}
                            </span>
                          </div>
                          <div className="ide-ext-desc">{item.description}</div>
                          <div className="ide-ext-meta">
                            <span className="ide-ext-cat">
                              {item.category || item.packageName || "LSP"}
                            </span>
                            <span className="ide-ext-langs">
                              {item.maintainer
                                ? item.maintainer +
                                  (item.packageName ? " • " + item.packageName : "")
                                : item.languages.join(", ")}
                            </span>
                          </div>
                          <div className="ide-ovsx-footer clearfix">
                            <span
                              className="ide-ovsx-downloads ide-lsp-method-label"
                              title={methodLabel}
                            >
                              {methodLabel}
                            </span>
                            <div className="ide-ovsx-btn-right">
                              {item.repoUrl && isInstallable ? (
                                <a
                                  href={item.repoUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="ide-btn ide-btn-ghost ide-lsp-repo-btn"
                                  title="Abrir repositório"
                                >
                                  ↗
                                </a>
                              ) : null}
                              {item.installed ? (
                                <button
                                  type="button"
                                  className="ide-btn ide-btn-ghost"
                                  disabled={true}
                                >
                                  Instalado
                                </button>
                              ) : item.defaultInstalled ? (
                                <button
                                  type="button"
                                  className="ide-btn ide-btn-ghost"
                                  disabled={true}
                                >
                                  Padrão
                                </button>
                              ) : isInstallable ? (
                                <button
                                  type="button"
                                  className="ide-btn ide-btn-primary"
                                  disabled={Boolean(installingLspId)}
                                  onClick={function () {
                                    handleInstallWorkspaceLsp(item);
                                  }}
                                >
                                  {isInstalling
                                    ? "Instalando..."
                                    : item.installMethod === "container-binary"
                                      ? "Ativar"
                                      : "Instalar"}
                                </button>
                              ) : item.repoUrl ? (
                                <a
                                  href={item.repoUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="ide-btn ide-btn-ghost"
                                >
                                  Repositório ↗
                                </a>
                              ) : null}
                            </div>
                          </div>
                        </div>
                      );
                    })
                  )}

                  {filteredLspCatalog.length > visibleLspCatalog.length ? (
                    <div className="ide-lsp-more-wrap">
                      <button
                        type="button"
                        className="ide-btn ide-btn-ghost ide-lsp-more-btn"
                        onClick={function () {
                          setLspCatalogLimit(function (n) {
                            return n + 80;
                          });
                        }}
                      >
                        Mostrar mais ({filteredLspCatalog.length - visibleLspCatalog.length}{" "}
                        restantes)
                      </button>
                    </div>
                  ) : null}
                </div>
              )}
            </div>
          </>
        ) : activeSidebarTab === "formatting" ? (
          <>
            <div className="ide-sidebar-header clearfix">
              <span className="ide-sidebar-title">FORMATAÇÕES</span>
              <div className="ide-sidebar-actions">
                <button
                  type="button"
                  className="ide-icon-btn"
                  title="Restaurar padrões de Prettier e ESLint"
                  disabled={formattingSaving}
                  onClick={resetFormattingConfig}
                >
                  Padrão
                </button>
              </div>
            </div>

            <div className="ide-panel-body">
              {/* Ações rápidas para o arquivo aberto */}
              <div className="ide-fmt-actions-card">
                <div className="ide-fmt-actions-head clearfix">
                  <span className="ide-fmt-actions-title">Arquivo ativo</span>
                  <span className="ide-fmt-actions-file" title={activeTab ? activeTab.displayPath : ""}>
                    {activeTab ? activeTab.name : "Nenhum"}
                  </span>
                </div>
                <div className="ide-fmt-btn-row">
                  <button
                    type="button"
                    className="ide-btn ide-btn-primary ide-fmt-action-btn"
                    disabled={
                      formattingBusy ||
                      !formattingConfig.prettier.enabled ||
                      !activeTab ||
                      activeTab.kind !== "text" ||
                      !isPrettierSupportedFile(activeTab.name)
                    }
                    title="Formatar arquivo ativo com Prettier (Shift+Alt+F)"
                    onClick={handleFormatActiveWithPrettier}
                  >
                    {formattingBusy ? "Formatando..." : "Formatar (Prettier)"}
                  </button>
                  <button
                    type="button"
                    className="ide-btn ide-btn-ghost ide-fmt-action-btn"
                    disabled={
                      eslintBusy ||
                      !formattingConfig.eslint.enabled ||
                      !activeTab ||
                      activeTab.kind !== "text" ||
                      !isEslintSupportedFile(activeTab.name)
                    }
                    title="Aplicar correções automáticas do ESLint (--fix)"
                    onClick={function () {
                      handleRunEslintOnActive(true);
                    }}
                  >
                    {eslintBusy ? "Analisando..." : "ESLint --fix"}
                  </button>
                  <button
                    type="button"
                    className="ide-btn ide-btn-ghost ide-fmt-action-btn"
                    disabled={
                      eslintBusy ||
                      !formattingConfig.eslint.enabled ||
                      !activeTab ||
                      activeTab.kind !== "text" ||
                      !isEslintSupportedFile(activeTab.name)
                    }
                    title="Executar análise ESLint no arquivo ativo"
                    onClick={function () {
                      handleRunEslintOnActive(false);
                    }}
                  >
                    Lint
                  </button>
                </div>
                {formattingSaving ? (
                  <div className="ide-fmt-saving-note">Salvando configurações no workspace...</div>
                ) : null}
              </div>

              {formattingError ? (
                <div className="ide-modal-error">{formattingError}</div>
              ) : null}

              {eslintWarning ? (
                <div className="ide-panel-hint">{eslintWarning}</div>
              ) : null}

              <div className="ide-ovsx-tabs">
                <button
                  type="button"
                  className={
                    "ide-ovsx-tab-btn" + (formattingSubTab === "prettier" ? " is-active" : "")
                  }
                  onClick={function () {
                    setFormattingSubTab("prettier");
                  }}
                >
                  Prettier
                </button>
                <button
                  type="button"
                  className={
                    "ide-ovsx-tab-btn" + (formattingSubTab === "eslint" ? " is-active" : "")
                  }
                  onClick={function () {
                    setFormattingSubTab("eslint");
                  }}
                >
                  ESLint
                  {activeTab &&
                  eslintDiagnosticsByPath[activeTab.relativePath] &&
                  eslintDiagnosticsByPath[activeTab.relativePath].length > 0
                    ? " (" + eslintDiagnosticsByPath[activeTab.relativePath].length + ")"
                    : ""}
                </button>
              </div>

              {formattingSubTab === "prettier" ? (
                <div>
                  <div className="ide-setting-group">
                    <label className="ide-setting-check">
                      <input
                        type="checkbox"
                        checked={formattingConfig.prettier.enabled}
                        onChange={function (e) {
                          updatePrettierOption("enabled", e.target.checked);
                        }}
                      />{" "}
                      Ativar Prettier (Shift+Alt+F)
                    </label>
                  </div>

                  <div className="ide-setting-group">
                    <label className="ide-setting-check">
                      <input
                        type="checkbox"
                        checked={formattingConfig.prettier.formatOnSave}
                        disabled={!formattingConfig.prettier.enabled}
                        onChange={function (e) {
                          updatePrettierOption("formatOnSave", e.target.checked);
                        }}
                      />{" "}
                      Formatar automaticamente ao salvar (Ctrl+S)
                    </label>
                  </div>

                  <div className="ide-setting-group">
                    <label className="ide-setting-check">
                      <input
                        type="checkbox"
                        checked={formattingConfig.prettier.useProjectConfig}
                        disabled={!formattingConfig.prettier.enabled}
                        onChange={function (e) {
                          updatePrettierOption("useProjectConfig", e.target.checked);
                        }}
                      />{" "}
                      Priorizar .prettierrc / prettier.config do projeto
                    </label>
                  </div>

                  <div className="ide-panel-section-title">REGRAS DO PRETTIER</div>

                  <div className="ide-setting-group">
                    <label className="ide-setting-check">
                      <input
                        type="checkbox"
                        checked={formattingConfig.prettier.semi}
                        disabled={!formattingConfig.prettier.enabled}
                        onChange={function (e) {
                          updatePrettierOption("semi", e.target.checked);
                        }}
                      />{" "}
                      Ponto e vírgula no final (semi)
                    </label>
                  </div>

                  <div className="ide-setting-group">
                    <label className="ide-setting-check">
                      <input
                        type="checkbox"
                        checked={formattingConfig.prettier.singleQuote}
                        disabled={!formattingConfig.prettier.enabled}
                        onChange={function (e) {
                          updatePrettierOption("singleQuote", e.target.checked);
                        }}
                      />{" "}
                      Usar aspas simples (singleQuote)
                    </label>
                  </div>

                  <div className="ide-setting-group">
                    <label className="ide-setting-check">
                      <input
                        type="checkbox"
                        checked={formattingConfig.prettier.useTabs}
                        disabled={!formattingConfig.prettier.enabled}
                        onChange={function (e) {
                          updatePrettierOption("useTabs", e.target.checked);
                        }}
                      />{" "}
                      Indentar com Tabs (useTabs)
                    </label>
                  </div>

                  <div className="ide-setting-group">
                    <label className="ide-setting-check">
                      <input
                        type="checkbox"
                        checked={formattingConfig.prettier.bracketSpacing}
                        disabled={!formattingConfig.prettier.enabled}
                        onChange={function (e) {
                          updatePrettierOption("bracketSpacing", e.target.checked);
                        }}
                      />{" "}
                      Espaço em chaves &#123; a: 1 &#125; (bracketSpacing)
                    </label>
                  </div>

                  <div className="ide-setting-group">
                    <label className="ide-setting-label">Largura da indentação (tabWidth)</label>
                    <select
                      className="ide-panel-select"
                      value={String(formattingConfig.prettier.tabWidth)}
                      disabled={!formattingConfig.prettier.enabled}
                      onChange={function (e) {
                        updatePrettierOption("tabWidth", Number(e.target.value) || 2);
                      }}
                    >
                      <option value="2">2 espaços</option>
                      <option value="4">4 espaços</option>
                      <option value="8">8 espaços</option>
                    </select>
                  </div>

                  <div className="ide-setting-group">
                    <label className="ide-setting-label">
                      Largura máxima da linha ({formattingConfig.prettier.printWidth})
                    </label>
                    <select
                      className="ide-panel-select"
                      value={String(formattingConfig.prettier.printWidth)}
                      disabled={!formattingConfig.prettier.enabled}
                      onChange={function (e) {
                        updatePrettierOption("printWidth", Number(e.target.value) || 80);
                      }}
                    >
                      <option value="80">80 colunas (padrão)</option>
                      <option value="100">100 colunas</option>
                      <option value="120">120 colunas</option>
                      <option value="140">140 colunas</option>
                    </select>
                  </div>

                  <div className="ide-setting-group">
                    <label className="ide-setting-label">Vírgula final (trailingComma)</label>
                    <select
                      className="ide-panel-select"
                      value={formattingConfig.prettier.trailingComma}
                      disabled={!formattingConfig.prettier.enabled}
                      onChange={function (e) {
                        var v = e.target.value;
                        updatePrettierOption(
                          "trailingComma",
                          v === "all" || v === "none" ? v : "es5"
                        );
                      }}
                    >
                      <option value="all">all (todas)</option>
                      <option value="es5">es5 (objetos e arrays)</option>
                      <option value="none">none (nenhuma)</option>
                    </select>
                  </div>

                  <div className="ide-setting-group">
                    <label className="ide-setting-label">Parênteses em Arrow (arrowParens)</label>
                    <select
                      className="ide-panel-select"
                      value={formattingConfig.prettier.arrowParens}
                      disabled={!formattingConfig.prettier.enabled}
                      onChange={function (e) {
                        updatePrettierOption(
                          "arrowParens",
                          e.target.value === "avoid" ? "avoid" : "always"
                        );
                      }}
                    >
                      <option value="always">always — (x) =&gt; x</option>
                      <option value="avoid">avoid — x =&gt; x</option>
                    </select>
                  </div>

                  <div className="ide-setting-group">
                    <label className="ide-setting-label">Quebra de linha (endOfLine)</label>
                    <select
                      className="ide-panel-select"
                      value={formattingConfig.prettier.endOfLine}
                      disabled={!formattingConfig.prettier.enabled}
                      onChange={function (e) {
                        var v = e.target.value;
                        updatePrettierOption(
                          "endOfLine",
                          v === "crlf" || v === "auto" ? v : "lf"
                        );
                      }}
                    >
                      <option value="lf">LF (\n)</option>
                      <option value="crlf">CRLF (\r\n)</option>
                      <option value="auto">Auto</option>
                    </select>
                  </div>
                </div>
              ) : (
                <div>
                  <div className="ide-setting-group">
                    <label className="ide-setting-check">
                      <input
                        type="checkbox"
                        checked={formattingConfig.eslint.enabled}
                        onChange={function (e) {
                          updateEslintOption("enabled", e.target.checked);
                        }}
                      />{" "}
                      Ativar ESLint (JS, JSX, TS, TSX)
                    </label>
                  </div>

                  <div className="ide-setting-group">
                    <label className="ide-setting-check">
                      <input
                        type="checkbox"
                        checked={formattingConfig.eslint.lintOnChange}
                        disabled={!formattingConfig.eslint.enabled}
                        onChange={function (e) {
                          updateEslintOption("lintOnChange", e.target.checked);
                        }}
                      />{" "}
                      Analisar automaticamente ao abrir/editar
                    </label>
                  </div>

                  <div className="ide-setting-group">
                    <label className="ide-setting-check">
                      <input
                        type="checkbox"
                        checked={formattingConfig.eslint.fixOnSave}
                        disabled={!formattingConfig.eslint.enabled}
                        onChange={function (e) {
                          updateEslintOption("fixOnSave", e.target.checked);
                        }}
                      />{" "}
                      Corrigir automaticamente ao salvar (--fix)
                    </label>
                  </div>

                  <div className="ide-setting-group">
                    <label className="ide-setting-check">
                      <input
                        type="checkbox"
                        checked={formattingConfig.eslint.useProjectConfig}
                        disabled={!formattingConfig.eslint.enabled}
                        onChange={function (e) {
                          updateEslintOption("useProjectConfig", e.target.checked);
                        }}
                      />{" "}
                      Priorizar eslint.config.* do projeto
                    </label>
                  </div>

                  <div className="ide-panel-section-title">REGRAS PADRÃO DO ESLINT</div>

                  <div className="ide-setting-group">
                    <label className="ide-setting-label">no-unused-vars</label>
                    <select
                      className="ide-panel-select"
                      value={formattingConfig.eslint.rules.noUnusedVars}
                      disabled={!formattingConfig.eslint.enabled}
                      onChange={function (e) {
                        var v = e.target.value;
                        updateEslintRule(
                          "noUnusedVars",
                          v === "error" || v === "off" ? v : "warn"
                        );
                      }}
                    >
                      <option value="warn">Aviso (warn)</option>
                      <option value="error">Erro (error)</option>
                      <option value="off">Desativada (off)</option>
                    </select>
                  </div>

                  <div className="ide-setting-group">
                    <label className="ide-setting-label">eqeqeq (=== / !==)</label>
                    <select
                      className="ide-panel-select"
                      value={formattingConfig.eslint.rules.eqeqeq}
                      disabled={!formattingConfig.eslint.enabled}
                      onChange={function (e) {
                        var v = e.target.value;
                        updateEslintRule(
                          "eqeqeq",
                          v === "error" || v === "off" ? v : "warn"
                        );
                      }}
                    >
                      <option value="warn">Aviso (warn)</option>
                      <option value="error">Erro (error)</option>
                      <option value="off">Desativada (off)</option>
                    </select>
                  </div>

                  <div className="ide-setting-group">
                    <label className="ide-setting-label">prefer-const</label>
                    <select
                      className="ide-panel-select"
                      value={formattingConfig.eslint.rules.preferConst}
                      disabled={!formattingConfig.eslint.enabled}
                      onChange={function (e) {
                        var v = e.target.value;
                        updateEslintRule(
                          "preferConst",
                          v === "error" || v === "off" ? v : "warn"
                        );
                      }}
                    >
                      <option value="warn">Aviso (warn)</option>
                      <option value="error">Erro (error)</option>
                      <option value="off">Desativada (off)</option>
                    </select>
                  </div>

                  <div className="ide-setting-group">
                    <label className="ide-setting-label">no-console</label>
                    <select
                      className="ide-panel-select"
                      value={formattingConfig.eslint.rules.noConsole}
                      disabled={!formattingConfig.eslint.enabled}
                      onChange={function (e) {
                        var v = e.target.value;
                        updateEslintRule(
                          "noConsole",
                          v === "error" || v === "warn" ? v : "off"
                        );
                      }}
                    >
                      <option value="off">Desativada (off)</option>
                      <option value="warn">Aviso (warn)</option>
                      <option value="error">Erro (error)</option>
                    </select>
                  </div>

                  <div className="ide-setting-group">
                    <label className="ide-setting-label">semi (ponto e vírgula)</label>
                    <select
                      className="ide-panel-select"
                      value={formattingConfig.eslint.rules.semi}
                      disabled={!formattingConfig.eslint.enabled}
                      onChange={function (e) {
                        var v = e.target.value;
                        updateEslintRule(
                          "semi",
                          v === "always" || v === "never" ? v : "off"
                        );
                      }}
                    >
                      <option value="off">Desativada (off)</option>
                      <option value="always">Sempre exigir (;)</option>
                      <option value="never">Nunca usar (;)</option>
                    </select>
                  </div>

                  <div className="ide-setting-group">
                    <label className="ide-setting-label">quotes (aspas)</label>
                    <select
                      className="ide-panel-select"
                      value={formattingConfig.eslint.rules.quotes}
                      disabled={!formattingConfig.eslint.enabled}
                      onChange={function (e) {
                        var v = e.target.value;
                        updateEslintRule(
                          "quotes",
                          v === "single" || v === "double" ? v : "off"
                        );
                      }}
                    >
                      <option value="off">Desativada (off)</option>
                      <option value="single">Aspas simples (&apos;)</option>
                      <option value="double">Aspas duplas (&quot;)</option>
                    </select>
                  </div>

                  <div className="ide-panel-section-title">
                    DIAGNÓSTICOS NO ARQUIVO ATIVO (
                    {activeTab && eslintDiagnosticsByPath[activeTab.relativePath]
                      ? eslintDiagnosticsByPath[activeTab.relativePath].length
                      : 0}
                    )
                  </div>

                  {!activeTab || activeTab.kind !== "text" ? (
                    <div className="ide-panel-empty">
                      Abra um arquivo JS/JSX/TS/TSX para ver diagnósticos do ESLint.
                    </div>
                  ) : !isEslintSupportedFile(activeTab.name) ? (
                    <div className="ide-panel-empty">
                      ESLint não se aplica a &quot;{activeTab.name}&quot;.
                    </div>
                  ) : !eslintDiagnosticsByPath[activeTab.relativePath] ||
                    eslintDiagnosticsByPath[activeTab.relativePath].length === 0 ? (
                    <div className="ide-panel-empty">
                      Nenhum problema encontrado pelo ESLint.
                    </div>
                  ) : (
                    eslintDiagnosticsByPath[activeTab.relativePath].map(function (d, idx) {
                      return (
                        <button
                          key={d.line + ":" + d.column + ":" + idx}
                          type="button"
                          className={
                            "ide-fmt-diag-btn" +
                            (d.severity === 2 ? " is-error" : " is-warn")
                          }
                          onClick={function () {
                            if (monacoHandleRef.current) {
                              monacoHandleRef.current.revealPosition(d.line, d.column);
                            }
                            setSidebarOpenMobile(false);
                          }}
                        >
                          <div className="ide-fmt-diag-top clearfix">
                            <span className="ide-fmt-diag-sev">
                              {d.severity === 2 ? "ERRO" : "AVISO"}
                            </span>
                            <span className="ide-fmt-diag-loc">
                              Ln {d.line}, Col {d.column}
                            </span>
                          </div>
                          <div className="ide-fmt-diag-msg">{d.message}</div>
                          {d.ruleId ? (
                            <div className="ide-fmt-diag-rule">{d.ruleId}</div>
                          ) : null}
                        </button>
                      );
                    })
                  )}
                </div>
              )}
            </div>
          </>
        ) : activeSidebarTab === "notes" ? (
          <IdeNotesPanel
            serviceId={service.id}
            onExportedFile={function () {
              refreshAllLoadedDirectories();
            }}
            onNotice={showNotice}
          />
        ) : activeSidebarTab === "chat" ? (
          <IdeChatPanel
            serviceId={service.id}
            openTextFiles={tabs
              .filter(function (t) {
                return t.kind === "text" && !t.loading && !t.error;
              })
              .map(function (t) {
                return {
                  relativePath: t.relativePath,
                  name: t.name,
                  content: t.content,
                };
              })}
            activeFilePath={activeTabPath}
            onFilesMutated={function (mutatedPaths) {
              refreshAllLoadedDirectories();
              for (var mi = 0; mi < mutatedPaths.length; mi++) {
                var mp = mutatedPaths[mi];
                var opened = tabsRef.current.find(function (t) {
                  return t.relativePath === mp;
                });
                if (opened && opened.kind === "text") {
                  reloadTextTab(opened);
                }
              }
            }}
            onNotice={showNotice}
          />
        ) : activeSidebarTab === "acp" ? (
          <IdeAcpPanel
            serviceId={service.id}
            openTextFiles={tabs
              .filter(function (t) {
                return t.kind === "text" && !t.loading && !t.error;
              })
              .map(function (t) {
                return {
                  relativePath: t.relativePath,
                  name: t.name,
                  content: t.content,
                };
              })}
            activeFilePath={activeTabPath}
            onFilesMutated={function (mutatedPaths) {
              refreshAllLoadedDirectories();
              for (var mi = 0; mi < mutatedPaths.length; mi++) {
                var mp = mutatedPaths[mi];
                var opened = tabsRef.current.find(function (t) {
                  return t.relativePath === mp;
                });
                if (opened && opened.kind === "text") {
                  reloadTextTab(opened);
                }
              }
            }}
            onNotice={showNotice}
          />
        ) : activeSidebarTab === "extensions" ? (
          <>
            <div className="ide-sidebar-header clearfix">
              <span className="ide-sidebar-title">Temas</span>
            </div>

            <div className="ide-panel-body">
              <div className="ide-ovsx-tabs">
                <button
                  type="button"
                  className={
                    "ide-ovsx-tab-btn" + (extViewMode === "browse" ? " is-active" : "")
                  }
                  onClick={function () {
                    setExtViewMode("browse");
                  }}
                >
                  Catálogo
                </button>
                <button
                  type="button"
                  className={
                    "ide-ovsx-tab-btn" +
                    (extViewMode === "installed" ? " is-active" : "")
                  }
                  onClick={function () {
                    setExtViewMode("installed");
                  }}
                >
                  Instalados ({installedThemeExts.length})
                </button>
              </div>

              {ovsxError ? (
                <div className="ide-modal-error">{ovsxError}</div>
              ) : null}

              {extViewMode === "browse" ? (
                <div>
                  <form
                    className="ide-ovsx-search-form"
                    onSubmit={function (e) {
                      e.preventDefault();
                      searchOpenVsx(ovsxQuery);
                    }}
                  >
                    <div className="ide-ovsx-search-input-wrap">
                      <input
                        type="text"
                        className="ide-panel-input"
                        value={ovsxQuery}
                        onChange={function (e) {
                          setOvsxQuery(e.target.value);
                        }}
                        placeholder="Buscar temas no OpenVSX (ex: dracula, github, high contrast)..."
                      />
                    </div>
                    <div className="ide-ovsx-search-actions">
                      <button
                        type="submit"
                        className="ide-btn ide-btn-primary"
                        disabled={ovsxLoading}
                      >
                        {ovsxLoading ? "Buscando..." : "Buscar Temas"}
                      </button>
                    </div>
                  </form>

                  <div className="ide-panel-hint" style={{ marginBottom: "8px" }}>
                    Catálogo OpenVSX
                  </div>

                  {ovsxLoading && ovsxResults.length === 0 ? (
                    <div className="ide-panel-empty">Consultando OpenVSX...</div>
                  ) : ovsxResults.length === 0 ? (
                    <div className="ide-panel-empty">
                      Nenhum tema encontrado no OpenVSX.
                    </div>
                  ) : (
                    ovsxResults.map(function (item) {
                      var isInstalling = installingThemeId === item.id;
                      return (
                        <div key={item.id} className="ide-ext-card">
                          <div className="ide-ovsx-item-head clearfix">
                            {item.iconUrl ? (
                              <img
                                src={item.iconUrl}
                                alt=""
                                className="ide-ovsx-icon"
                              />
                            ) : (
                              <div className="ide-ovsx-icon-fallback">
                                {item.displayName.charAt(0).toUpperCase()}
                              </div>
                            )}
                            <div className="ide-ovsx-head-info">
                              <div className="ide-ovsx-title" title={item.displayName}>
                                {item.displayName}
                              </div>
                              <div className="ide-ovsx-sub" title={item.id}>
                                {item.namespace} • v{item.version}
                              </div>
                            </div>
                          </div>

                          {item.description ? (
                            <div className="ide-ext-desc">{item.description}</div>
                          ) : null}

                          <div className="ide-ovsx-footer clearfix">
                            <span className="ide-ovsx-downloads">
                              ↓ {formatDownloadCount(item.downloadCount)}
                            </span>
                            <div className="ide-ovsx-btn-right">
                              {item.installed ? (
                                <button
                                  type="button"
                                  className="ide-btn ide-btn-ghost"
                                  onClick={function () {
                                    setExtViewMode("installed");
                                  }}
                                >
                                  Instalado
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  className="ide-btn ide-btn-primary"
                                  disabled={Boolean(installingThemeId)}
                                  onClick={function () {
                                    handleInstallOpenVsxTheme(item);
                                  }}
                                >
                                  {isInstalling ? "Instalando..." : "Instalar"}
                                </button>
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              ) : (
                <div>
                  {installedThemeExts.length === 0 ? (
                    <div className="ide-panel-hint">
                      Nenhum tema do OpenVSX instalado ainda. Pesquise na aba{" "}
                      <strong>OpenVSX</strong> para instalar temas.
                    </div>
                  ) : (
                    installedThemeExts.map(function (ext) {
                      var isRemoving = removingThemeId === ext.id;
                      return (
                        <div key={ext.id} className="ide-ext-card">
                          <div className="ide-ovsx-item-head clearfix">
                            {ext.iconUrl ? (
                              <img
                                src={ext.iconUrl}
                                alt=""
                                className="ide-ovsx-icon"
                              />
                            ) : (
                              <div className="ide-ovsx-icon-fallback">
                                {ext.displayName.charAt(0).toUpperCase()}
                              </div>
                            )}
                            <div className="ide-ovsx-head-info">
                              <div className="ide-ovsx-title">{ext.displayName}</div>
                              <div className="ide-ovsx-sub">
                                {ext.namespace} • v{ext.version}
                              </div>
                            </div>
                          </div>

                          <div className="ide-ovsx-variants">
                            {ext.themes.map(function (variant) {
                              var isCurrent = editorSettings.theme === variant.id;
                              return (
                                <button
                                  key={variant.id}
                                  type="button"
                                  className={
                                    "ide-ovsx-variant-btn" +
                                    (isCurrent ? " is-active" : "")
                                  }
                                  onClick={function () {
                                    updateEditorSetting("theme", variant.id);
                                    showNotice('Tema "' + variant.label + '" aplicado.');
                                  }}
                                >
                                  <span>
                                    {isCurrent ? "✓ " : ""}
                                    {variant.label}
                                  </span>
                                  {variant.isHighContrast ? (
                                    <span className="ide-ext-hc-tag">
                                      Alto Contraste
                                    </span>
                                  ) : null}
                                </button>
                              );
                            })}
                          </div>

                          <div className="ide-ovsx-footer clearfix">
                            <span className="ide-ovsx-downloads">
                              {ext.themes.length} tema(s)
                            </span>
                            <div className="ide-ovsx-btn-right">
                              <button
                                type="button"
                                className="ide-btn ide-btn-danger"
                                disabled={isRemoving}
                                onClick={function () {
                                  handleUninstallOpenVsxTheme(ext);
                                }}
                              >
                                {isRemoving ? "Removendo..." : "Remover"}
                              </button>
                            </div>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              )}
            </div>
          </>
        ) : (
          <>
            <div className="ide-sidebar-header clearfix">
              <span className="ide-sidebar-title">CONFIGURAÇÕES</span>
              <div className="ide-sidebar-actions">
                <button
                  type="button"
                  className="ide-icon-btn"
                  title="Restaurar padrões"
                  onClick={resetEditorSettings}
                >
                  Padrão
                </button>
              </div>
            </div>

            <div className="ide-panel-body">
              <div className="ide-setting-group">
                <label className="ide-setting-label">
                  Tamanho da fonte ({editorSettings.fontSize}px)
                </label>
                <input
                  type="range"
                  min={11}
                  max={22}
                  step={1}
                  className="ide-setting-range"
                  value={editorSettings.fontSize}
                  onChange={function (e) {
                    updateEditorSetting("fontSize", Number(e.target.value) || 13);
                  }}
                />
              </div>

              <div className="ide-setting-group">
                <label className="ide-setting-label">Tema da IDE e Editor</label>
                <select
                  className="ide-panel-select"
                  value={editorSettings.theme}
                  onChange={function (e) {
                    updateEditorSetting("theme", e.target.value || "vs-dark");
                  }}
                >
                  <optgroup label="Temas Nativos">
                    {BUILTIN_IDE_THEMES.map(function (bt) {
                      return (
                        <option key={bt.id} value={bt.id}>
                          {bt.label}
                        </option>
                      );
                    })}
                  </optgroup>
                  {allInstalledVariants.length > 0 ? (
                    <optgroup label="Temas OpenVSX">
                      {allInstalledVariants.map(function (v) {
                        return (
                          <option key={v.id} value={v.id}>
                            {v.label}
                            {v.isHighContrast ? " [Alto Contraste]" : ""}
                          </option>
                        );
                      })}
                    </optgroup>
                  ) : null}
                </select>
              </div>

              <div className="ide-setting-group">
                <label className="ide-setting-label">Indentação (Tab Size)</label>
                <select
                  className="ide-panel-select"
                  value={String(editorSettings.tabSize)}
                  onChange={function (e) {
                    updateEditorSetting("tabSize", e.target.value === "4" ? 4 : 2);
                  }}
                >
                  <option value="2">2 espaços</option>
                  <option value="4">4 espaços</option>
                </select>
              </div>

              <div className="ide-setting-group">
                <label className="ide-setting-label">Quebra de linha (Word Wrap)</label>
                <select
                  className="ide-panel-select"
                  value={editorSettings.wordWrap}
                  onChange={function (e) {
                    updateEditorSetting(
                      "wordWrap",
                      e.target.value === "on" ? "on" : "off"
                    );
                  }}
                >
                  <option value="off">Desativada</option>
                  <option value="on">Ativada</option>
                </select>
              </div>

              <div className="ide-setting-group">
                <label className="ide-setting-label">Números de linha</label>
                <select
                  className="ide-panel-select"
                  value={editorSettings.lineNumbers}
                  onChange={function (e) {
                    var v = e.target.value;
                    updateEditorSetting(
                      "lineNumbers",
                      v === "relative" || v === "off" ? v : "on"
                    );
                  }}
                >
                  <option value="on">Normal</option>
                  <option value="relative">Relativo</option>
                  <option value="off">Oculto</option>
                </select>
              </div>

              <div className="ide-setting-group">
                <label className="ide-setting-label">Espaços em branco</label>
                <select
                  className="ide-panel-select"
                  value={editorSettings.renderWhitespace}
                  onChange={function (e) {
                    var v = e.target.value;
                    updateEditorSetting(
                      "renderWhitespace",
                      v === "all" || v === "none" ? v : "selection"
                    );
                  }}
                >
                  <option value="selection">Apenas na seleção</option>
                  <option value="all">Mostrar todos</option>
                  <option value="none">Ocultar</option>
                </select>
              </div>

              <div className="ide-setting-group">
                <label className="ide-setting-check">
                  <input
                    type="checkbox"
                    checked={editorSettings.minimap}
                    onChange={function (e) {
                      updateEditorSetting("minimap", e.target.checked);
                    }}
                  />
                  <span>Exibir minimapa no editor</span>
                </label>
              </div>
            </div>
          </>
        )}
      </aside>

      {/* Área principal: Abas + Editor Monaco / Preview de Mídia */}
      <main
        className={
          "ide-main" +
          (!sidebarCollapsed &&
          (activeSidebarTab === "chat" ||
            activeSidebarTab === "acp" ||
            activeSidebarTab === "notes")
            ? " is-chat-wide"
            : "")
        }
      >
        <div className="ide-tabs-bar">
          {tabs.length === 0 ? (
            <div className="ide-tabs-placeholder">Nenhum arquivo aberto</div>
          ) : (
            tabs.map(function (tab) {
              var isActive = tab.relativePath === activeTabPath;
              var isDirty =
                tab.kind === "text" &&
                !tab.loading &&
                tab.content !== tab.savedContent;

              return (
                <div
                  key={tab.relativePath}
                  className={"ide-tab" + (isActive ? " is-active" : "")}
                  title={tab.displayPath}
                  onClick={function () {
                    setActiveTabPath(tab.relativePath);
                    setSelectedTreePath(tab.relativePath);
                    setImageZoomActual(false);
                  }}
                >
                  <IdeEntryIcon kind={tab.kind} />
                  <span className="ide-tab-label">{tab.name}</span>
                  {tab.recoveryConflict ? (
                    <span
                      className="ide-tab-conflict"
                      title="Aviso: arquivo sofreu edição externa desde suas alterações em cache"
                    >
                      ⚠
                    </span>
                  ) : null}
                  {isDirty ? (
                    <span
                      className="ide-tab-dirty"
                      title={
                        tab.recoveredFromCache
                          ? "Alterações recuperadas do cache local (não salvo)"
                          : "Alterações não salvas"
                      }
                    >
                      ●
                    </span>
                  ) : null}
                  <button
                    type="button"
                    className="ide-tab-close"
                    title="Fechar aba"
                    onClick={function (e) {
                      closeTab(tab.relativePath, e);
                    }}
                  >
                    ×
                  </button>
                </div>
              );
            })
          )}
        </div>

        <div
          className={
            "ide-stage" +
            (activeTab && activeTab.recoveryConflict ? " has-recovery-banner" : "")
          }
          style={terminalOpen ? { bottom: terminalHeight + "px" } : undefined}
        >
          {activeTab && activeTab.recoveryConflict ? (
            <div className="ide-recovery-banner clearfix" role="alert">
              <div className="ide-recovery-banner-text">
                <strong>Aviso:</strong> o arquivo &quot;{activeTab.name}&quot; sofreu uma
                edição externa desde suas alterações locais em cache.
              </div>
              <div className="ide-recovery-banner-actions">
                <button
                  type="button"
                  className="ide-btn ide-btn-primary"
                  onClick={function () {
                    if (activeTab) {
                      handleApplyRecoveryDraft(activeTab.relativePath);
                    }
                  }}
                >
                  Aplicar cache local
                </button>
                <button
                  type="button"
                  className="ide-btn ide-btn-ghost"
                  onClick={function () {
                    if (activeTab) {
                      handleDiscardRecoveryDraft(activeTab.relativePath);
                    }
                  }}
                >
                  Manter versão atual
                </button>
              </div>
            </div>
          ) : null}

          {/* Monaco Editor mantido montado permanentemente com modelos em cache por arquivo */}
          <MonacoEditor
            ref={monacoHandleRef}
            visible={Boolean(
              activeTab &&
                activeTab.kind === "text" &&
                !activeTab.loading &&
                !activeTab.error
            )}
            serviceId={service.id}
            serviceName={service.name}
            openedContainerPath={openedFolderDisplay}
            baseRelativePath={baseRelativePath}
            lspServers={lspServers}
            customThemes={allInstalledVariants}
            displayPath={
              activeTab && activeTab.kind === "text" && !activeTab.loading && !activeTab.error
                ? activeTab.displayPath
                : null
            }
            value={
              activeTab && activeTab.kind === "text" && !activeTab.loading
                ? activeTab.content
                : ""
            }
            language={
              activeTab && activeTab.kind === "text"
                ? detectMonacoLanguage(activeTab.name)
                : "plaintext"
            }
            editorSettings={editorSettings}
            prettierEnabled={formattingConfig.prettier.enabled}
            layoutSignal={layoutSignal}
            onChange={function (nextValue) {
              var targetRel = activeTabPathRef.current || "";
              if (!targetRel) return;
              var curTab = tabsRef.current.find(function (t) {
                return t.relativePath === targetRel;
              });
              if (curTab && curTab.kind === "text" && !curTab.loading && !curTab.recoveryConflict) {
                scheduleRecoveryDraftSave(targetRel, curTab.savedContent, nextValue);
              }
              setTabs(function (prev) {
                return prev.map(function (t) {
                  return t.relativePath === targetRel
                    ? { ...t, content: nextValue }
                    : t;
                });
              });
            }}
            onSave={saveActiveTab}
            onFormatDocument={handleMonacoFormatDocument}
            onLspStatus={setLspStatus}
            onOpenUri={function (targetDisplayPath, lineNum, colNum) {
              var rel = normalizeInitialRelativePath(
                targetDisplayPath,
                displayRoot,
                ""
              );
              if (!rel) return;
              var fname = getBaseName(rel);
              openFileEntry(
                {
                  name: fname,
                  relativePath: rel,
                  displayPath: displayRoot.replace(/\/+$/, "") + "/" + rel,
                  isDirectory: false,
                  size: 0,
                  mtimeMs: Date.now(),
                  kind: detectKindByName(fname),
                },
                undefined,
                { line: lineNum, col: colNum }
              );
            }}
          />

          {!activeTab ? (
            <div className="ide-welcome">
              <div className="ide-welcome-inner">
                <h1 className="ide-welcome-title">Starlight IDE</h1>
                <p className="ide-welcome-sub">
                  Serviço <strong>{service.name}</strong> — pasta aberta{" "}
                  <code>{openedFolderDisplay}</code>
                </p>
                <div className="ide-welcome-hints">
                  <div>• Clique em um arquivo no explorador para editar ou visualizar</div>
                  <div>• Suporte integrado para Monaco Editor + LSP, imagens e vídeos</div>
                  <div>• Use <strong>Ctrl+S</strong> para salvar e <strong>Ctrl+Click / F12</strong> para ir à definição</div>
                  <div>
                    • Clique com o <strong>botão direito</strong> (ou{" "}
                    <strong>clique longo</strong> em celular/tablet) em arquivos e pastas
                    para abrir o menu de contexto
                  </div>
                </div>
              </div>
            </div>
          ) : activeTab.loading ? (
            <div className="ide-center-msg">Carregando {activeTab.name}...</div>
          ) : activeTab.error ? (
            <div className="ide-center-msg">
              <div className="ide-boot-error">{activeTab.error}</div>
              <button
                type="button"
                className="ide-btn ide-btn-primary"
                onClick={function () {
                  if (activeTab) reloadTextTab(activeTab);
                }}
              >
                Tentar novamente
              </button>
            </div>
          ) : activeTab.kind === "text" ? null : activeTab.kind === "image" ? (
            <div className="ide-media-view">
              <div className="ide-media-toolbar clearfix">
                <span className="ide-media-path">{activeTab.displayPath}</span>
                <div className="ide-media-actions">
                  <button
                    type="button"
                    className="ide-btn ide-btn-ghost"
                    onClick={function () {
                      setImageZoomActual(!imageZoomActual);
                    }}
                  >
                    {imageZoomActual ? "Ajustar à tela" : "Tamanho real (100%)"}
                  </button>
                  <a
                    className="ide-btn ide-btn-ghost"
                    href={activeRawUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    Abrir original
                  </a>
                </div>
              </div>
              <div className="ide-media-canvas">
                <div className="ide-media-canvas-inner">
                  <img
                    src={activeRawUrl}
                    alt={activeTab.name}
                    className={
                      "ide-preview-img" + (imageZoomActual ? " is-actual" : "")
                    }
                  />
                </div>
              </div>
            </div>
          ) : activeTab.kind === "video" ? (
            <div className="ide-media-view">
              <div className="ide-media-toolbar clearfix">
                <span className="ide-media-path">{activeTab.displayPath}</span>
                <div className="ide-media-actions">
                  <a
                    className="ide-btn ide-btn-ghost"
                    href={activeRawUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    Abrir original
                  </a>
                </div>
              </div>
              <div className="ide-media-canvas">
                <div className="ide-media-canvas-inner">
                  <video
                    key={activeTab.relativePath}
                    controls
                    playsInline
                    preload="metadata"
                    className="ide-preview-video"
                    src={activeRawUrl}
                  />
                </div>
              </div>
            </div>
          ) : (
            <div className="ide-center-msg">
              <div className="ide-binary-card">
                <div className="ide-binary-title">{activeTab.name}</div>
                <div className="ide-binary-sub">
                  Arquivo binário ({formatFileSize(activeTab.size)}) — visualização
                  textual não suportada.
                </div>
                <button
                  type="button"
                  className="ide-btn ide-btn-primary"
                  onClick={function () {
                    if (!activeTab) return;
                    handleDownloadEntry({
                      name: activeTab.name,
                      relativePath: activeTab.relativePath,
                      displayPath: activeTab.displayPath,
                      isDirectory: false,
                      size: activeTab.size,
                      mtimeMs: 0,
                      kind: "binary",
                    });
                  }}
                >
                  Fazer Download
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Painel inferior do Terminal conectado ao container shell da IDE */}
        <section
          className="ide-terminal-panel"
          style={
            terminalOpen
              ? { height: terminalHeight + "px" }
              : { display: "none" }
          }
          aria-label="Terminal da IDE"
        >
          <div
            className="ide-terminal-resizer"
            title="Arraste para redimensionar o terminal"
            onMouseDown={handleTerminalResizerMouseDown}
          />
          <div className="ide-terminal-header clearfix">
            <div className="ide-terminal-tabs">
              {terminalTabs.map(function (term) {
                var isAct = term.id === activeTerminalId;
                return (
                  <div
                    key={term.id}
                    className={"ide-terminal-tab" + (isAct ? " is-active" : "")}
                    onClick={function () {
                      setActiveTerminalId(term.id);
                    }}
                  >
                    <span
                      className={
                        "ide-term-dot " +
                        (term.status === "ready"
                          ? "is-ready"
                          : term.status === "connecting"
                            ? "is-connecting"
                            : "is-error")
                      }
                    />
                    <span className="ide-terminal-tab-label">{term.title}</span>
                    <button
                      type="button"
                      className="ide-tab-close"
                      title="Fechar terminal"
                      onClick={function (e) {
                        closeTerminalTab(term.id, e);
                      }}
                    >
                      ×
                    </button>
                  </div>
                );
              })}
            </div>

            <div className="ide-terminal-actions">
              <button
                type="button"
                className="ide-icon-btn"
                title="Abrir novo terminal"
                onClick={createNewTerminalTab}
              >
                + Novo
              </button>
              {activeTerminalId !== null ? (
                <button
                  type="button"
                  className="ide-icon-btn"
                  title="Reconectar terminal atual"
                  onClick={function () {
                    if (activeTerminalId !== null) {
                      reconnectTerminalTab(activeTerminalId);
                    }
                  }}
                >
                  ↻
                </button>
              ) : null}
              <button
                type="button"
                className="ide-icon-btn"
                title="Ocultar painel do terminal"
                onClick={function () {
                  setTerminalOpen(false);
                  setLayoutSignal(function (n) {
                    return n + 1;
                  });
                }}
              >
                ✕
              </button>
            </div>
          </div>

          <div className="ide-terminal-body">
            {terminalTabs.map(function (term) {
              return (
                <IdeTerminal
                  key={term.id}
                  serviceId={service.id}
                  baseRelativePath={baseRelativePath}
                  visible={terminalOpen && term.id === activeTerminalId}
                  height={terminalHeight}
                  palette={activeThemePalette}
                  isLightTheme={activeThemeIsLight}
                  reconnectNonce={term.reconnectNonce}
                  onStatusChange={function (st) {
                    updateTerminalTabStatus(term.id, st);
                  }}
                />
              );
            })}
          </div>
        </section>
      </main>

      {/* Barra de status inferior */}
      <footer className="ide-statusbar clearfix">
        <div className="ide-statusbar-left">
          <button
            type="button"
            className="ide-statusbar-term-btn"
            onClick={toggleTerminalPanel}
            title="Alternar Terminal (Ctrl+`)"
          >
            &gt;_ Terminal
          </button>
          <span>{activeTab ? activeTab.displayPath : openedFolderDisplay}</span>
          {clipboard ? (
            <span className="ide-statusbar-clip">
              | {clipboard.mode === "copy" ? "Copiado" : "Recortado"}: {clipboard.label}
            </span>
          ) : null}
        </div>
        <div className="ide-statusbar-right">
          {formattingConfig.eslint.enabled &&
          activeTab &&
          activeTab.kind === "text" &&
          isEslintSupportedFile(activeTab.name) ? (
            <button
              type="button"
              className={
                "ide-statusbar-fmt-btn" +
                ((eslintDiagnosticsByPath[activeTab.relativePath] || []).length > 0
                  ? " has-issues"
                  : "")
              }
              title="Abrir aba Formatações (ESLint)"
              onClick={function () {
                setActiveSidebarTab("formatting");
                setFormattingSubTab("eslint");
                setSidebarCollapsed(false);
              }}
            >
              ESLint:{" "}
              {(eslintDiagnosticsByPath[activeTab.relativePath] || []).length === 0
                ? "OK"
                : (eslintDiagnosticsByPath[activeTab.relativePath] || []).length +
                  " aviso(s)"}
            </button>
          ) : null}
          {formattingConfig.prettier.enabled &&
          activeTab &&
          activeTab.kind === "text" &&
          isPrettierSupportedFile(activeTab.name) ? (
            <button
              type="button"
              className="ide-statusbar-fmt-btn"
              title="Formatar arquivo com Prettier (Shift+Alt+F)"
              disabled={formattingBusy}
              onClick={handleFormatActiveWithPrettier}
            >
              {formattingBusy ? "Prettier..." : "Prettier"}
            </button>
          ) : null}
          {lspStatus.state === "ready" && lspStatus.serverName ? (
            <span className="ide-statusbar-lsp is-ready" title="Language Server conectado">
              ● LSP: {lspStatus.serverName}
            </span>
          ) : lspStatus.state === "connecting" && lspStatus.serverName ? (
            <span className="ide-statusbar-lsp is-connecting" title="Conectando ao Language Server">
              ◌ LSP: {lspStatus.serverName}...
            </span>
          ) : lspStatus.state === "error" && lspStatus.serverName ? (
            <span className="ide-statusbar-lsp is-error" title="Falha na conexão LSP">
              ○ LSP: Desconectado
            </span>
          ) : null}
          <span>{activeLangLabel}</span>
          {activeTab && activeTab.kind === "text" ? (
            <span>
              {" "}
              • UTF-8 • {activeTabDirty ? "Modificado" : "Salvo"}
            </span>
          ) : null}
        </div>
      </footer>

      {/* Menu de Contexto (botão direito em PC/Chromebook ou clique longo em mobile/tablet) */}
      {contextMenu ? (
        <div
          className="ide-context-menu"
          style={{ left: contextMenu.x + "px", top: contextMenu.y + "px" }}
          onClick={function (e) {
            e.stopPropagation();
          }}
          onContextMenu={function (e) {
            e.preventDefault();
          }}
        >
          {contextMenu.entry === null ? (
            <>
              <button
                type="button"
                className="ide-ctx-item"
                onClick={function () {
                  openCreateModal("touch", baseRelativePath);
                }}
              >
                Novo Arquivo
              </button>
              <button
                type="button"
                className="ide-ctx-item"
                onClick={function () {
                  openCreateModal("mkdir", baseRelativePath);
                }}
              >
                Nova Pasta
              </button>
              {clipboard ? (
                <button
                  type="button"
                  className="ide-ctx-item"
                  onClick={function () {
                    handlePasteInto(baseRelativePath);
                  }}
                >
                  {baseRelativePath ? "Colar nesta pasta" : "Colar na raiz"}
                </button>
              ) : null}
              <div className="ide-ctx-divider" />
              <button
                type="button"
                className="ide-ctx-item"
                onClick={function () {
                  setContextMenu(null);
                  refreshAllLoadedDirectories();
                }}
              >
                Atualizar
              </button>
            </>
          ) : contextMenu.entry.isDirectory ? (
            <>
              <button
                type="button"
                className="ide-ctx-item"
                onClick={function () {
                  var entry = contextMenu.entry;
                  setContextMenu(null);
                  if (entry) toggleDirectory(entry);
                }}
              >
                {expandedDirs[contextMenu.entry.relativePath]
                  ? "Recolher Pasta"
                  : "Abrir Pasta"}
              </button>
              <button
                type="button"
                className="ide-ctx-item"
                onClick={function () {
                  if (contextMenu.entry) {
                    openCreateModal("touch", contextMenu.entry.relativePath);
                  }
                }}
              >
                Novo Arquivo aqui
              </button>
              <button
                type="button"
                className="ide-ctx-item"
                onClick={function () {
                  if (contextMenu.entry) {
                    openCreateModal("mkdir", contextMenu.entry.relativePath);
                  }
                }}
              >
                Nova Pasta aqui
              </button>
              {clipboard ? (
                <button
                  type="button"
                  className="ide-ctx-item"
                  onClick={function () {
                    if (contextMenu.entry) {
                      handlePasteInto(contextMenu.entry.relativePath);
                    }
                  }}
                >
                  Colar aqui
                </button>
              ) : null}
              <div className="ide-ctx-divider" />
              <button
                type="button"
                className="ide-ctx-item"
                onClick={function () {
                  if (contextMenu.entry) openRenameModal(contextMenu.entry);
                }}
              >
                Renomear
              </button>
              <button
                type="button"
                className="ide-ctx-item"
                onClick={function () {
                  if (contextMenu.entry) {
                    handleClipboardAction("copy", contextMenu.entry);
                  }
                }}
              >
                Copiar
              </button>
              <button
                type="button"
                className="ide-ctx-item"
                onClick={function () {
                  if (contextMenu.entry) {
                    handleClipboardAction("cut", contextMenu.entry);
                  }
                }}
              >
                Recortar
              </button>
              <button
                type="button"
                className="ide-ctx-item"
                onClick={function () {
                  if (contextMenu.entry) handleDownloadEntry(contextMenu.entry);
                }}
              >
                Download (.zip)
              </button>
              <div className="ide-ctx-divider" />
              <button
                type="button"
                className="ide-ctx-item is-danger"
                onClick={function () {
                  if (contextMenu.entry) openDeleteModal(contextMenu.entry);
                }}
              >
                Excluir
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="ide-ctx-item"
                onClick={function () {
                  var entry = contextMenu.entry;
                  setContextMenu(null);
                  if (entry) openFileEntry(entry);
                }}
              >
                Abrir
              </button>
              <div className="ide-ctx-divider" />
              <button
                type="button"
                className="ide-ctx-item"
                onClick={function () {
                  if (contextMenu.entry) openRenameModal(contextMenu.entry);
                }}
              >
                Renomear
              </button>
              <button
                type="button"
                className="ide-ctx-item"
                onClick={function () {
                  if (contextMenu.entry) {
                    handleClipboardAction("copy", contextMenu.entry);
                  }
                }}
              >
                Copiar
              </button>
              <button
                type="button"
                className="ide-ctx-item"
                onClick={function () {
                  if (contextMenu.entry) {
                    handleClipboardAction("cut", contextMenu.entry);
                  }
                }}
              >
                Recortar
              </button>
              <button
                type="button"
                className="ide-ctx-item"
                onClick={function () {
                  if (contextMenu.entry) handleDownloadEntry(contextMenu.entry);
                }}
              >
                Download
              </button>
              <div className="ide-ctx-divider" />
              <button
                type="button"
                className="ide-ctx-item is-danger"
                onClick={function () {
                  if (contextMenu.entry) openDeleteModal(contextMenu.entry);
                }}
              >
                Excluir
              </button>
            </>
          )}
        </div>
      ) : null}

      {/* Modal para Novo Arquivo / Nova Pasta / Renomear / Excluir */}
      {modal ? (
        <div
          className="ide-modal-overlay"
          onClick={function () {
            if (!modal.busy) setModal(null);
          }}
        >
          <div
            className="ide-modal-box"
            onClick={function (e) {
              e.stopPropagation();
            }}
          >
            <div className="ide-modal-title">
              {modal.type === "touch"
                ? "Novo Arquivo"
                : modal.type === "mkdir"
                  ? "Nova Pasta"
                  : modal.type === "rename"
                    ? "Renomear Item"
                    : "Confirmar Exclusão"}
            </div>
            <form onSubmit={handleModalSubmit}>
              {modal.type === "delete" ? (
                <p className="ide-modal-text">
                  Deseja excluir permanentemente{" "}
                  <strong>
                    {modal.targetEntry ? modal.targetEntry.displayPath : modal.value}
                  </strong>
                  ?
                </p>
              ) : (
                <div className="ide-modal-field">
                  <label className="ide-modal-label">
                    {modal.type === "touch"
                      ? "Nome do arquivo"
                      : modal.type === "mkdir"
                        ? "Nome da pasta"
                        : "Novo nome"}
                  </label>
                  <input
                    type="text"
                    className="ide-modal-input"
                    autoFocus
                    value={modal.value}
                    onChange={function (e) {
                      var val = e.target.value;
                      setModal(function (prev) {
                        return prev ? { ...prev, value: val } : null;
                      });
                    }}
                    placeholder={
                      modal.type === "touch" ? "ex: index.ts" : "ex: components"
                    }
                  />
                  {modal.targetDir ? (
                    <div className="ide-modal-hint">
                      Destino: {displayRoot.replace(/\/+$/, "")}/{modal.targetDir}
                    </div>
                  ) : null}
                </div>
              )}

              {modal.error ? (
                <div className="ide-modal-error">{modal.error}</div>
              ) : null}

              <div className="ide-modal-actions">
                <button
                  type="button"
                  className="ide-btn ide-btn-ghost"
                  disabled={modal.busy}
                  onClick={function () {
                    setModal(null);
                  }}
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  className={
                    "ide-btn " +
                    (modal.type === "delete" ? "ide-btn-danger" : "ide-btn-primary")
                  }
                  disabled={modal.busy}
                >
                  {modal.busy
                    ? "Processando..."
                    : modal.type === "delete"
                      ? "Excluir"
                      : "Confirmar"}
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}
    </div>
  );
}
