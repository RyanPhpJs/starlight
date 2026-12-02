// ExtensionHost estilo VS Code: ativa plugins por linguagem e gerencia context.subscriptions
import { __setActivatingHost, displayPathToFileUri } from "./client";
import {
  State,
  type Disposable,
  type ExtensionContext,
  type LanguageClientHostBridge,
  type LspStatusInfo,
  type OpenDocumentSnapshot,
  type VscodePlugin,
} from "./types";

interface ActivatedPluginRecord {
  plugin: VscodePlugin;
  context: ExtensionContext;
}

interface ClientRuntimeStatus {
  name: string;
  languages: string[];
  state: State;
  failed: boolean;
}

export class ExtensionHost implements LanguageClientHostBridge {
  public readonly serviceId: string;
  public readonly serviceName: string;
  public readonly openedContainerPath: string;
  public readonly baseRelativePath: string;
  public readonly monaco: any;

  private onStatusChange: (status: LspStatusInfo) => void;
  private registeredPlugins: VscodePlugin[] = [];
  private activatedPlugins: Record<string, ActivatedPluginRecord> = {};
  private clientStatuses: Record<string, ClientRuntimeStatus> = {};
  private activeLanguage: string | null = null;

  private openDocs: Record<string, OpenDocumentSnapshot> = {};
  private openListeners: Array<(doc: OpenDocumentSnapshot) => void> = [];
  private changeListeners: Array<(doc: OpenDocumentSnapshot) => void> = [];
  private saveListeners: Array<(doc: OpenDocumentSnapshot) => void> = [];
  private closeListeners: Array<(uri: string) => void> = [];

  constructor(opts: {
    serviceId: string;
    serviceName: string;
    openedContainerPath: string;
    baseRelativePath: string;
    monaco: any;
    plugins: VscodePlugin[];
    onStatusChange: (status: LspStatusInfo) => void;
  }) {
    this.serviceId = opts.serviceId;
    this.serviceName = opts.serviceName;
    this.openedContainerPath = opts.openedContainerPath;
    this.baseRelativePath = opts.baseRelativePath;
    this.monaco = opts.monaco;
    this.registeredPlugins = opts.plugins || [];
    this.onStatusChange = opts.onStatusChange;
  }

  public getOpenDocuments(): OpenDocumentSnapshot[] {
    var out: OpenDocumentSnapshot[] = [];
    var keys = Object.keys(this.openDocs);
    for (var i = 0; i < keys.length; i++) {
      out.push(this.openDocs[keys[i]]);
    }
    return out;
  }

  public onDocumentOpen(listener: (doc: OpenDocumentSnapshot) => void): Disposable {
    this.openListeners.push(listener);
    var self = this;
    return {
      dispose: function () {
        self.openListeners = self.openListeners.filter(function (fn) {
          return fn !== listener;
        });
      },
    };
  }

  public onDocumentChange(listener: (doc: OpenDocumentSnapshot) => void): Disposable {
    this.changeListeners.push(listener);
    var self = this;
    return {
      dispose: function () {
        self.changeListeners = self.changeListeners.filter(function (fn) {
          return fn !== listener;
        });
      },
    };
  }

  public onDocumentSave(listener: (doc: OpenDocumentSnapshot) => void): Disposable {
    this.saveListeners.push(listener);
    var self = this;
    return {
      dispose: function () {
        self.saveListeners = self.saveListeners.filter(function (fn) {
          return fn !== listener;
        });
      },
    };
  }

  public onDocumentClose(listener: (uri: string) => void): Disposable {
    this.closeListeners.push(listener);
    var self = this;
    return {
      dispose: function () {
        self.closeListeners = self.closeListeners.filter(function (fn) {
          return fn !== listener;
        });
      },
    };
  }

  public reportClientState(
    clientId: string,
    clientName: string,
    languages: string[],
    state: State,
    failed?: boolean
  ): void {
    this.clientStatuses[clientId] = {
      name: clientName,
      languages: languages,
      state: state,
      failed: Boolean(failed),
    };
    this.emitStatusForActiveLanguage();
  }

  private findPluginForLanguage(language: string): VscodePlugin | null {
    var norm = (language || "").toLowerCase();
    if (!norm) return null;
    for (var i = 0; i < this.registeredPlugins.length; i++) {
      var p = this.registeredPlugins[i];
      if (p.id === norm || p.languages.indexOf(norm) !== -1) {
        return p;
      }
    }
    return null;
  }

  private ensurePluginActivatedForLanguage(language: string): void {
    var plugin = this.findPluginForLanguage(language);
    if (!plugin) return;
    if (this.activatedPlugins[plugin.id]) return;

    var context: ExtensionContext = {
      extensionId: plugin.id,
      subscriptions: [],
      serviceId: this.serviceId,
      serviceName: this.serviceName,
      workspacePath: this.openedContainerPath,
      workspaceUri: displayPathToFileUri(this.openedContainerPath),
      baseRelativePath: this.baseRelativePath,
      monaco: this.monaco,
      host: this,
    };

    this.activatedPlugins[plugin.id] = { plugin: plugin, context: context };

    __setActivatingHost(this);
    try {
      plugin.activate(context);
    } finally {
      __setActivatingHost(null);
    }
  }

  private emitStatusForActiveLanguage(): void {
    var lang = this.activeLanguage;
    if (!lang) {
      this.onStatusChange({ state: "idle", serverName: null, language: null });
      return;
    }

    var plugin = this.findPluginForLanguage(lang);
    if (!plugin) {
      this.onStatusChange({ state: "unavailable", serverName: null, language: lang });
      return;
    }

    var clientIds = Object.keys(this.clientStatuses);
    for (var i = 0; i < clientIds.length; i++) {
      var st = this.clientStatuses[clientIds[i]];
      if (
        clientIds[i] === plugin.id ||
        st.languages.indexOf(lang) !== -1
      ) {
        var mapped: LspStatusInfo["state"] =
          st.state === State.Running
            ? "ready"
            : st.state === State.Starting
              ? "connecting"
              : st.failed
                ? "error"
                : "idle";
        this.onStatusChange({
          state: mapped,
          serverName: st.name,
          language: lang,
        });
        return;
      }
    }

    this.onStatusChange({
      state: "connecting",
      serverName: plugin.name,
      language: lang,
    });
  }

  public notifyActiveLanguage(language: string | null): void {
    this.activeLanguage = language;
    if (language) {
      this.ensurePluginActivatedForLanguage(language);
    }
    this.emitStatusForActiveLanguage();
  }

  public openDocument(displayPath: string, languageId: string, text: string): void {
    var uri = displayPathToFileUri(displayPath);
    var doc: OpenDocumentSnapshot = {
      uri: uri,
      displayPath: displayPath,
      languageId: languageId,
      text: text,
    };
    this.openDocs[uri] = doc;
    this.ensurePluginActivatedForLanguage(languageId);

    for (var i = 0; i < this.openListeners.length; i++) {
      this.openListeners[i](doc);
    }
  }

  public changeDocument(displayPath: string, languageId: string, text: string): void {
    var uri = displayPathToFileUri(displayPath);
    var doc: OpenDocumentSnapshot = {
      uri: uri,
      displayPath: displayPath,
      languageId: languageId,
      text: text,
    };
    this.openDocs[uri] = doc;

    for (var i = 0; i < this.changeListeners.length; i++) {
      this.changeListeners[i](doc);
    }
  }

  public saveDocument(displayPath: string, languageId: string, text: string): void {
    var uri = displayPathToFileUri(displayPath);
    var doc: OpenDocumentSnapshot = {
      uri: uri,
      displayPath: displayPath,
      languageId: languageId,
      text: text,
    };
    this.openDocs[uri] = doc;

    for (var i = 0; i < this.saveListeners.length; i++) {
      this.saveListeners[i](doc);
    }
  }

  public closeDocument(displayPath: string): void {
    var uri = displayPathToFileUri(displayPath);
    delete this.openDocs[uri];

    for (var i = 0; i < this.closeListeners.length; i++) {
      this.closeListeners[i](uri);
    }
  }

  public dispose(): void {
    var pluginIds = Object.keys(this.activatedPlugins);
    for (var i = 0; i < pluginIds.length; i++) {
      var rec = this.activatedPlugins[pluginIds[i]];
      if (rec.plugin.deactivate) {
        try {
          rec.plugin.deactivate();
        } catch (_e) {
          // ignora
        }
      }
      var subs = rec.context.subscriptions;
      for (var j = subs.length - 1; j >= 0; j--) {
        try {
          if (subs[j] && typeof subs[j].dispose === "function") {
            subs[j].dispose();
          }
        } catch (_e) {
          // ignora
        }
      }
      rec.context.subscriptions.length = 0;
    }

    this.activatedPlugins = {};
    this.clientStatuses = {};
    this.openDocs = {};
    this.openListeners = [];
    this.changeListeners = [];
    this.saveListeners = [];
    this.closeListeners = [];
  }
}
