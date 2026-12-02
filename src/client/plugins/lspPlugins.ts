// Plugins LSP no padrão oficial de extensões do VS Code:
//   activate(context) { ... context.subscriptions.push(client.start()); }
import {
  LanguageClient,
  TransportKind,
  type ExtensionContext,
  type LanguageClientOptions,
  type LspServerCapability,
  type ServerOptions,
  type VscodePlugin,
} from "vscode-languageclient";

export var typescriptLspPlugin: VscodePlugin = {
  id: "typescript",
  name: "TypeScript 7 Native LSP",
  languages: ["typescript", "javascript", "typescriptreact", "javascriptreact"],
  activate: function (context: ExtensionContext) {
    var serverOptions: ServerOptions = {
      transport: TransportKind.websocket,
      serverId: "typescript",
      serviceId: context.serviceId,
      baseRelativePath: context.baseRelativePath,
    };
    var clientOptions: LanguageClientOptions = {
      documentSelector: [
        { scheme: "file", language: "typescript" },
        { scheme: "file", language: "javascript" },
        { scheme: "file", language: "typescriptreact" },
        { scheme: "file", language: "javascriptreact" },
      ],
    };
    var client = new LanguageClient(
      "typescript",
      "TypeScript 7 Native LSP",
      serverOptions,
      clientOptions
    );
    context.subscriptions.push(client.start());
  },
};

export var htmlLspPlugin: VscodePlugin = {
  id: "html",
  name: "HTML Language Server",
  languages: ["html"],
  activate: function (context: ExtensionContext) {
    var serverOptions: ServerOptions = {
      transport: TransportKind.websocket,
      serverId: "html",
      serviceId: context.serviceId,
      baseRelativePath: context.baseRelativePath,
    };
    var clientOptions: LanguageClientOptions = {
      documentSelector: [{ scheme: "file", language: "html" }],
    };
    var client = new LanguageClient(
      "html",
      "HTML Language Server",
      serverOptions,
      clientOptions
    );
    context.subscriptions.push(client.start());
  },
};

export var cssLspPlugin: VscodePlugin = {
  id: "css",
  name: "CSS/SCSS/LESS Language Server",
  languages: ["css", "scss", "less"],
  activate: function (context: ExtensionContext) {
    var serverOptions: ServerOptions = {
      transport: TransportKind.websocket,
      serverId: "css",
      serviceId: context.serviceId,
      baseRelativePath: context.baseRelativePath,
    };
    var clientOptions: LanguageClientOptions = {
      documentSelector: [
        { scheme: "file", language: "css" },
        { scheme: "file", language: "scss" },
        { scheme: "file", language: "less" },
      ],
    };
    var client = new LanguageClient(
      "css",
      "CSS/SCSS/LESS Language Server",
      serverOptions,
      clientOptions
    );
    context.subscriptions.push(client.start());
  },
};

export var jsonLspPlugin: VscodePlugin = {
  id: "json",
  name: "JSON Language Server",
  languages: ["json", "jsonc"],
  activate: function (context: ExtensionContext) {
    var serverOptions: ServerOptions = {
      transport: TransportKind.websocket,
      serverId: "json",
      serviceId: context.serviceId,
      baseRelativePath: context.baseRelativePath,
    };
    var clientOptions: LanguageClientOptions = {
      documentSelector: [
        { scheme: "file", language: "json" },
        { scheme: "file", language: "jsonc" },
      ],
    };
    var client = new LanguageClient(
      "json",
      "JSON Language Server",
      serverOptions,
      clientOptions
    );
    context.subscriptions.push(client.start());
  },
};

export var markdownLspPlugin: VscodePlugin = {
  id: "markdown",
  name: "Markdown Language Server",
  languages: ["markdown"],
  activate: function (context: ExtensionContext) {
    var serverOptions: ServerOptions = {
      transport: TransportKind.websocket,
      serverId: "markdown",
      serviceId: context.serviceId,
      baseRelativePath: context.baseRelativePath,
    };
    var clientOptions: LanguageClientOptions = {
      documentSelector: [{ scheme: "file", language: "markdown" }],
    };
    var client = new LanguageClient(
      "markdown",
      "Markdown Language Server",
      serverOptions,
      clientOptions
    );
    context.subscriptions.push(client.start());
  },
};

export function createGenericLspPlugin(cap: LspServerCapability): VscodePlugin {
  return {
    id: cap.id,
    name: cap.name,
    languages: cap.languages.slice(),
    activate: function (context: ExtensionContext) {
      var serverOptions: ServerOptions = {
        transport: TransportKind.websocket,
        serverId: cap.id,
        serviceId: context.serviceId,
        baseRelativePath: context.baseRelativePath,
      };
      var clientOptions: LanguageClientOptions = {
        documentSelector: cap.languages.map(function (lang) {
          return { scheme: "file", language: lang };
        }),
      };
      var client = new LanguageClient(
        cap.id,
        cap.name,
        serverOptions,
        clientOptions
      );
      context.subscriptions.push(client.start());
    },
  };
}

var BUILTIN_PLUGINS_BY_ID: Record<string, VscodePlugin> = {
  typescript: typescriptLspPlugin,
  html: htmlLspPlugin,
  css: cssLspPlugin,
  json: jsonLspPlugin,
  markdown: markdownLspPlugin,
};

/**
 * Monta a lista de plugins VS Code disponíveis para o ExtensionHost com base
 * nos servidores LSP anunciados pelo backend.
 */
export function createIdeLspPlugins(
  availableServers: LspServerCapability[]
): VscodePlugin[] {
  var list = availableServers || [];
  var plugins: VscodePlugin[] = [];
  for (var i = 0; i < list.length; i++) {
    var cap = list[i];
    var builtin = BUILTIN_PLUGINS_BY_ID[cap.id];
    plugins.push(builtin || createGenericLspPlugin(cap));
  }
  return plugins;
}
