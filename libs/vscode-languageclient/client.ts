// Implementação de LanguageClient compatível com vscode-languageclient + Monaco Editor (Chrome 100+)
import {
  State,
  TransportKind,
  type Disposable,
  type DocumentSelector,
  type LanguageClientHostBridge,
  type LanguageClientOptions,
  type OpenDocumentSnapshot,
  type ServerOptions,
  type StateChangeEvent,
  type WebSocketServerOptions,
} from "./types";

interface PendingRpcRequest {
  resolve: (value: any) => void;
  reject: (err: any) => void;
  timer: number;
}

interface SyncedDocState {
  uri: string;
  languageId: string;
  version: number;
  text: string;
}

export function displayPathToFileUri(displayPath: string): string {
  var normalized = (displayPath || "/home/container").replace(/\\/g, "/");
  if (normalized.charAt(0) !== "/") {
    normalized = "/" + normalized;
  }
  var parts = normalized.split("/");
  var encoded: string[] = [];
  for (var i = 0; i < parts.length; i++) {
    encoded.push(encodeURIComponent(parts[i]));
  }
  return "file://" + encoded.join("/");
}

export function fileUriToDisplayPath(uri: string): string | null {
  if (!uri || uri.indexOf("file://") !== 0) return null;
  var rawPath = uri.slice(7);
  try {
    return decodeURIComponent(rawPath);
  } catch (_e) {
    return rawPath;
  }
}

function lspRangeToMonaco(monaco: any, range: any) {
  if (!range || !range.start || !range.end) {
    return new monaco.Range(1, 1, 1, 1);
  }
  return new monaco.Range(
    (range.start.line || 0) + 1,
    (range.start.character || 0) + 1,
    (range.end.line || 0) + 1,
    (range.end.character || 0) + 1
  );
}

function lspSeverityToMonaco(monaco: any, severity?: number): number {
  if (severity === 1) return monaco.MarkerSeverity.Error;
  if (severity === 2) return monaco.MarkerSeverity.Warning;
  if (severity === 3) return monaco.MarkerSeverity.Info;
  if (severity === 4) return monaco.MarkerSeverity.Hint;
  return monaco.MarkerSeverity.Error;
}

function isMemberAccessContext(model: any, position: any): boolean {
  try {
    var lineContent: string = model.getLineContent(position.lineNumber) || "";
    var beforeCursor = lineContent.slice(0, Math.max(0, position.column - 1));
    // Remove o identificador parcial já digitado após o operador (ex: "app.lis" -> "app.")
    var beforeWord = beforeCursor.replace(/[A-Za-z0-9_$]+$/, "");
    var trimmed = beforeWord.replace(/\s+$/, "");
    return (
      trimmed.endsWith(".") ||
      trimmed.endsWith("?.") ||
      trimmed.endsWith("::") ||
      trimmed.endsWith("->")
    );
  } catch (_e) {
    return false;
  }
}

/**
 * Gera sortText hierárquico para o autocomplete do Monaco:
 *   !0_ -> Propriedades, métodos, campos, funções e membros reais do objeto (ordem alfabética)
 *   !1_ -> Classes, interfaces, módulos, tipos e símbolos globais/auto-import (ordem alfabética)
 *   !2_ -> Palavras-chave (keywords) e itens depreciados (ordem alfabética)
 *   !3_ -> Snippets (ordem alfabética)
 *   !4_ -> Sugestões de texto puro / palavras do documento (sempre por último)
 *
 * O prefixo '!' (ASCII 33) garante ordenação anterior a qualquer sugestão textual
 * sem sortText do Monaco (inclusive identificadores iniciados por '$' ou '_').
 */
export function buildCompletionSortText(item: any, memberAccess: boolean): string {
  var labelText =
    typeof item.label === "string"
      ? item.label
      : item.label && typeof item.label.label === "string"
        ? item.label.label
        : "";
  var lowerLabel = labelText.toLowerCase();
  var kind = typeof item.kind === "number" ? item.kind : 0;
  var rawSort = typeof item.sortText === "string" ? item.sortText.trim() : "";
  var isDeprecated =
    Boolean(item.deprecated) ||
    (Array.isArray(item.tags) && item.tags.indexOf(1) !== -1);

  // Texto puro (CompletionItemKind.Text = 1) ou sem kind definido vai sempre por último
  if (kind === 1 || kind === 0) {
    return "!4_9999_" + lowerLabel;
  }

  // Snippets (15)
  if (kind === 15) {
    return "!3_9999_" + lowerLabel;
  }

  // Keywords (14)
  if (kind === 14) {
    return "!2_9999_" + lowerLabel;
  }

  // Membros reais de objeto / valores primários:
  // Method(2), Function(3), Constructor(4), Field(5), Variable(6), Property(10),
  // EnumMember(20), Constant(21), Event(23)
  var isMemberKind =
    kind === 2 ||
    kind === 3 ||
    kind === 4 ||
    kind === 5 ||
    kind === 6 ||
    kind === 10 ||
    kind === 20 ||
    kind === 21 ||
    kind === 23;

  // Analisa sortText numérico típico do TypeScript LSP ("11"=membro real, "12"=local, "15"=global, "16"=auto-import, "z..."=baixo)
  var tier = isMemberKind ? 0 : 1;
  var rank = "0011";

  if (rawSort) {
    if (rawSort.charAt(0) === "z" || rawSort.charCodeAt(0) >= 0xfe00) {
      tier = memberAccess ? 2 : Math.max(tier, 2);
      rank = "9000";
    } else if (/^\d+$/.test(rawSort)) {
      var numRank = parseInt(rawSort, 10);
      rank = String(numRank).padStart(4, "0");
      if (numRank >= 15) {
        // Globais, auto-imports ou sugestões secundárias ficam abaixo das propriedades próprias
        tier = Math.max(tier, 1);
      }
    } else if (rawSort.toLowerCase() !== lowerLabel) {
      rank = rawSort.toLowerCase().slice(0, 16);
    }
  } else if (!isMemberKind) {
    rank = "0020";
  }

  if (isDeprecated) {
    tier = Math.max(tier, 2);
  }

  return "!" + tier + "_" + rank + "_" + lowerLabel;
}

function lspCompletionKindToMonaco(monaco: any, kind?: number): number {
  var k = monaco.languages.CompletionItemKind;
  var map: Record<number, number> = {
    1: k.Text,
    2: k.Method,
    3: k.Function,
    4: k.Constructor,
    5: k.Field,
    6: k.Variable,
    7: k.Class,
    8: k.Interface,
    9: k.Module,
    10: k.Property,
    11: k.Unit,
    12: k.Value,
    13: k.Enum,
    14: k.Keyword,
    15: k.Snippet,
    16: k.Color,
    17: k.File,
    18: k.Reference,
    19: k.Folder,
    20: k.EnumMember,
    21: k.Constant,
    22: k.Struct,
    23: k.Event,
    24: k.Operator,
    25: k.TypeParameter,
  };
  return (kind && map[kind]) || k.Text;
}

function lspSymbolKindToMonaco(monaco: any, kind?: number): number {
  var s = monaco.languages.SymbolKind;
  if (typeof kind === "number" && kind >= 1 && kind <= 26) {
    return kind - 1;
  }
  return s.Variable;
}

function toMonacoMarkdown(contents: any): { value: string }[] {
  if (!contents) return [];
  if (typeof contents === "string") {
    return [{ value: contents }];
  }
  if (Array.isArray(contents)) {
    var out: { value: string }[] = [];
    for (var i = 0; i < contents.length; i++) {
      var item = contents[i];
      if (typeof item === "string") {
        out.push({ value: item });
      } else if (item && typeof item.value === "string") {
        if (item.language) {
          out.push({ value: "```" + item.language + "\n" + item.value + "\n```" });
        } else {
          out.push({ value: item.value });
        }
      }
    }
    return out;
  }
  if (typeof contents.value === "string") {
    if (contents.language) {
      return [{ value: "```" + contents.language + "\n" + contents.value + "\n```" }];
    }
    return [{ value: contents.value }];
  }
  return [];
}

function extractSelectorLanguages(selector: DocumentSelector): string[] {
  var langs: string[] = [];
  for (var i = 0; i < selector.length; i++) {
    var entry = selector[i];
    var lang = typeof entry === "string" ? entry : entry && entry.language ? entry.language : "";
    if (lang && langs.indexOf(lang) === -1) {
      langs.push(lang);
    }
  }
  return langs;
}

function toMonacoLanguages(selectorLangs: string[]): string[] {
  var out: string[] = [];
  for (var i = 0; i < selectorLangs.length; i++) {
    var l = selectorLangs[i];
    if (l === "typescriptreact") l = "typescript";
    if (l === "javascriptreact") l = "javascript";
    if (out.indexOf(l) === -1) out.push(l);
  }
  return out;
}

function resolveLspLanguageId(monacoLang: string, displayPath: string): string {
  var lower = (displayPath || "").toLowerCase();
  if (lower.slice(-4) === ".tsx") return "typescriptreact";
  if (lower.slice(-4) === ".jsx") return "javascriptreact";
  return monacoLang || "plaintext";
}

// Host ativo durante a execução síncrona de plugin.activate(context)
var currentActivatingHost: LanguageClientHostBridge | null = null;

export function __setActivatingHost(host: LanguageClientHostBridge | null): void {
  currentActivatingHost = host;
}

export class LanguageClient {
  public readonly id: string;
  public readonly name: string;

  private serverOptions: ServerOptions;
  private clientOptions: LanguageClientOptions;
  private host: LanguageClientHostBridge | null = null;

  private _state: State = State.Stopped;
  private stateListeners: Array<(e: StateChangeEvent) => void> = [];

  private ws: WebSocket | null = null;
  private nextId = 1;
  private pending: Record<number, PendingRpcRequest> = {};
  private initialized = false;
  private supportsPullDiagnostics = false;
  private disposed = false;
  private reconnectTimer: number | null = null;
  private reconnectAttempts = 0;
  private onlineHandler: (() => void) | null = null;

  private selectorLanguages: string[];
  private monacoLanguages: string[];
  private openDocs: Record<string, SyncedDocState> = {};
  private changeTimers: Record<string, number> = {};
  private disposables: Disposable[] = [];

  constructor(
    id: string,
    name: string,
    serverOptions: ServerOptions,
    clientOptions: LanguageClientOptions
  );
  constructor(
    name: string,
    serverOptions: ServerOptions,
    clientOptions: LanguageClientOptions
  );
  constructor(
    idOrName: string,
    nameOrServerOptions: string | ServerOptions,
    serverOrClientOptions: ServerOptions | LanguageClientOptions,
    maybeClientOptions?: LanguageClientOptions
  ) {
    if (typeof nameOrServerOptions === "string") {
      this.id = idOrName;
      this.name = nameOrServerOptions;
      this.serverOptions = serverOrClientOptions as ServerOptions;
      this.clientOptions = maybeClientOptions as LanguageClientOptions;
    } else {
      this.id = idOrName.toLowerCase().replace(/[^a-z0-9_-]+/g, "-");
      this.name = idOrName;
      this.serverOptions = nameOrServerOptions;
      this.clientOptions = serverOrClientOptions as LanguageClientOptions;
    }

    this.selectorLanguages = extractSelectorLanguages(
      (this.clientOptions && this.clientOptions.documentSelector) || []
    );
    this.monacoLanguages = toMonacoLanguages(this.selectorLanguages);

    if (currentActivatingHost) {
      this.host = currentActivatingHost;
    }
  }

  public get state(): State {
    return this._state;
  }

  public attachHost(host: LanguageClientHostBridge): void {
    this.host = host;
  }

  public onDidChangeState(listener: (e: StateChangeEvent) => void): Disposable {
    this.stateListeners.push(listener);
    var self = this;
    return {
      dispose: function () {
        self.stateListeners = self.stateListeners.filter(function (fn) {
          return fn !== listener;
        });
      },
    };
  }

  private setState(next: State, failed?: boolean): void {
    var oldState = this._state;
    this._state = next;
    if (oldState !== next) {
      var ev: StateChangeEvent = { oldState: oldState, newState: next };
      for (var i = 0; i < this.stateListeners.length; i++) {
        try {
          this.stateListeners[i](ev);
        } catch (_e) {
          // ignora erro em listener
        }
      }
    }
    if (this.host) {
      this.host.reportClientState(
        this.id,
        this.name,
        this.monacoLanguages,
        next,
        failed
      );
    }
  }

  public isRunning(): boolean {
    return (
      this._state === State.Running &&
      this.initialized &&
      this.ws !== null &&
      this.ws.readyState === WebSocket.OPEN
    );
  }

  /**
   * Inicia o LanguageClient e retorna um Disposable compatível com:
   *   context.subscriptions.push(client.start());
   */
  public start(): Disposable {
    this.disposed = false;
    var host = this.host || currentActivatingHost;
    if (!host) {
      throw new Error(
        "LanguageClient precisa ser iniciado dentro de um ExtensionHost (activate(context))."
      );
    }
    this.host = host;

    this.disableRedundantBuiltInDiagnostics(host.monaco);
    this.registerMonacoProviders(host.monaco);
    this.bindHostDocumentEvents(host);
    this.connectWebSocket(host);

    var self = this;
    this.onlineHandler = function () {
      if (self.disposed) return;
      self.reconnectAttempts = 0;
      self.ensureConnected();
    };
    window.addEventListener("online", this.onlineHandler);

    // Sincroniza documentos já abertos no editor compatíveis com este selector
    var existingDocs = host.getOpenDocuments();
    for (var i = 0; i < existingDocs.length; i++) {
      if (this.matchesDocument(existingDocs[i])) {
        this.handleDidOpen(existingDocs[i]);
      }
    }

    return {
      dispose: function () {
        void self.stop();
      },
    };
  }

  public stop(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.disposed = true;
    this.initialized = false;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.onlineHandler) {
      window.removeEventListener("online", this.onlineHandler);
      this.onlineHandler = null;
    }

    var timerKeys = Object.keys(this.changeTimers);
    for (var i = 0; i < timerKeys.length; i++) {
      window.clearTimeout(this.changeTimers[timerKeys[i]]);
    }
    this.changeTimers = {};
    this.rejectAllPending("LanguageClient encerrado.");

    // Limpa marcadores (diagnósticos) aplicados por este cliente nos modelos Monaco
    if (this.host && this.host.monaco && this.host.monaco.editor) {
      var m = this.host.monaco;
      var docUris = Object.keys(this.openDocs);
      for (var u = 0; u < docUris.length; u++) {
        try {
          var model = m.editor.getModel(m.Uri.parse(docUris[u]));
          if (model) {
            m.editor.setModelMarkers(model, "lsp-" + this.id, []);
          }
        } catch (_e) {
          // ignora
        }
      }
    }
    this.openDocs = {};

    for (var j = 0; j < this.disposables.length; j++) {
      try {
        this.disposables[j].dispose();
      } catch (_e) {
        // ignora
      }
    }
    this.disposables = [];

    if (this.ws) {
      try {
        if (this.ws.readyState === WebSocket.OPEN) {
          this.sendNotification("exit", undefined);
        }
        this.ws.close();
      } catch (_e) {
        // ignora
      }
      this.ws = null;
    }

    this.setState(State.Stopped, false);
    return Promise.resolve();
  }

  public sendRequest<R = any>(method: string, params?: any, timeoutMs?: number): Promise<R> {
    var self = this;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("WebSocket LSP não conectado."));
    }
    var id = this.nextId++;
    return new Promise<R>(function (resolve, reject) {
      var timer = window.setTimeout(function () {
        delete self.pending[id];
        reject(new Error("Timeout na requisição LSP: " + method));
      }, timeoutMs || 10000);

      self.pending[id] = { resolve: resolve, reject: reject, timer: timer };
      self.sendRaw({ jsonrpc: "2.0", id: id, method: method, params: params });
    });
  }

  public sendNotification(method: string, params?: any): void {
    this.sendRaw({ jsonrpc: "2.0", method: method, params: params });
  }

  private resolveServerOptions(host: LanguageClientHostBridge): WebSocketServerOptions {
    var resolved =
      typeof this.serverOptions === "function"
        ? this.serverOptions()
        : this.serverOptions;

    if (resolved && resolved.url) {
      return resolved;
    }

    var proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    var srvId = (resolved && resolved.serverId) || this.id;
    var svcId = (resolved && resolved.serviceId) || host.serviceId;
    var relPath =
      resolved && resolved.baseRelativePath !== undefined
        ? resolved.baseRelativePath
        : host.baseRelativePath;

    return {
      transport: TransportKind.websocket,
      url:
        proto +
        "//" +
        window.location.host +
        "/ws/ide/" +
        encodeURIComponent(svcId) +
        "/lsp?language=" +
        encodeURIComponent(srvId) +
        (relPath ? "&path=" + encodeURIComponent(relPath) : ""),
    };
  }

  private matchesDocument(doc: OpenDocumentSnapshot): boolean {
    return (
      this.monacoLanguages.indexOf(doc.languageId) !== -1 ||
      this.selectorLanguages.indexOf(doc.languageId) !== -1
    );
  }

  private bindHostDocumentEvents(host: LanguageClientHostBridge): void {
    var self = this;
    this.disposables.push(
      host.onDocumentOpen(function (doc) {
        if (self.matchesDocument(doc)) {
          self.handleDidOpen(doc);
        }
      })
    );
    this.disposables.push(
      host.onDocumentChange(function (doc) {
        if (self.matchesDocument(doc)) {
          self.handleDidChange(doc);
        }
      })
    );
    this.disposables.push(
      host.onDocumentSave(function (doc) {
        if (self.matchesDocument(doc)) {
          self.handleDidSave(doc);
        }
      })
    );
    this.disposables.push(
      host.onDocumentClose(function (uri) {
        self.handleDidClose(uri);
      })
    );
  }

  private disableRedundantBuiltInDiagnostics(monaco: any): void {
    if (!monaco || !monaco.languages) return;
    try {
      var disabledModeConfig = {
        completionItems: false,
        hovers: false,
        documentSymbols: false,
        definitions: false,
        references: false,
        documentHighlights: false,
        rename: false,
        diagnostics: false,
        signatureHelp: false,
        codeActions: false,
        inlayHints: false,
      };
      if (
        (this.monacoLanguages.indexOf("typescript") !== -1 ||
          this.monacoLanguages.indexOf("javascript") !== -1) &&
        monaco.languages.typescript
      ) {
        monaco.languages.typescript.typescriptDefaults.setDiagnosticsOptions({
          noSemanticValidation: true,
          noSyntaxValidation: true,
          noSuggestionDiagnostics: true,
        });
        monaco.languages.typescript.javascriptDefaults.setDiagnosticsOptions({
          noSemanticValidation: true,
          noSyntaxValidation: true,
          noSuggestionDiagnostics: true,
        });
        if (
          typeof monaco.languages.typescript.typescriptDefaults.setModeConfiguration ===
          "function"
        ) {
          monaco.languages.typescript.typescriptDefaults.setModeConfiguration(
            disabledModeConfig
          );
        }
        if (
          typeof monaco.languages.typescript.javascriptDefaults.setModeConfiguration ===
          "function"
        ) {
          monaco.languages.typescript.javascriptDefaults.setModeConfiguration(
            disabledModeConfig
          );
        }
      }
      if (
        (this.monacoLanguages.indexOf("css") !== -1 ||
          this.monacoLanguages.indexOf("scss") !== -1 ||
          this.monacoLanguages.indexOf("less") !== -1) &&
        monaco.languages.css
      ) {
        monaco.languages.css.cssDefaults.setOptions({ validate: false });
        monaco.languages.css.scssDefaults.setOptions({ validate: false });
        monaco.languages.css.lessDefaults.setOptions({ validate: false });
        var cssMode = {
          completionItems: false,
          hovers: false,
          documentSymbols: false,
          definitions: false,
          references: false,
          documentHighlights: false,
          rename: false,
          diagnostics: false,
        };
        if (typeof monaco.languages.css.cssDefaults.setModeConfiguration === "function") {
          monaco.languages.css.cssDefaults.setModeConfiguration(cssMode);
        }
        if (typeof monaco.languages.css.scssDefaults.setModeConfiguration === "function") {
          monaco.languages.css.scssDefaults.setModeConfiguration(cssMode);
        }
        if (typeof monaco.languages.css.lessDefaults.setModeConfiguration === "function") {
          monaco.languages.css.lessDefaults.setModeConfiguration(cssMode);
        }
      }
      if (this.monacoLanguages.indexOf("json") !== -1 && monaco.languages.json) {
        monaco.languages.json.jsonDefaults.setDiagnosticsOptions({ validate: false });
        if (typeof monaco.languages.json.jsonDefaults.setModeConfiguration === "function") {
          monaco.languages.json.jsonDefaults.setModeConfiguration({
            completionItems: false,
            hovers: false,
            documentSymbols: false,
            diagnostics: false,
          });
        }
      }
      if (this.monacoLanguages.indexOf("html") !== -1 && monaco.languages.html) {
        if (typeof monaco.languages.html.htmlDefaults.setModeConfiguration === "function") {
          monaco.languages.html.htmlDefaults.setModeConfiguration({
            completionItems: false,
            hovers: false,
            documentSymbols: false,
          });
        }
      }
    } catch (_e) {
      // ignora se defaults não estiverem disponíveis
    }
  }

  private scheduleReconnect(): void {
    if (this.disposed || !this.host || this.reconnectTimer !== null) return;
    var self = this;
    var delay = Math.min(15000, 1500 * Math.pow(2, Math.min(this.reconnectAttempts, 4)));
    this.reconnectAttempts++;
    this.reconnectTimer = window.setTimeout(function () {
      self.reconnectTimer = null;
      if (!self.disposed && self.host) {
        self.connectWebSocket(self.host);
      }
    }, delay);
  }

  private ensureConnected(): void {
    if (this.disposed || !this.host) return;
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.connectWebSocket(this.host);
  }

  private connectWebSocket(host: LanguageClientHostBridge): void {
    if (this.disposed) return;
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.setState(State.Starting, false);

    var opts = this.resolveServerOptions(host);
    var wsUrl = opts.url || "";
    if (wsUrl.charAt(0) === "/") {
      var proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      wsUrl = proto + "//" + window.location.host + wsUrl;
    }

    var ws: WebSocket;
    try {
      ws = new WebSocket(wsUrl);
    } catch (_e) {
      this.setState(State.Stopped, true);
      this.scheduleReconnect();
      return;
    }

    this.ws = ws;
    var self = this;

    ws.onopen = function () {
      if (self.disposed || self.ws !== ws) {
        ws.close();
        return;
      }
      self.runInitializeHandshake(host);
    };

    ws.onmessage = function (ev) {
      if (self.disposed || self.ws !== ws || typeof ev.data !== "string") return;
      try {
        var msg = JSON.parse(ev.data);
        self.handleIncomingMessage(msg);
      } catch (_e) {
        // ignora JSON inválido
      }
    };

    ws.onerror = function () {
      if (!self.disposed && self.ws === ws) {
        self.setState(State.Stopped, true);
      }
    };

    ws.onclose = function () {
      if (self.ws === ws) {
        self.ws = null;
      }
      self.initialized = false;
      self.rejectAllPending("Conexão LSP encerrada.");
      if (!self.disposed) {
        self.setState(State.Stopped, true);
        self.scheduleReconnect();
      }
    };
  }

  private sendRaw(payload: any): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    try {
      this.ws.send(JSON.stringify(payload));
    } catch (_e) {
      // ignora
    }
  }

  private rejectAllPending(reason: string): void {
    var keys = Object.keys(this.pending);
    for (var i = 0; i < keys.length; i++) {
      var id = Number(keys[i]);
      var p = this.pending[id];
      if (p) {
        window.clearTimeout(p.timer);
        p.reject(new Error(reason));
        delete this.pending[id];
      }
    }
  }

  private runInitializeHandshake(host: LanguageClientHostBridge): void {
    var self = this;
    var rootUri = displayPathToFileUri(host.openedContainerPath);

    this.sendRequest(
      "initialize",
      {
        processId: null,
        clientInfo: { name: "Starlight IDE (vscode-languageclient)", version: "1.0.0" },
        rootPath: host.openedContainerPath,
        rootUri: rootUri,
        initializationOptions: this.clientOptions.initializationOptions || undefined,
        workspaceFolders: [
          {
            uri: rootUri,
            name: host.serviceName || "workspace",
          },
        ],
        capabilities: {
          workspace: {
            workspaceFolders: true,
            configuration: true,
          },
          textDocument: {
            synchronization: {
              dynamicRegistration: false,
              willSave: false,
              willSaveWaitUntil: false,
              didSave: true,
            },
            completion: {
              dynamicRegistration: false,
              completionItem: {
                snippetSupport: true,
                commitCharactersSupport: true,
                documentationFormat: ["markdown", "plaintext"],
                deprecatedSupport: true,
                preselectSupport: true,
              },
            },
            hover: {
              dynamicRegistration: false,
              contentFormat: ["markdown", "plaintext"],
            },
            signatureHelp: {
              dynamicRegistration: false,
              signatureInformation: {
                documentationFormat: ["markdown", "plaintext"],
              },
            },
            definition: {
              dynamicRegistration: false,
              linkSupport: true,
            },
            documentSymbol: {
              dynamicRegistration: false,
              hierarchicalDocumentSymbolSupport: true,
            },
            formatting: {
              dynamicRegistration: false,
            },
            diagnostic: {
              dynamicRegistration: false,
            },
            publishDiagnostics: {
              relatedInformation: true,
            },
          },
        },
      },
      15000
    )
      .then(function (initResult) {
        if (self.disposed) return;
        self.initialized = true;
        self.reconnectAttempts = 0;
        self.supportsPullDiagnostics = Boolean(
          initResult &&
            initResult.capabilities &&
            initResult.capabilities.diagnosticProvider
        );
        self.sendNotification("initialized", {});
        self.setState(State.Running, false);

        // Reenvia todos os documentos já abertos antes do handshake completar
        var uris = Object.keys(self.openDocs);
        for (var i = 0; i < uris.length; i++) {
          var doc = self.openDocs[uris[i]];
          if (doc) {
            self.sendNotification("textDocument/didOpen", {
              textDocument: {
                uri: doc.uri,
                languageId: doc.languageId,
                version: doc.version,
                text: doc.text,
              },
            });
            if (self.supportsPullDiagnostics) {
              self.pullDiagnostics(doc.uri);
            }
          }
        }
      })
      .catch(function () {
        if (!self.disposed) {
          self.setState(State.Stopped, true);
        }
      });
  }

  private handleIncomingMessage(msg: any): void {
    if (!msg || typeof msg !== "object") return;

    if (msg.id !== undefined && msg.method === undefined) {
      var p = this.pending[msg.id];
      if (p) {
        window.clearTimeout(p.timer);
        delete this.pending[msg.id];
        if (msg.error) {
          p.reject(new Error(msg.error.message || "Erro LSP"));
        } else {
          p.resolve(msg.result);
        }
      }
      return;
    }

    if (msg.id !== undefined && typeof msg.method === "string") {
      if (msg.method === "workspace/configuration") {
        var items = msg.params && Array.isArray(msg.params.items) ? msg.params.items : [];
        var results: any[] = [];
        for (var i = 0; i < items.length; i++) {
          results.push({});
        }
        this.sendRaw({ jsonrpc: "2.0", id: msg.id, result: results });
      } else {
        this.sendRaw({ jsonrpc: "2.0", id: msg.id, result: null });
      }
      return;
    }

    if (msg.method === "textDocument/publishDiagnostics" && msg.params) {
      this.applyDiagnostics(msg.params.uri, msg.params.diagnostics || []);
    }
  }

  private applyDiagnostics(uri: string, diagnostics: any[]): void {
    var m = this.host ? this.host.monaco : null;
    if (!m || !m.editor || !uri) return;
    var model = m.editor.getModel(m.Uri.parse(uri));
    if (!model) return;

    var markers: any[] = [];
    for (var i = 0; i < diagnostics.length; i++) {
      var d = diagnostics[i];
      if (!d || !d.range) continue;
      markers.push({
        severity: lspSeverityToMonaco(m, d.severity),
        startLineNumber: (d.range.start.line || 0) + 1,
        startColumn: (d.range.start.character || 0) + 1,
        endLineNumber: (d.range.end.line || 0) + 1,
        endColumn: (d.range.end.character || 0) + 1,
        message: d.message || "",
        source: d.source || this.name,
        code: d.code !== undefined ? String(d.code) : undefined,
      });
    }
    m.editor.setModelMarkers(model, "lsp-" + this.id, markers);
  }

  private pullDiagnostics(uri: string): void {
    var self = this;
    if (!this.supportsPullDiagnostics || !this.initialized || this.disposed) return;
    if (!this.openDocs[uri]) return;

    this.sendRequest("textDocument/diagnostic", {
      textDocument: { uri: uri },
    })
      .then(function (res) {
        if (self.disposed || !self.openDocs[uri]) return;
        if (res && Array.isArray(res.items)) {
          self.applyDiagnostics(uri, res.items);
        }
      })
      .catch(function () {
        // ignora erros transitórios durante edição
      });
  }

  private handleDidOpen(doc: OpenDocumentSnapshot): void {
    var languageId = resolveLspLanguageId(doc.languageId, doc.displayPath);
    var existing = this.openDocs[doc.uri];
    if (existing) {
      if (existing.text !== doc.text) {
        this.handleDidChange(doc);
      }
      return;
    }

    var state: SyncedDocState = {
      uri: doc.uri,
      languageId: languageId,
      version: 1,
      text: doc.text,
    };
    this.openDocs[doc.uri] = state;

    if (this.initialized) {
      this.sendNotification("textDocument/didOpen", {
        textDocument: {
          uri: state.uri,
          languageId: state.languageId,
          version: state.version,
          text: state.text,
        },
      });
      if (this.supportsPullDiagnostics) {
        this.pullDiagnostics(state.uri);
      }
    } else {
      this.ensureConnected();
    }
  }

  private handleDidChange(doc: OpenDocumentSnapshot): void {
    var existing = this.openDocs[doc.uri];
    if (!existing) {
      this.handleDidOpen(doc);
      return;
    }
    existing.text = doc.text;
    existing.version += 1;
    if (!this.initialized) {
      this.ensureConnected();
    }

    if (this.changeTimers[doc.uri]) {
      window.clearTimeout(this.changeTimers[doc.uri]);
    }

    var self = this;
    var uri = doc.uri;
    var targetVersion = existing.version;
    this.changeTimers[uri] = window.setTimeout(function () {
      delete self.changeTimers[uri];
      if (!self.initialized || self.disposed) return;
      var latest = self.openDocs[uri];
      if (!latest) return;
      self.sendNotification("textDocument/didChange", {
        textDocument: {
          uri: uri,
          version: Math.max(targetVersion, latest.version),
        },
        contentChanges: [{ text: latest.text }],
      });
      if (self.supportsPullDiagnostics) {
        self.pullDiagnostics(uri);
      }
    }, 100);
  }

  private flushChangeNow(uri: string): void {
    if (this.changeTimers[uri]) {
      window.clearTimeout(this.changeTimers[uri]);
      delete this.changeTimers[uri];
      var latest = this.openDocs[uri];
      if (latest && this.initialized && !this.disposed) {
        this.sendNotification("textDocument/didChange", {
          textDocument: { uri: uri, version: latest.version },
          contentChanges: [{ text: latest.text }],
        });
      }
    }
  }

  private handleDidSave(doc: OpenDocumentSnapshot): void {
    this.flushChangeNow(doc.uri);
    if (!this.initialized || this.disposed) return;
    this.sendNotification("textDocument/didSave", {
      textDocument: { uri: doc.uri },
      text: doc.text,
    });
    if (this.supportsPullDiagnostics) {
      this.pullDiagnostics(doc.uri);
    }
  }

  private handleDidClose(uri: string): void {
    if (this.changeTimers[uri]) {
      window.clearTimeout(this.changeTimers[uri]);
      delete this.changeTimers[uri];
    }
    if (!this.openDocs[uri]) return;
    delete this.openDocs[uri];
    if (this.initialized && !this.disposed) {
      this.sendNotification("textDocument/didClose", {
        textDocument: { uri: uri },
      });
    }
  }

  private registerMonacoProviders(m: any): void {
    var self = this;
    if (!m || !m.languages) return;

    for (var li = 0; li < this.monacoLanguages.length; li++) {
      (function (langId) {
        self.disposables.push(
          m.languages.registerCompletionItemProvider(langId, {
            triggerCharacters: [".", ":", "<", '"', "'", "/", "@", "#", "-"],
            provideCompletionItems: function (model: any, position: any, context: any) {
              if (!self.isRunning()) return { suggestions: [] };
              var uri = model.uri.toString();
              if (!self.openDocs[uri]) return { suggestions: [] };
              self.flushChangeNow(uri);

              var word = model.getWordUntilPosition(position);
              var defaultRange = new m.Range(
                position.lineNumber,
                word.startColumn,
                position.lineNumber,
                word.endColumn
              );
              var memberAccess = isMemberAccessContext(model, position);

              var completionParams: Record<string, any> = {
                textDocument: { uri: uri },
                position: {
                  line: position.lineNumber - 1,
                  character: position.column - 1,
                },
              };
              if (context && typeof context.triggerKind === "number") {
                completionParams.context = {
                  triggerKind: context.triggerKind + 1,
                  triggerCharacter: context.triggerCharacter || undefined,
                };
              }

              return self
                .sendRequest("textDocument/completion", completionParams)
                .then(function (result) {
                  var rawItems = Array.isArray(result)
                    ? result
                    : result && Array.isArray(result.items)
                      ? result.items
                      : [];
                  var suggestions: any[] = [];
                  for (var j = 0; j < rawItems.length; j++) {
                    var item = rawItems[j];
                    if (!item || !item.label) continue;
                    var labelStr =
                      typeof item.label === "string"
                        ? item.label
                        : item.label && typeof item.label.label === "string"
                          ? item.label.label
                          : "";
                    if (!labelStr) continue;
                    var insertText = item.insertText || labelStr;
                    var range = defaultRange;
                    if (item.textEdit) {
                      if (item.textEdit.newText !== undefined) {
                        insertText = item.textEdit.newText;
                      }
                      if (item.textEdit.range) {
                        range = lspRangeToMonaco(m, item.textEdit.range);
                      } else if (item.textEdit.replace) {
                        range = lspRangeToMonaco(m, item.textEdit.replace);
                      }
                    }
                    var docValue = "";
                    if (typeof item.documentation === "string") {
                      docValue = item.documentation;
                    } else if (item.documentation && item.documentation.value) {
                      docValue = item.documentation.value;
                    }

                    suggestions.push({
                      label: labelStr,
                      kind: lspCompletionKindToMonaco(m, item.kind),
                      detail: item.detail || undefined,
                      documentation: docValue ? { value: docValue } : undefined,
                      insertText: insertText,
                      insertTextRules:
                        item.insertTextFormat === 2
                          ? m.languages.CompletionItemInsertTextRule.InsertAsSnippet
                          : undefined,
                      sortText: buildCompletionSortText(item, memberAccess),
                      filterText: item.filterText || undefined,
                      preselect: Boolean(item.preselect),
                      range: range,
                    });
                  }
                  return {
                    suggestions: suggestions,
                    incomplete: Boolean(result && result.isIncomplete),
                  };
                })
                .catch(function () {
                  return { suggestions: [] };
                });
            },
          })
        );

        self.disposables.push(
          m.languages.registerHoverProvider(langId, {
            provideHover: function (model: any, position: any) {
              if (!self.isRunning()) return null;
              var uri = model.uri.toString();
              if (!self.openDocs[uri]) return null;
              self.flushChangeNow(uri);

              return self
                .sendRequest("textDocument/hover", {
                  textDocument: { uri: uri },
                  position: {
                    line: position.lineNumber - 1,
                    character: position.column - 1,
                  },
                })
                .then(function (result) {
                  if (!result || !result.contents) return null;
                  var contents = toMonacoMarkdown(result.contents);
                  if (contents.length === 0) return null;
                  return {
                    range: result.range ? lspRangeToMonaco(m, result.range) : undefined,
                    contents: contents,
                  };
                })
                .catch(function () {
                  return null;
                });
            },
          })
        );

        self.disposables.push(
          m.languages.registerDefinitionProvider(langId, {
            provideDefinition: function (model: any, position: any) {
              if (!self.isRunning()) return null;
              var uri = model.uri.toString();
              if (!self.openDocs[uri]) return null;
              self.flushChangeNow(uri);

              return self
                .sendRequest("textDocument/definition", {
                  textDocument: { uri: uri },
                  position: {
                    line: position.lineNumber - 1,
                    character: position.column - 1,
                  },
                })
                .then(function (result) {
                  if (!result) return null;
                  var list = Array.isArray(result) ? result : [result];
                  var locations: any[] = [];
                  for (var k = 0; k < list.length; k++) {
                    var loc = list[k];
                    if (!loc) continue;
                    if (loc.targetUri && loc.targetSelectionRange) {
                      locations.push({
                        uri: m.Uri.parse(loc.targetUri),
                        range: lspRangeToMonaco(m, loc.targetSelectionRange),
                      });
                    } else if (loc.uri && loc.range) {
                      locations.push({
                        uri: m.Uri.parse(loc.uri),
                        range: lspRangeToMonaco(m, loc.range),
                      });
                    }
                  }
                  return locations;
                })
                .catch(function () {
                  return null;
                });
            },
          })
        );

        self.disposables.push(
          m.languages.registerSignatureHelpProvider(langId, {
            signatureHelpTriggerCharacters: ["(", ","],
            provideSignatureHelp: function (model: any, position: any) {
              if (!self.isRunning()) return null;
              var uri = model.uri.toString();
              if (!self.openDocs[uri]) return null;
              self.flushChangeNow(uri);

              return self
                .sendRequest("textDocument/signatureHelp", {
                  textDocument: { uri: uri },
                  position: {
                    line: position.lineNumber - 1,
                    character: position.column - 1,
                  },
                })
                .then(function (result) {
                  if (
                    !result ||
                    !Array.isArray(result.signatures) ||
                    result.signatures.length === 0
                  ) {
                    return null;
                  }
                  return {
                    value: {
                      signatures: result.signatures,
                      activeSignature: result.activeSignature || 0,
                      activeParameter: result.activeParameter || 0,
                    },
                    dispose: function () {},
                  };
                })
                .catch(function () {
                  return null;
                });
            },
          })
        );

        self.disposables.push(
          m.languages.registerDocumentSymbolProvider(langId, {
            provideDocumentSymbols: function (model: any) {
              if (!self.isRunning()) return [];
              var uri = model.uri.toString();
              if (!self.openDocs[uri]) return [];

              return self
                .sendRequest("textDocument/documentSymbol", {
                  textDocument: { uri: uri },
                })
                .then(function (result) {
                  if (!Array.isArray(result)) return [];
                  function mapSym(sym: any): any {
                    var range = sym.range
                      ? lspRangeToMonaco(m, sym.range)
                      : sym.location
                        ? lspRangeToMonaco(m, sym.location.range)
                        : new m.Range(1, 1, 1, 1);
                    var selRange = sym.selectionRange
                      ? lspRangeToMonaco(m, sym.selectionRange)
                      : range;
                    return {
                      name: sym.name || "",
                      detail: sym.detail || "",
                      kind: lspSymbolKindToMonaco(m, sym.kind),
                      tags: [],
                      range: range,
                      selectionRange: selRange,
                      children: Array.isArray(sym.children)
                        ? sym.children.map(mapSym)
                        : [],
                    };
                  }
                  return result.map(mapSym);
                })
                .catch(function () {
                  return [];
                });
            },
          })
        );

        self.disposables.push(
          m.languages.registerDocumentFormattingEditProvider(langId, {
            provideDocumentFormattingEdits: function (model: any, options: any) {
              if (!self.isRunning()) return [];
              var uri = model.uri.toString();
              if (!self.openDocs[uri]) return [];
              self.flushChangeNow(uri);

              return self
                .sendRequest("textDocument/formatting", {
                  textDocument: { uri: uri },
                  options: {
                    tabSize: options.tabSize || 2,
                    insertSpaces: options.insertSpaces !== false,
                  },
                })
                .then(function (edits) {
                  if (!Array.isArray(edits)) return [];
                  var out: any[] = [];
                  for (var j = 0; j < edits.length; j++) {
                    var ed = edits[j];
                    if (!ed || !ed.range) continue;
                    out.push({
                      range: lspRangeToMonaco(m, ed.range),
                      text: ed.newText || "",
                    });
                  }
                  return out;
                })
                .catch(function () {
                  return [];
                });
            },
          })
        );
      })(this.monacoLanguages[li]);
    }
  }
}
