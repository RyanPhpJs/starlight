import React, { useEffect, useImperativeHandle, useRef, useState } from "react";
import {
  displayPathToFileUri,
  ExtensionHost,
  fileUriToDisplayPath,
  type LspServerCapability,
  type LspStatusInfo,
} from "vscode-languageclient";
import { createIdeLspPlugins } from "../plugins/lspPlugins";
import {
  getBuiltinTextMateRules,
  MonacoTextMateBridge,
  preloadTextMateWasm,
  type TextMateThemeInput,
  type TextMateThemeRule,
} from "../lib/monacoTextmate";

declare global {
  interface Window {
    monaco?: any;
    require?: any;
    MonacoEnvironment?: {
      getWorkerUrl?: (workerId: string, label: string) => string;
    };
  }
}

export function detectMonacoLanguage(filename: string): string {
  var lower = (filename || "").toLowerCase();
  if (lower === "dockerfile" || lower.indexOf("dockerfile.") === 0) return "dockerfile";
  if (lower === "makefile") return "shell";
  if (lower === ".env" || lower.indexOf(".env.") === 0) return "ini";

  var dotIdx = lower.lastIndexOf(".");
  if (dotIdx === -1) return "plaintext";
  var ext = lower.slice(dotIdx + 1);

  var map: Record<string, string> = {
    js: "javascript",
    mjs: "javascript",
    cjs: "javascript",
    jsx: "javascript",
    ts: "typescript",
    tsx: "typescript",
    json: "json",
    jsonc: "json",
    html: "html",
    htm: "html",
    css: "css",
    scss: "scss",
    sass: "scss",
    less: "less",
    md: "markdown",
    markdown: "markdown",
    yml: "yaml",
    yaml: "yaml",
    xml: "xml",
    svg: "xml",
    sql: "sql",
    sh: "shell",
    bash: "shell",
    zsh: "shell",
    py: "python",
    php: "php",
    rb: "ruby",
    go: "go",
    rs: "rust",
    java: "java",
    c: "c",
    h: "c",
    cpp: "cpp",
    hpp: "cpp",
    cs: "csharp",
    ini: "ini",
    conf: "ini",
    toml: "ini",
    graphql: "graphql",
    gql: "graphql",
    prisma: "prisma",
    zmodel: "zmodel",
    svelte: "svelte",
    vue: "vue",
    astro: "astro",
    sol: "solidity",
    elm: "elm",
    purs: "purescript",
    vim: "vim",
    awk: "awk",
    dot: "dot",
    gv: "dot",
    zig: "zig",
    lua: "lua",
    r: "r",
    bat: "bat",
    ps1: "powershell",
  };

  return map[ext] || "plaintext";
}

function ensureMonacoLanguageRegistered(monaco: any, langId: string): void {
  if (!monaco || !monaco.languages || !langId || langId === "plaintext") return;
  try {
    var registered =
      typeof monaco.languages.getLanguages === "function"
        ? monaco.languages.getLanguages()
        : [];
    for (var i = 0; i < registered.length; i++) {
      if (registered[i] && registered[i].id === langId) {
        return;
      }
    }
    if (typeof monaco.languages.register === "function") {
      monaco.languages.register({ id: langId });
    }
  } catch (_e) {
    // ignora
  }
}

var monacoLoaderPromise: Promise<any> | null = null;

export function preloadMonacoAmd(): Promise<any> {
  preloadTextMateWasm();
  if (window.monaco && window.monaco.editor) {
    return Promise.resolve(window.monaco);
  }
  if (monacoLoaderPromise) {
    return monacoLoaderPromise;
  }

  monacoLoaderPromise = new Promise(function (resolve, reject) {
    var origin = window.location.origin;
    var vendorBase =
      (typeof (window as any).__IDE_VENDOR_BASE__ === "string" &&
        (window as any).__IDE_VENDOR_BASE__) ||
      "/vendor";
    var monacoBase = vendorBase + "/monaco";
    window.MonacoEnvironment = {
      getWorkerUrl: function () {
        var script =
          "self.MonacoEnvironment = { baseUrl: '" +
          origin +
          monacoBase +
          "/' };" +
          "importScripts('" +
          origin +
          monacoBase +
          "/vs/base/worker/workerMain.js');";
        return "data:text/javascript;charset=utf-8," + encodeURIComponent(script);
      },
    };

    function bootEditor() {
      var amdRequire = window.require;
      if (!amdRequire || typeof amdRequire.config !== "function") {
        reject(new Error("Monaco AMD loader indisponível."));
        return;
      }
      amdRequire.config({
        paths: {
          vs: origin + monacoBase + "/vs",
        },
      });
      amdRequire(
        ["vs/editor/editor.main"],
        function () {
          if (window.monaco && window.monaco.editor) {
            resolve(window.monaco);
          } else {
            reject(new Error("Falha ao inicializar monaco-editor."));
          }
        },
        function (err: any) {
          reject(err || new Error("Erro ao carregar módulos do monaco-editor."));
        }
      );
    }

    var existingScript = document.getElementById("starlight-monaco-loader");
    if (existingScript) {
      if (window.require && typeof window.require.config === "function") {
        bootEditor();
      } else {
        existingScript.addEventListener("load", bootEditor);
        existingScript.addEventListener("error", function () {
          reject(new Error("Falha ao baixar " + monacoBase + "/vs/loader.js"));
        });
      }
      return;
    }

    var scriptEl = document.createElement("script");
    scriptEl.id = "starlight-monaco-loader";
    scriptEl.src = monacoBase + "/vs/loader.js";
    scriptEl.async = true;
    scriptEl.onload = bootEditor;
    scriptEl.onerror = function () {
      monacoLoaderPromise = null;
      reject(new Error("Falha ao carregar " + monacoBase + "/vs/loader.js"));
    };
    document.head.appendChild(scriptEl);
  });

  return monacoLoaderPromise;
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
  id: string;
  label: string;
  uiTheme: "vs" | "vs-dark" | "hc-black" | "hc-light";
  isHighContrast: boolean;
  isLight: boolean;
  monacoTheme: {
    base: "vs" | "vs-dark" | "hc-black" | "hc-light";
    inherit: boolean;
    rules: {
      token: string;
      foreground?: string;
      background?: string;
      fontStyle?: string;
    }[];
    colors: Record<string, string>;
  };
  textmateSettings?: TextMateThemeRule[];
  uiPalette: IdeUiPalette;
}

export interface InstalledThemeExtension {
  id: string;
  namespace: string;
  name: string;
  displayName: string;
  version: string;
  description: string;
  iconUrl: string;
  installedAt: number;
  themes: InstalledThemeVariant[];
}

export interface BuiltinThemeDescriptor {
  id: "vs-dark" | "hc-black" | "hc-light" | "vs";
  label: string;
  isHighContrast: boolean;
  isLight: boolean;
  uiPalette: IdeUiPalette;
}

export var BUILTIN_IDE_THEMES: BuiltinThemeDescriptor[] = [
  {
    id: "vs-dark",
    label: "Dark+ (Padrão)",
    isHighContrast: false,
    isLight: false,
    uiPalette: {
      bg: "#1e1e1e",
      fg: "#d4d4d4",
      muted: "#9ca3af",
      topbarBg: "#252526",
      topbarFg: "#f3f4f6",
      activityBg: "#333333",
      activityFg: "#858585",
      activityActiveFg: "#ffffff",
      sidebarBg: "#252526",
      sidebarFg: "#cccccc",
      sidebarHeaderBg: "#252526",
      border: "#333333",
      contrastBorder: "transparent",
      contrastActiveBorder: "#0e639c",
      tabActiveBg: "#1e1e1e",
      tabActiveFg: "#ffffff",
      tabInactiveBg: "#2d2d2d",
      tabInactiveFg: "#969696",
      tabActiveBorderTop: "#0e639c",
      selectionBg: "#094771",
      selectionFg: "#ffffff",
      hoverBg: "#2a2d2e",
      statusbarBg: "#007acc",
      statusbarFg: "#ffffff",
      inputBg: "#1e1e1e",
      inputFg: "#ffffff",
      inputBorder: "#3c3c3c",
      menuBg: "#252526",
      menuFg: "#d4d4d4",
      menuBorder: "#454545",
      accentBg: "#0e639c",
      accentFg: "#ffffff",
    },
  },
  {
    id: "hc-black",
    label: "Alto Contraste (Escuro)",
    isHighContrast: true,
    isLight: false,
    uiPalette: {
      bg: "#000000",
      fg: "#ffffff",
      muted: "#e5e5e5",
      topbarBg: "#000000",
      topbarFg: "#ffffff",
      activityBg: "#000000",
      activityFg: "#d4d4d4",
      activityActiveFg: "#ffffff",
      sidebarBg: "#000000",
      sidebarFg: "#ffffff",
      sidebarHeaderBg: "#000000",
      border: "#6fc3df",
      contrastBorder: "#6fc3df",
      contrastActiveBorder: "#f38518",
      tabActiveBg: "#000000",
      tabActiveFg: "#ffffff",
      tabInactiveBg: "#000000",
      tabInactiveFg: "#d4d4d4",
      tabActiveBorderTop: "#f38518",
      selectionBg: "#003d73",
      selectionFg: "#ffffff",
      hoverBg: "#111827",
      statusbarBg: "#000000",
      statusbarFg: "#ffffff",
      inputBg: "#000000",
      inputFg: "#ffffff",
      inputBorder: "#6fc3df",
      menuBg: "#000000",
      menuFg: "#ffffff",
      menuBorder: "#6fc3df",
      accentBg: "#0e639c",
      accentFg: "#ffffff",
    },
  },
  {
    id: "hc-light",
    label: "Alto Contraste (Claro)",
    isHighContrast: true,
    isLight: true,
    uiPalette: {
      bg: "#ffffff",
      fg: "#000000",
      muted: "#292929",
      topbarBg: "#ffffff",
      topbarFg: "#000000",
      activityBg: "#ffffff",
      activityFg: "#292929",
      activityActiveFg: "#000000",
      sidebarBg: "#ffffff",
      sidebarFg: "#000000",
      sidebarHeaderBg: "#f2f2f2",
      border: "#0f4a85",
      contrastBorder: "#0f4a85",
      contrastActiveBorder: "#006bbd",
      tabActiveBg: "#ffffff",
      tabActiveFg: "#000000",
      tabInactiveBg: "#f2f2f2",
      tabInactiveFg: "#292929",
      tabActiveBorderTop: "#006bbd",
      selectionBg: "#0f4a85",
      selectionFg: "#ffffff",
      hoverBg: "#e6f0fa",
      statusbarBg: "#ffffff",
      statusbarFg: "#000000",
      inputBg: "#ffffff",
      inputFg: "#000000",
      inputBorder: "#0f4a85",
      menuBg: "#ffffff",
      menuFg: "#000000",
      menuBorder: "#0f4a85",
      accentBg: "#0f4a85",
      accentFg: "#ffffff",
    },
  },
  {
    id: "vs",
    label: "Claro (Light)",
    isHighContrast: false,
    isLight: true,
    uiPalette: {
      bg: "#ffffff",
      fg: "#1f2937",
      muted: "#6b7280",
      topbarBg: "#dddddd",
      topbarFg: "#111827",
      activityBg: "#2c2c2c",
      activityFg: "#b0b0b0",
      activityActiveFg: "#ffffff",
      sidebarBg: "#f3f3f3",
      sidebarFg: "#1f2937",
      sidebarHeaderBg: "#e8e8e8",
      border: "#d4d4d8",
      contrastBorder: "transparent",
      contrastActiveBorder: "#007acc",
      tabActiveBg: "#ffffff",
      tabActiveFg: "#111827",
      tabInactiveBg: "#ececec",
      tabInactiveFg: "#6b7280",
      tabActiveBorderTop: "#007acc",
      selectionBg: "#0060c0",
      selectionFg: "#ffffff",
      hoverBg: "#e4e4e7",
      statusbarBg: "#007acc",
      statusbarFg: "#ffffff",
      inputBg: "#ffffff",
      inputFg: "#111827",
      inputBorder: "#cbd5e1",
      menuBg: "#ffffff",
      menuFg: "#1f2937",
      menuBorder: "#cbd5e1",
      accentBg: "#007acc",
      accentFg: "#ffffff",
    },
  },
];

export interface IdeEditorSettings {
  fontSize: number;
  tabSize: number;
  wordWrap: "off" | "on";
  minimap: boolean;
  renderWhitespace: "none" | "selection" | "all";
  lineNumbers: "on" | "relative" | "off";
  theme: string;
}

export var DEFAULT_IDE_EDITOR_SETTINGS: IdeEditorSettings = {
  fontSize: 13,
  tabSize: 2,
  wordWrap: "off",
  minimap: true,
  renderWhitespace: "selection",
  lineNumbers: "on",
  theme: "vs-dark",
};

export interface IdeEslintMarkerInput {
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  severity: 1 | 2;
  message: string;
  ruleId: string | null;
}

export interface MonacoEditorHandle {
  notifySaved: (displayPath: string, language: string, content: string) => void;
  closeFileModel: (displayPath: string, language: string) => void;
  revealPosition: (lineNumber: number, column: number) => void;
  setEslintMarkers: (displayPath: string, diagnostics: IdeEslintMarkerInput[]) => void;
  clearEslintMarkers: (displayPath?: string) => void;
}

interface MonacoEditorProps {
  visible: boolean;
  serviceId: string;
  serviceName: string;
  openedContainerPath: string;
  baseRelativePath: string;
  lspServers: LspServerCapability[];
  customThemes?: InstalledThemeVariant[];
  displayPath: string | null;
  value: string;
  language: string;
  editorSettings?: IdeEditorSettings;
  prettierEnabled?: boolean;
  layoutSignal?: number;
  onChange: (nextValue: string) => void;
  onSave: () => void;
  onFormatDocument?: (
    displayPath: string,
    language: string,
    content: string
  ) => Promise<string | null>;
  onLspStatus?: (status: LspStatusInfo) => void;
  onOpenUri?: (displayPath: string, lineNumber: number, column: number) => void;
}

var PRETTIER_MONACO_LANGUAGES = [
  "javascript",
  "typescript",
  "json",
  "css",
  "scss",
  "less",
  "html",
  "markdown",
  "yaml",
  "graphql",
  "vue",
];

export const MonacoEditor = React.forwardRef<MonacoEditorHandle, MonacoEditorProps>(
  function MonacoEditorInner(props, ref) {
    const containerRef = useRef<HTMLDivElement | null>(null);
    const editorRef = useRef<any>(null);
    const monacoRef = useRef<any>(null);
    const textmateBridgeRef = useRef<MonacoTextMateBridge | null>(null);
    const extensionHostRef = useRef<ExtensionHost | null>(null);
    const openerDisposableRef = useRef<{ dispose: () => void } | null>(null);

    const viewStatesRef = useRef<Record<string, any>>({});
    const activeUriRef = useRef<string | null>(null);
    const activeDisplayPathRef = useRef<string | null>(null);
    const activeLangRef = useRef<string>("plaintext");
    const ignoreChangeRef = useRef(false);

    const callbacksRef = useRef({
      onChange: props.onChange,
      onSave: props.onSave,
      onFormatDocument: props.onFormatDocument,
      onLspStatus: props.onLspStatus,
      onOpenUri: props.onOpenUri,
    });
    callbacksRef.current = {
      onChange: props.onChange,
      onSave: props.onSave,
      onFormatDocument: props.onFormatDocument,
      onLspStatus: props.onLspStatus,
      onOpenUri: props.onOpenUri,
    };

    const [loadError, setLoadError] = useState<string | null>(null);
    const [ready, setReady] = useState(false);

    useImperativeHandle(ref, function () {
      return {
        notifySaved: function (displayPath: string, language: string, content: string) {
          if (extensionHostRef.current) {
            extensionHostRef.current.saveDocument(displayPath, language, content);
          }
        },
        closeFileModel: function (displayPath: string, _language: string) {
          var uriStr = displayPathToFileUri(displayPath);
          if (extensionHostRef.current) {
            extensionHostRef.current.closeDocument(displayPath);
          }
          delete viewStatesRef.current[uriStr];
          var monaco = monacoRef.current;
          if (monaco && monaco.editor) {
            var model = monaco.editor.getModel(monaco.Uri.parse(uriStr));
            if (model) {
              monaco.editor.setModelMarkers(model, "eslint", []);
              if (editorRef.current && editorRef.current.getModel() === model) {
                editorRef.current.setModel(null);
              }
              model.dispose();
            }
          }
          if (activeUriRef.current === uriStr) {
            activeUriRef.current = null;
            activeDisplayPathRef.current = null;
          }
        },
        revealPosition: function (lineNumber: number, column: number) {
          var editor = editorRef.current;
          if (!editor) return;
          var pos = { lineNumber: lineNumber || 1, column: column || 1 };
          editor.setPosition(pos);
          editor.revealPositionInCenter(pos);
          editor.focus();
        },
        setEslintMarkers: function (
          displayPath: string,
          diagnostics: IdeEslintMarkerInput[]
        ) {
          var monaco = monacoRef.current;
          if (!monaco || !monaco.editor || !displayPath) return;
          var uriStr = displayPathToFileUri(displayPath);
          var model = monaco.editor.getModel(monaco.Uri.parse(uriStr));
          if (!model) return;
          var markers = (diagnostics || []).map(function (d) {
            return {
              severity:
                d.severity === 2
                  ? monaco.MarkerSeverity.Error
                  : monaco.MarkerSeverity.Warning,
              startLineNumber: d.line || 1,
              startColumn: d.column || 1,
              endLineNumber: d.endLine || d.line || 1,
              endColumn: d.endColumn || (d.column ? d.column + 1 : 2),
              message: d.ruleId ? d.message + " [" + d.ruleId + "]" : d.message,
              source: "eslint",
              code: d.ruleId || undefined,
            };
          });
          monaco.editor.setModelMarkers(model, "eslint", markers);
        },
        clearEslintMarkers: function (displayPath?: string) {
          var monaco = monacoRef.current;
          if (!monaco || !monaco.editor) return;
          if (displayPath) {
            var uriStr = displayPathToFileUri(displayPath);
            var model = monaco.editor.getModel(monaco.Uri.parse(uriStr));
            if (model) {
              monaco.editor.setModelMarkers(model, "eslint", []);
            }
            return;
          }
          var models = monaco.editor.getModels();
          for (var i = 0; i < models.length; i++) {
            monaco.editor.setModelMarkers(models[i], "eslint", []);
          }
        },
      };
    });

    // Inicializa instância persistente do Monaco uma única vez ao montar a IDE
    useEffect(function () {
      var disposed = false;

      preloadMonacoAmd()
        .then(function (monaco) {
          if (disposed || !containerRef.current) return;
          monacoRef.current = monaco;
          textmateBridgeRef.current = new MonacoTextMateBridge(monaco);

          var editor = monaco.editor.create(containerRef.current, {
            model: null,
            theme: "vs-dark",
            autoDetectHighContrast: false,
            automaticLayout: true,
            fontSize: 13,
            tabSize: 2,
            minimap: { enabled: true },
            scrollBeyondLastLine: false,
            wordWrap: "off",
            renderWhitespace: "selection",
            smoothScrolling: false,
            quickSuggestions: true,
            suggestOnTriggerCharacters: true,
            wordBasedSuggestions: "currentDocument",
            suggest: {
              localityBonus: false,
              snippetsPreventQuickSuggestions: false,
              showWords: true,
            },
          });

          editor.onDidChangeModelContent(function () {
            if (ignoreChangeRef.current) return;
            var currentModel = editor.getModel();
            if (!currentModel) return;
            var nextVal = currentModel.getValue();
            callbacksRef.current.onChange(nextVal);
            if (extensionHostRef.current && activeDisplayPathRef.current) {
              extensionHostRef.current.changeDocument(
                activeDisplayPathRef.current,
                activeLangRef.current,
                nextVal
              );
            }
          });

          editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, function () {
            callbacksRef.current.onSave();
          });

          // Suporte a Ctrl+Click / Go to Definition entre arquivos do workspace
          openerDisposableRef.current = monaco.editor.registerEditorOpener({
            openCodeEditor: function (_source: any, resource: any, selectionOrPosition: any) {
              var targetDisplay = fileUriToDisplayPath(resource.toString());
              if (!targetDisplay) return false;
              var lineNum = 1;
              var colNum = 1;
              if (selectionOrPosition) {
                lineNum =
                  selectionOrPosition.startLineNumber ||
                  selectionOrPosition.lineNumber ||
                  1;
                colNum =
                  selectionOrPosition.startColumn ||
                  selectionOrPosition.column ||
                  1;
              }
              if (callbacksRef.current.onOpenUri) {
                callbacksRef.current.onOpenUri(targetDisplay, lineNum, colNum);
                return true;
              }
              return false;
            },
          });

          editorRef.current = editor;
          setReady(true);
        })
        .catch(function (err) {
          if (!disposed) {
            setLoadError(
              err && err.message ? err.message : "Erro ao carregar Monaco Editor."
            );
          }
        });

      return function () {
        disposed = true;
        if (openerDisposableRef.current) {
          openerDisposableRef.current.dispose();
          openerDisposableRef.current = null;
        }
        if (extensionHostRef.current) {
          extensionHostRef.current.dispose();
          extensionHostRef.current = null;
        }
        if (textmateBridgeRef.current) {
          textmateBridgeRef.current.dispose();
          textmateBridgeRef.current = null;
        }
        if (editorRef.current) {
          editorRef.current.dispose();
          editorRef.current = null;
        }
        if (monacoRef.current && monacoRef.current.editor) {
          var models = monacoRef.current.editor.getModels();
          for (var i = 0; i < models.length; i++) {
            models[i].dispose();
          }
        }
      };
    }, []);

    // Inicializa ExtensionHost (vscode-languageclient) com plugins LSP quando o Monaco estiver pronto
    useEffect(
      function () {
        if (!ready || !monacoRef.current || !props.serviceId) return;
        if (extensionHostRef.current) {
          extensionHostRef.current.dispose();
        }
        // Garante que linguagens customizadas dos LSPs (ex: prisma, zmodel, svelte, vue) existam no Monaco
        var srvList = props.lspServers || [];
        for (var si = 0; si < srvList.length; si++) {
          var langs = srvList[si].languages || [];
          for (var li = 0; li < langs.length; li++) {
            ensureMonacoLanguageRegistered(monacoRef.current, langs[li]);
          }
        }
        var host = new ExtensionHost({
          serviceId: props.serviceId,
          serviceName: props.serviceName,
          openedContainerPath: props.openedContainerPath,
          baseRelativePath: props.baseRelativePath,
          plugins: createIdeLspPlugins(props.lspServers),
          monaco: monacoRef.current,
          onStatusChange: function (st) {
            if (callbacksRef.current.onLspStatus) {
              callbacksRef.current.onLspStatus(st);
            }
          },
        });
        extensionHostRef.current = host;

        // Se já existe um arquivo aberto no editor, sincroniza imediatamente com o novo ExtensionHost
        if (
          activeDisplayPathRef.current &&
          activeLangRef.current &&
          editorRef.current
        ) {
          var currentModel = editorRef.current.getModel();
          if (currentModel) {
            host.openDocument(
              activeDisplayPathRef.current,
              activeLangRef.current,
              currentModel.getValue()
            );
            host.notifyActiveLanguage(activeLangRef.current);
          }
        }

        return function () {
          if (extensionHostRef.current) {
            extensionHostRef.current.dispose();
            extensionHostRef.current = null;
          }
        };
      },
      [
        ready,
        props.serviceId,
        props.serviceName,
        props.openedContainerPath,
        props.baseRelativePath,
        props.lspServers,
      ]
    );

    // Registra Prettier como DocumentFormattingEditProvider no Monaco (Shift+Alt+F / menu Formatar)
    useEffect(
      function () {
        var monaco = monacoRef.current;
        if (!ready || !monaco || !monaco.languages || !props.prettierEnabled) return;

        var disposables: Array<{ dispose: () => void }> = [];
        for (var i = 0; i < PRETTIER_MONACO_LANGUAGES.length; i++) {
          var langId = PRETTIER_MONACO_LANGUAGES[i];
          ensureMonacoLanguageRegistered(monaco, langId);
          var disp = monaco.languages.registerDocumentFormattingEditProvider(langId, {
            provideDocumentFormattingEdits: function (model: any) {
              var fmtFn = callbacksRef.current.onFormatDocument;
              if (!fmtFn || !model) return [];
              var modelDisplay = fileUriToDisplayPath(model.uri.toString());
              if (!modelDisplay) return [];
              var text = model.getValue();
              var mLang = model.getLanguageId();
              return fmtFn(modelDisplay, mLang, text).then(function (formatted) {
                if (typeof formatted !== "string" || formatted === text) {
                  return [];
                }
                return [
                  {
                    range: model.getFullModelRange(),
                    text: formatted,
                  },
                ];
              });
            },
          });
          disposables.push(disp);
        }

        return function () {
          for (var j = 0; j < disposables.length; j++) {
            try {
              disposables[j].dispose();
            } catch (_e) {
              // ignora
            }
          }
        };
      },
      [ready, props.prettierEnabled]
    );

    // Troca instantânea de modelo (ITextModel) por arquivo, preservando histórico undo/cursor
    useEffect(
      function () {
        var editor = editorRef.current;
        var monaco = monacoRef.current;
        if (!ready || !editor || !monaco) return;

        if (!props.visible || !props.displayPath) {
          if (extensionHostRef.current) {
            extensionHostRef.current.notifyActiveLanguage(null);
          }
          return;
        }

        ensureMonacoLanguageRegistered(monaco, props.language);

        var nextUriStr = displayPathToFileUri(props.displayPath);
        var prevUriStr = activeUriRef.current;

        if (prevUriStr && prevUriStr !== nextUriStr) {
          viewStatesRef.current[prevUriStr] = editor.saveViewState();
        }

        var uri = monaco.Uri.parse(nextUriStr);
        var model = monaco.editor.getModel(uri);
        if (!model) {
          model = monaco.editor.createModel(props.value, props.language, uri);
        } else {
          if (model.getLanguageId() !== props.language) {
            monaco.editor.setModelLanguage(model, props.language);
          }
          if (model.getValue() !== props.value) {
            ignoreChangeRef.current = true;
            model.setValue(props.value);
            ignoreChangeRef.current = false;
          }
        }

        if (editor.getModel() !== model) {
          ignoreChangeRef.current = true;
          editor.setModel(model);
          ignoreChangeRef.current = false;

          var savedView = viewStatesRef.current[nextUriStr];
          if (savedView) {
            editor.restoreViewState(savedView);
          }
        }

        activeUriRef.current = nextUriStr;
        activeDisplayPathRef.current = props.displayPath;
        activeLangRef.current = props.language;

        if (textmateBridgeRef.current) {
          textmateBridgeRef.current.ensureLanguageGrammar(props.language);
        }

        if (extensionHostRef.current) {
          extensionHostRef.current.openDocument(
            props.displayPath,
            props.language,
            model.getValue()
          );
          extensionHostRef.current.notifyActiveLanguage(props.language);
        }

        editor.layout();
      },
      [ready, props.visible, props.displayPath, props.language, props.value]
    );

    // Registra temas instalados do OpenVSX com TextMate + Oniguruma e aplica configurações ao vivo
    useEffect(
      function () {
        var editor = editorRef.current;
        var monaco = monacoRef.current;
        if (!ready || !editor || !monaco) return;

        var customList = props.customThemes || [];
        var s = props.editorSettings || DEFAULT_IDE_EDITOR_SETTINGS;

        editor.updateOptions({
          fontSize: s.fontSize,
          tabSize: s.tabSize,
          wordWrap: s.wordWrap,
          minimap: { enabled: s.minimap },
          renderWhitespace: s.renderWhitespace,
          lineNumbers: s.lineNumbers,
        });

        var currentModel = editor.getModel();
        if (currentModel && typeof currentModel.updateOptions === "function") {
          currentModel.updateOptions({ tabSize: s.tabSize });
        }

        // Localiza tema ativo (OpenVSX ou nativo) para aplicar via TextMate + Oniguruma
        var matchedCustom: InstalledThemeVariant | null = null;
        for (var i = 0; i < customList.length; i++) {
          if (customList[i].id === s.theme) {
            matchedCustom = customList[i];
            break;
          }
        }

        var tmInput: TextMateThemeInput;
        if (matchedCustom) {
          var fallbackTmRules: TextMateThemeRule[] =
            matchedCustom.textmateSettings && matchedCustom.textmateSettings.length > 0
              ? matchedCustom.textmateSettings
              : matchedCustom.monacoTheme.rules.map(function (r) {
                  return {
                    scope: r.token || undefined,
                    settings: {
                      foreground: r.foreground
                        ? r.foreground.charAt(0) === "#"
                          ? r.foreground
                          : "#" + r.foreground
                        : undefined,
                      background: r.background
                        ? r.background.charAt(0) === "#"
                          ? r.background
                          : "#" + r.background
                        : undefined,
                      fontStyle: r.fontStyle,
                    },
                  };
                });

          tmInput = {
            id: matchedCustom.id,
            base: matchedCustom.monacoTheme.base,
            colors: matchedCustom.monacoTheme.colors || {},
            textmateSettings: fallbackTmRules,
            fallbackFg: matchedCustom.uiPalette.fg,
            fallbackBg: matchedCustom.uiPalette.bg,
          };
        } else {
          var matchedBuiltin = BUILTIN_IDE_THEMES[0];
          for (var b = 0; b < BUILTIN_IDE_THEMES.length; b++) {
            if (BUILTIN_IDE_THEMES[b].id === s.theme) {
              matchedBuiltin = BUILTIN_IDE_THEMES[b];
              break;
            }
          }
          var builtinColors: Record<string, string> = {
            "editor.background": matchedBuiltin.uiPalette.bg,
            "editor.foreground": matchedBuiltin.uiPalette.fg,
          };
          if (matchedBuiltin.isHighContrast) {
            builtinColors["contrastBorder"] = matchedBuiltin.uiPalette.contrastBorder;
            builtinColors["contrastActiveBorder"] =
              matchedBuiltin.uiPalette.contrastActiveBorder;
          }
          tmInput = {
            id: matchedBuiltin.id,
            base: matchedBuiltin.id,
            colors: builtinColors,
            textmateSettings: getBuiltinTextMateRules(matchedBuiltin.id),
            fallbackFg: matchedBuiltin.uiPalette.fg,
            fallbackBg: matchedBuiltin.uiPalette.bg,
          };
        }

        if (textmateBridgeRef.current) {
          textmateBridgeRef.current.applyTheme(tmInput);
          if (activeLangRef.current) {
            textmateBridgeRef.current.ensureLanguageGrammar(activeLangRef.current);
          }
        } else if (monaco.editor && typeof monaco.editor.setTheme === "function") {
          monaco.editor.setTheme("vs-dark");
        }
      },
      [ready, props.editorSettings, props.customThemes]
    );

    // Recalcula layout do Monaco quando a barra lateral recolher/expandir
    useEffect(
      function () {
        var editor = editorRef.current;
        if (!ready || !editor) return;
        editor.layout();
      },
      [ready, props.layoutSignal]
    );

    var hostStyle: React.CSSProperties = props.visible
      ? {}
      : { display: "none" };

    if (loadError) {
      return (
        <div className="ide-fallback-wrap" style={hostStyle}>
          <div className="alert-error">{loadError}</div>
          <textarea
            className="ide-fallback-textarea"
            value={props.value}
            onChange={function (e) {
              props.onChange(e.target.value);
            }}
            spellCheck={false}
          />
        </div>
      );
    }

    return (
      <div className="ide-monaco-host" style={hostStyle}>
        {!ready && props.visible ? (
          <div className="ide-monaco-loading">Carregando Monaco Editor...</div>
        ) : null}
        <div ref={containerRef} className="ide-monaco-mount" />
      </div>
    );
  }
);
