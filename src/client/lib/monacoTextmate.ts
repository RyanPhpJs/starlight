// Integração oficial TextMate (vscode-textmate) + Oniguruma WASM (vscode-oniguruma) para Monaco Editor
import {
  INITIAL,
  parseRawGrammar,
  Registry,
  type IGrammar,
  type IRawGrammar,
  type IRawTheme,
  type StateStack,
} from "vscode-textmate";
import { loadWASM, OnigScanner, OnigString } from "vscode-oniguruma";

export interface TextMateThemeRule {
  name?: string;
  scope?: string | string[];
  settings: {
    foreground?: string;
    background?: string;
    fontStyle?: string;
  };
}

export interface TextMateThemeInput {
  id: string;
  base: "vs" | "vs-dark" | "hc-black" | "hc-light";
  colors: Record<string, string>;
  textmateSettings: TextMateThemeRule[];
  fallbackFg: string;
  fallbackBg: string;
}

// Mapa de linguagens Monaco -> scopeName raiz TextMate
var LANGUAGE_TO_SCOPE: Record<string, string> = {
  typescript: "source.tsx",
  javascript: "source.js.jsx",
  html: "text.html.basic",
  css: "source.css",
  scss: "source.css.scss",
  less: "source.css.less",
  json: "source.json.comments",
  markdown: "text.html.markdown",
  python: "source.python",
  shell: "source.shell",
  yaml: "source.yaml",
  sql: "source.sql",
  go: "source.go",
  rust: "source.rust",
  php: "source.php",
  java: "source.java",
  c: "source.c",
  cpp: "source.cpp",
  csharp: "source.cs",
  dockerfile: "source.dockerfile",
  xml: "text.xml",
  ini: "source.ini",
  lua: "source.lua",
  ruby: "source.ruby",
  powershell: "source.powershell",
  graphql: "source.graphql",
  bat: "source.batchfile",
  r: "source.r",
  prisma: "source.prisma",
  zmodel: "source.prisma",
  svelte: "source.svelte",
  vue: "text.html.vue",
  astro: "source.astro",
  solidity: "source.solidity",
  zig: "source.zig",
  elm: "source.elm",
  purescript: "source.purescript",
  vim: "source.viml",
  awk: "source.awk",
};

// Mapa de scopeName TextMate (incluindo linguagens embutidas) -> arquivo em /vendor/grammars/<arquivo>.json
var SCOPE_TO_GRAMMAR_FILE: Record<string, string> = {
  "source.ts": "typescript",
  "source.tsx": "tsx",
  "source.js": "javascript",
  "source.js.jsx": "jsx",
  "text.html.basic": "html",
  "text.html.derivative": "html",
  "source.css": "css",
  "source.css.scss": "scss",
  "source.css.less": "less",
  "source.json": "json",
  "source.json.comments": "jsonc",
  "text.html.markdown": "markdown",
  "source.python": "python",
  "source.regexp.python": "regexp",
  "source.shell": "shellscript",
  "source.yaml": "yaml",
  "source.sql": "sql",
  "source.go": "go",
  "source.rust": "rust",
  "source.php": "php",
  "text.html.php": "php",
  "source.java": "java",
  "source.c": "c",
  "source.cpp": "cpp",
  "source.cs": "csharp",
  "source.dockerfile": "docker",
  "text.xml": "xml",
  "source.ini": "ini",
  "source.lua": "lua",
  "source.ruby": "ruby",
  "source.powershell": "powershell",
  "source.graphql": "graphql",
  "source.batchfile": "bat",
  "source.r": "r",
  "source.prisma": "prisma",
  "source.svelte": "svelte",
  "text.html.vue": "vue",
  "source.astro": "astro",
  "source.solidity": "solidity",
  "source.zig": "zig",
  "source.elm": "elm",
  "source.purescript": "purescript",
  "source.viml": "viml",
  "source.awk": "awk",
};

// Regras TextMate autênticas para os 4 temas nativos do VS Code
var BUILTIN_TEXTMATE_RULES: Record<string, TextMateThemeRule[]> = {
  "vs-dark": [
    { scope: ["comment", "punctuation.definition.comment"], settings: { foreground: "#6A9955" } },
    { scope: ["string", "string.quoted", "string.template"], settings: { foreground: "#CE9178" } },
    { scope: ["constant.numeric", "constant.language.numeric"], settings: { foreground: "#B5CEA8" } },
    { scope: ["constant.language", "keyword.operator.expression", "storage.type", "storage.modifier"], settings: { foreground: "#569CD6" } },
    { scope: ["keyword.control", "keyword.operator.new"], settings: { foreground: "#C586C0" } },
    { scope: ["keyword"], settings: { foreground: "#569CD6" } },
    { scope: ["entity.name.function", "support.function"], settings: { foreground: "#DCDCAA" } },
    { scope: ["entity.name.type", "entity.name.class", "support.type", "support.class"], settings: { foreground: "#4EC9B0" } },
    { scope: ["variable", "variable.other", "variable.parameter"], settings: { foreground: "#9CDCFE" } },
    { scope: ["variable.other.constant"], settings: { foreground: "#4FC1FF" } },
    { scope: ["entity.name.tag"], settings: { foreground: "#569CD6" } },
    { scope: ["entity.other.attribute-name"], settings: { foreground: "#9CDCFE" } },
    { scope: ["support.type.property-name.json", "meta.object-literal.key"], settings: { foreground: "#9CDCFE" } },
    { scope: ["punctuation.definition.tag"], settings: { foreground: "#808080" } },
    { scope: ["support.type.property-name.css", "support.type.vendored.property-name.css"], settings: { foreground: "#9CDCFE" } },
    { scope: ["support.constant.property-value.css", "constant.other.color"], settings: { foreground: "#CE9178" } },
    { scope: ["markup.heading"], settings: { foreground: "#569CD6", fontStyle: "bold" } },
    { scope: ["markup.bold"], settings: { fontStyle: "bold", foreground: "#569CD6" } },
    { scope: ["markup.italic"], settings: { fontStyle: "italic" } },
    { scope: ["markup.inline.raw"], settings: { foreground: "#CE9178" } },
  ],
  "hc-black": [
    { scope: ["comment", "punctuation.definition.comment"], settings: { foreground: "#7CA668" } },
    { scope: ["string", "string.quoted", "string.template"], settings: { foreground: "#CE9178" } },
    { scope: ["constant.numeric"], settings: { foreground: "#B5CEA8" } },
    { scope: ["constant.language", "storage.type", "storage.modifier"], settings: { foreground: "#569CD6" } },
    { scope: ["keyword.control"], settings: { foreground: "#C586C0" } },
    { scope: ["keyword"], settings: { foreground: "#569CD6" } },
    { scope: ["entity.name.function", "support.function"], settings: { foreground: "#DCDCAA" } },
    { scope: ["entity.name.type", "entity.name.class", "support.type", "support.class"], settings: { foreground: "#4EC9B0" } },
    { scope: ["variable", "variable.other", "variable.parameter"], settings: { foreground: "#9CDCFE" } },
    { scope: ["entity.name.tag"], settings: { foreground: "#569CD6" } },
    { scope: ["entity.other.attribute-name"], settings: { foreground: "#9CDCFE" } },
    { scope: ["support.type.property-name.json"], settings: { foreground: "#9CDCFE" } },
    { scope: ["punctuation.definition.tag"], settings: { foreground: "#D4D4D4" } },
  ],
  "hc-light": [
    { scope: ["comment", "punctuation.definition.comment"], settings: { foreground: "#006B00" } },
    { scope: ["string", "string.quoted", "string.template"], settings: { foreground: "#A31515" } },
    { scope: ["constant.numeric"], settings: { foreground: "#096643" } },
    { scope: ["constant.language", "storage.type", "storage.modifier", "keyword"], settings: { foreground: "#0000CC" } },
    { scope: ["keyword.control"], settings: { foreground: "#8A008A" } },
    { scope: ["entity.name.function", "support.function"], settings: { foreground: "#5E3F00" } },
    { scope: ["entity.name.type", "entity.name.class", "support.type", "support.class"], settings: { foreground: "#00665A" } },
    { scope: ["variable", "variable.other", "variable.parameter"], settings: { foreground: "#001080" } },
    { scope: ["entity.name.tag"], settings: { foreground: "#800000" } },
    { scope: ["entity.other.attribute-name"], settings: { foreground: "#B50000" } },
    { scope: ["support.type.property-name.json"], settings: { foreground: "#0451A5" } },
  ],
  vs: [
    { scope: ["comment", "punctuation.definition.comment"], settings: { foreground: "#008000" } },
    { scope: ["string", "string.quoted", "string.template"], settings: { foreground: "#A31515" } },
    { scope: ["constant.numeric"], settings: { foreground: "#098658" } },
    { scope: ["constant.language", "storage.type", "storage.modifier", "keyword"], settings: { foreground: "#0000FF" } },
    { scope: ["keyword.control"], settings: { foreground: "#AF00DB" } },
    { scope: ["entity.name.function", "support.function"], settings: { foreground: "#795E26" } },
    { scope: ["entity.name.type", "entity.name.class", "support.type", "support.class"], settings: { foreground: "#267F99" } },
    { scope: ["variable", "variable.other", "variable.parameter"], settings: { foreground: "#001080" } },
    { scope: ["entity.name.tag"], settings: { foreground: "#800000" } },
    { scope: ["entity.other.attribute-name"], settings: { foreground: "#E50000" } },
    { scope: ["support.type.property-name.json"], settings: { foreground: "#0451A5" } },
  ],
};

function expandHexColor(raw: string | undefined): string | undefined {
  if (!raw || typeof raw !== "string") return undefined;
  var t = raw.trim();
  if (t.charAt(0) !== "#") {
    if (/^[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(t)) {
      t = "#" + t;
    } else {
      return undefined;
    }
  }
  // Expande #RGB -> #RRGGBB e #RGBA -> #RRGGBBAA (Monaco ColorMap exige 6 ou 8 dígitos hex)
  if (/^#[0-9a-fA-F]{3}$/.test(t)) {
    return (
      "#" +
      t.charAt(1) + t.charAt(1) +
      t.charAt(2) + t.charAt(2) +
      t.charAt(3) + t.charAt(3)
    );
  }
  if (/^#[0-9a-fA-F]{4}$/.test(t)) {
    return (
      "#" +
      t.charAt(1) + t.charAt(1) +
      t.charAt(2) + t.charAt(2) +
      t.charAt(3) + t.charAt(3) +
      t.charAt(4) + t.charAt(4)
    );
  }
  if (/^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(t)) {
    return t;
  }
  return undefined;
}

function buildSanitizedRawTheme(input: TextMateThemeInput): IRawTheme {
  var fg = expandHexColor(input.colors["editor.foreground"]) || expandHexColor(input.fallbackFg) || "#d4d4d4";
  var bg = expandHexColor(input.colors["editor.background"]) || expandHexColor(input.fallbackBg) || "#1e1e1e";

  var settings: IRawTheme["settings"] = [
    {
      settings: {
        foreground: fg,
        background: bg,
      },
    },
  ];

  var sourceRules =
    input.textmateSettings && input.textmateSettings.length > 0
      ? input.textmateSettings
      : BUILTIN_TEXTMATE_RULES[input.base] || BUILTIN_TEXTMATE_RULES["vs-dark"];

  for (var i = 0; i < sourceRules.length; i++) {
    var r = sourceRules[i];
    if (!r || !r.settings) continue;
    var s: { foreground?: string; background?: string; fontStyle?: string } = {};
    var rFg = expandHexColor(r.settings.foreground);
    var rBg = expandHexColor(r.settings.background);
    if (rFg) s.foreground = rFg;
    if (rBg) s.background = rBg;
    if (typeof r.settings.fontStyle === "string") {
      s.fontStyle = r.settings.fontStyle;
    }
    if (s.foreground === undefined && s.background === undefined && s.fontStyle === undefined) {
      continue;
    }
    var item: IRawTheme["settings"][number] = {
      name: r.name || undefined,
      scope: r.scope !== undefined ? r.scope : undefined,
      settings: s,
    };
    settings.push(item);
  }

  return {
    name: input.id,
    settings: settings,
  };
}

class TextMateState {
  public ruleStack: StateStack;
  constructor(ruleStack: StateStack) {
    this.ruleStack = ruleStack;
  }
  public clone(): TextMateState {
    return new TextMateState(this.ruleStack);
  }
  public equals(other: any): boolean {
    if (!other || !(other instanceof TextMateState)) return false;
    return this.ruleStack === other.ruleStack || this.ruleStack.equals(other.ruleStack);
  }
}

// ===========================================================
// Singleton Engine: Oniguruma WASM + TextMate Registry + Monaco Bridge
// ===========================================================

var onigLoadPromise: Promise<{
  createOnigScanner: (patterns: string[]) => OnigScanner;
  createOnigString: (s: string) => OnigString;
}> | null = null;

function getVendorBase(): string {
  if (
    typeof window !== "undefined" &&
    typeof (window as any).__IDE_VENDOR_BASE__ === "string" &&
    (window as any).__IDE_VENDOR_BASE__
  ) {
    return (window as any).__IDE_VENDOR_BASE__;
  }
  return "/vendor";
}

function ensureOnigurumaLib() {
  if (onigLoadPromise) return onigLoadPromise;
  var onigUrl = getVendorBase() + "/onig/onig.wasm";
  onigLoadPromise = fetch(onigUrl, { credentials: "same-origin" })
    .then(function (res) {
      if (!res.ok) {
        throw new Error("Falha ao baixar " + onigUrl + " (" + res.status + ")");
      }
      return res.arrayBuffer();
    })
    .then(function (buf) {
      return loadWASM(buf);
    })
    .then(function () {
      return {
        createOnigScanner: function (patterns: string[]) {
          return new OnigScanner(patterns);
        },
        createOnigString: function (s: string) {
          return new OnigString(s);
        },
      };
    })
    .catch(function (err) {
      onigLoadPromise = null;
      throw err;
    });
  return onigLoadPromise;
}

var rawGrammarCache: Record<string, Promise<IRawGrammar | null> | undefined> = {};

function fetchGrammarByScope(scopeName: string): Promise<IRawGrammar | null> {
  var fileName = SCOPE_TO_GRAMMAR_FILE[scopeName];
  if (!fileName) return Promise.resolve(null);

  var cached = rawGrammarCache[fileName];
  if (cached) {
    return cached;
  }

  var p = fetch(getVendorBase() + "/grammars/" + encodeURIComponent(fileName) + ".json", {
    credentials: "same-origin",
  })
    .then(function (res) {
      if (!res.ok) return null;
      return res.text();
    })
    .then(function (text) {
      if (!text) return null;
      return parseRawGrammar(text, fileName + ".json");
    })
    .catch(function () {
      return null;
    });

  rawGrammarCache[fileName] = p;
  return p;
}

export class MonacoTextMateBridge {
  private monaco: any;
  private registryPromise: Promise<Registry> | null = null;
  private registry: Registry | null = null;
  private loadedGrammars: Record<string, IGrammar> = {};
  private loadingLanguages: Record<string, Promise<void> | undefined> = {};
  private providerDisposables: Record<string, { dispose: () => void }> = {};
  private currentThemeInput: TextMateThemeInput | null = null;

  constructor(monaco: any) {
    this.monaco = monaco;
  }

  private ensureRegistry(): Promise<Registry> {
    if (this.registry) return Promise.resolve(this.registry);
    if (this.registryPromise) return this.registryPromise;

    var self = this;
    this.registryPromise = ensureOnigurumaLib().then(function (onigLib) {
      var reg = new Registry({
        onigLib: Promise.resolve(onigLib),
        loadGrammar: function (scopeName: string) {
          return fetchGrammarByScope(scopeName);
        },
      });
      self.registry = reg;
      if (self.currentThemeInput) {
        self.syncThemeNow(self.currentThemeInput);
      }
      return reg;
    });
    return this.registryPromise;
  }

  private registerEncodedProviderForLanguage(langId: string, grammar: IGrammar): void {
    if (this.providerDisposables[langId]) {
      try {
        this.providerDisposables[langId].dispose();
      } catch (_e) {
        // ignora
      }
    }

    var provider = {
      getInitialState: function () {
        return new TextMateState(INITIAL);
      },
      tokenizeEncoded: function (line: string, state: any) {
        var prevStack: StateStack =
          state && state instanceof TextMateState ? state.ruleStack : INITIAL;
        var res = grammar.tokenizeLine2(line, prevStack);
        return {
          tokens: res.tokens,
          endState: new TextMateState(res.ruleStack),
        };
      },
    };

    this.providerDisposables[langId] = this.monaco.languages.setTokensProvider(
      langId,
      provider
    );
  }

  public ensureLanguageGrammar(langId: string): Promise<void> {
    var scopeName = LANGUAGE_TO_SCOPE[langId];
    if (!scopeName) return Promise.resolve();

    if (this.loadedGrammars[langId]) {
      return Promise.resolve();
    }
    var existingLoad = this.loadingLanguages[langId];
    if (existingLoad) {
      return existingLoad;
    }

    var self = this;
    var p = this.ensureRegistry()
      .then(function (reg) {
        return reg.loadGrammar(scopeName);
      })
      .then(function (grammar) {
        delete self.loadingLanguages[langId];
        if (!grammar) return;
        self.loadedGrammars[langId] = grammar;
        self.registerEncodedProviderForLanguage(langId, grammar);
      })
      .catch(function () {
        delete self.loadingLanguages[langId];
      });

    this.loadingLanguages[langId] = p;
    return p;
  }

  private syncThemeNow(input: TextMateThemeInput): void {
    if (!this.registry || !this.monaco || !this.monaco.editor) return;

    var rawTheme = buildSanitizedRawTheme(input);
    this.registry.setTheme(rawTheme);

    var tmColorMap = this.registry.getColorMap();
    // Monaco ColorMap aloca IDs começando em 1; tmColorMap[0] é "" (não usado)
    var monacoEncodedColors: string[] = [];
    for (var i = 1; i < tmColorMap.length; i++) {
      monacoEncodedColors.push(expandHexColor(tmColorMap[i]) || "#d4d4d4");
    }

    // Monaco não permite redefinir os 4 nomes reservados diretamente via defineTheme
    var isReserved =
      input.id === "vs" ||
      input.id === "vs-dark" ||
      input.id === "hc-black" ||
      input.id === "hc-light";
    var monacoThemeName = isReserved ? "tm-" + input.id : input.id;

    var cleanColors: Record<string, string> = {};
    var cKeys = Object.keys(input.colors || {});
    for (var ci = 0; ci < cKeys.length; ci++) {
      var hex = expandHexColor(input.colors[cKeys[ci]]);
      if (hex) cleanColors[cKeys[ci]] = hex;
    }
    if (!cleanColors["editor.foreground"]) {
      cleanColors["editor.foreground"] = expandHexColor(input.fallbackFg) || "#d4d4d4";
    }
    if (!cleanColors["editor.background"]) {
      cleanColors["editor.background"] = expandHexColor(input.fallbackBg) || "#1e1e1e";
    }

    this.monaco.editor.defineTheme(monacoThemeName, {
      base: input.base,
      inherit: false,
      rules: [],
      encodedTokensColors: monacoEncodedColors,
      colors: cleanColors,
    });

    this.monaco.editor.setTheme(monacoThemeName);

    if (
      this.monaco.languages &&
      typeof this.monaco.languages.setColorMap === "function"
    ) {
      var fullMap = [""].concat(monacoEncodedColors);
      this.monaco.languages.setColorMap(fullMap);
    }

    // Re-registra os providers carregados para forçar re-tokenização imediata das abas abertas
    var loadedLangs = Object.keys(this.loadedGrammars);
    for (var li = 0; li < loadedLangs.length; li++) {
      var lId = loadedLangs[li];
      this.registerEncodedProviderForLanguage(lId, this.loadedGrammars[lId]);
    }
  }

  public applyTheme(input: TextMateThemeInput): Promise<void> {
    this.currentThemeInput = input;
    var self = this;
    return this.ensureRegistry().then(function () {
      if (self.currentThemeInput === input) {
        self.syncThemeNow(input);
      }
    });
  }

  public dispose(): void {
    var keys = Object.keys(this.providerDisposables);
    for (var i = 0; i < keys.length; i++) {
      try {
        this.providerDisposables[keys[i]].dispose();
      } catch (_e) {
        // ignora
      }
    }
    this.providerDisposables = {};
    this.loadedGrammars = {};
  }
}

export function preloadTextMateWasm(): void {
  ensureOnigurumaLib().catch(function () {
    // erro tratado ao abrir o editor
  });
}

export function getBuiltinTextMateRules(
  base: "vs" | "vs-dark" | "hc-black" | "hc-light"
): TextMateThemeRule[] {
  return BUILTIN_TEXTMATE_RULES[base] || BUILTIN_TEXTMATE_RULES["vs-dark"];
}
