// Tipos compatíveis com VS Code Extension API & vscode-languageclient (Chrome 100+)

export interface Disposable {
  dispose(): void;
}

export enum TransportKind {
  stdio = 0,
  ipc = 1,
  pipe = 2,
  socket = 3,
  websocket = 4,
}

export enum State {
  Stopped = 1,
  Running = 2,
  Starting = 3,
}

export interface StateChangeEvent {
  oldState: State;
  newState: State;
}

export interface DocumentFilter {
  language?: string;
  scheme?: string;
  pattern?: string;
}

export type DocumentSelector = Array<string | DocumentFilter>;

export interface WebSocketServerOptions {
  transport: TransportKind.websocket;
  /** URL completa (wss://...) ou caminho relativo (/ws/ide/.../lsp?...) */
  url?: string;
  /** ID do servidor LSP no backend (usado quando url não é passada explicitamente) */
  serverId?: string;
  serviceId?: string;
  baseRelativePath?: string;
}

export type ServerOptions = WebSocketServerOptions | (() => WebSocketServerOptions);

export interface LanguageClientOptions {
  documentSelector: DocumentSelector;
  initializationOptions?: Record<string, any>;
  synchronize?: {
    configurationSection?: string | string[];
  };
}

export interface LspServerCapability {
  id: string;
  name: string;
  languages: string[];
  source?: "default" | "workspace";
  description?: string;
}

export type LspInstallMethod = "npm" | "openvsx-vsix" | "container-binary" | "external";
export type LspCatalogSource = "additional" | "microsoft-lsp";

export interface LspCatalogItem {
  id: string;
  name: string;
  description: string;
  languages: string[];
  installed: boolean;
  defaultInstalled?: boolean;
  installMethod: LspInstallMethod;
  source: LspCatalogSource;
  packageName?: string;
  category?: string;
  maintainer?: string;
  implLanguage?: string;
  repoUrl?: string;
  featured?: boolean;
}

export interface LspStatusInfo {
  state: "idle" | "connecting" | "ready" | "unavailable" | "error";
  serverName: string | null;
  language: string | null;
}

export interface OpenDocumentSnapshot {
  uri: string;
  displayPath: string;
  languageId: string;
  text: string;
}

export interface LanguageClientHostBridge {
  readonly serviceId: string;
  readonly serviceName: string;
  readonly openedContainerPath: string;
  readonly baseRelativePath: string;
  readonly monaco: any;
  getOpenDocuments(): OpenDocumentSnapshot[];
  onDocumentOpen(listener: (doc: OpenDocumentSnapshot) => void): Disposable;
  onDocumentChange(listener: (doc: OpenDocumentSnapshot) => void): Disposable;
  onDocumentSave(listener: (doc: OpenDocumentSnapshot) => void): Disposable;
  onDocumentClose(listener: (uri: string) => void): Disposable;
  reportClientState(clientId: string, clientName: string, languages: string[], state: State, failed?: boolean): void;
}

export interface ExtensionContext {
  readonly extensionId: string;
  readonly subscriptions: Disposable[];
  readonly serviceId: string;
  readonly serviceName: string;
  readonly workspacePath: string;
  readonly workspaceUri: string;
  readonly baseRelativePath: string;
  readonly monaco: any;
  readonly host: LanguageClientHostBridge;
}

export interface VscodePlugin {
  id: string;
  name: string;
  languages: string[];
  activate(context: ExtensionContext): void | Promise<void>;
  deactivate?(): void | Promise<void>;
}
