import crypto from "crypto";
import fs from "fs";
import https from "https";
import express, { Router } from "express";
import session from "express-session";
import { createAuthRouter } from "../../app/routes/auth.routes";
import { createPanelRouter } from "../../app/routes/panel.routes";
import {
  ensureTraefikTlsProviderToken,
  loadServerConfig,
  PUBLIC_DIR,
  ROOT_DIR,
} from "./config";
import { readdir } from "fs/promises";
import { join } from "path";
import { ensurePanelPasswordHashed, requireAuthApi } from "./auth";
import {
  buildTraefikDynamicTlsPayload,
  startAppServicesCronScheduler,
  startAppServicesDockerEventWatcher,
} from "./appServices";
import { attachIdeWebSocketProxy, mountIdeHttpProxy } from "./ideProxy";
import { shutdownAllSubprocesses } from "./processManager";
import {
  ensureTraefikHttpTlsProviderEnabled,
  TRAEFIK_TLS_ENDPOINT_PATH,
  TRAEFIK_TLS_HEADER_NAME,
} from "./traefikPlugin";
import { open } from "lmdb";

export class LmdbSessionStore extends session.Store {
  private db: ReturnType<typeof open>;

  constructor(db: ReturnType<typeof open>) {
    super();
    this.db = db;
  }

  get(sid: string, callback: (err: any, session?: session.SessionData | null) => void): void {
    try {
      const record = this.db.get(sid) as
        | { session?: session.SessionData; expires?: number | null }
        | undefined;
      if (!record || !record.session) {
        callback(null, null);
        return;
      }
      if (record.expires && record.expires <= Date.now()) {
        this.destroy(sid, () => callback(null, null));
        return;
      }
      callback(null, record.session);
    } catch (err) {
      callback(err);
    }
  }

  set(sid: string, sess: session.SessionData, callback?: (err?: any) => void): void {
    try {
      const maxAge = sess.cookie?.maxAge;
      const expires = typeof maxAge === "number" ? Date.now() + maxAge : null;
      this.db
        .put(sid, { session: sess, expires })
        .then(() => callback?.(null))
        .catch((err) => callback?.(err));
    } catch (err) {
      callback?.(err);
    }
  }

  destroy(sid: string, callback?: (err?: any) => void): void {
    this.db
      .remove(sid)
      .then(() => callback?.(null))
      .catch((err) => callback?.(err));
  }

  touch(sid: string, sess: session.SessionData, callback?: () => void): void {
    this.set(sid, sess, () => callback?.());
  }

  async destroyAllExcept(keepSid?: string): Promise<number> {
    const keysToRemove: string[] = [];
    for (const key of this.db.getKeys()) {
      const sid = String(key);
      if (!keepSid || sid !== keepSid) {
        keysToRemove.push(sid);
      }
    }
    for (const sid of keysToRemove) {
      await this.db.remove(sid);
    }
    return keysToRemove.length;
  }
}

let activeSessionStore: LmdbSessionStore | null = null;

/**
 * Invalida todas as outras sessões ativas do painel armazenadas no LMDB,
 * mantendo opcionalmente apenas o SID da sessão atual.
 */
export async function invalidateAllOtherPanelSessions(keepSid?: string): Promise<number> {
  if (activeSessionStore) {
    return activeSessionStore.destroyAllExcept(keepSid);
  }
  const sessionDbPath = join(ROOT_DIR, "db", "session.lmdb");
  if (!fs.existsSync(sessionDbPath)) {
    return 0;
  }
  const db = open(sessionDbPath, { compression: true });
  try {
    const tempStore = new LmdbSessionStore(db);
    return await tempStore.destroyAllExcept(keepSid);
  } finally {
    await db.close();
  }
}

export class Application {
  private app: express.Application;
  private server: https.Server | null = null;
  private sessionMiddleware!: express.RequestHandler;
  private port: number;
  private sslKeyPath: string;
  private sslCertPath: string;

  constructor() {
    const serverConfig = loadServerConfig();
    this.port = serverConfig.port;
    this.sslKeyPath = serverConfig.sslKeyPath;
    this.sslCertPath = serverConfig.sslCertPath;
    this.app = express();

    this.configureMiddlewares(serverConfig.sessionSecret);
    this.loadRoutes();
  }

  private configureMiddlewares(configuredSecret?: string): void {
    const sessionSecret = configuredSecret || crypto.randomBytes(32).toString("hex");

    this.app.disable("x-powered-by");

    const sessionDbDir = join(ROOT_DIR, "db");
    fs.mkdirSync(sessionDbDir, { recursive: true });
    const db = open(join(sessionDbDir, "session.lmdb"), {
      compression: true,
    });

    const sessionStore = new LmdbSessionStore(db);
    activeSessionStore = sessionStore;

    this.sessionMiddleware = session({
      name: "starlight_sess_id",
      secret: sessionSecret,
      resave: true,
      saveUninitialized: false,
      cookie: {
        httpOnly: true,
        sameSite: "lax",
        secure: true,
        maxAge: 1000 * 60 * 60 * 12,
      },
      store: sessionStore,
    });
    this.app.use(this.sessionMiddleware);

    // Proxy HTTP autenticado para os containers isolados da IDE (starlight-ide por serviço)
    mountIdeHttpProxy(this.app);

    this.app.use(
      express.static(PUBLIC_DIR, {
        setHeaders: (res, filePath) => {
          if (/\.[a-f0-9]{8}\.(js|css)$/i.test(filePath)) {
            res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
          } else {
            res.setHeader("Cache-Control", "no-cache");
          }
        },
      })
    );
  }

  private loadRoutes(): void {
    // Endpoint interno autenticado para o HTTP Provider do Traefik (--providers.http)
    // servir certificados TLS autoassinados em memória, sem arquivos dinâmicos em disco.
    const expectedTraefikToken = ensureTraefikTlsProviderToken();
    const expectedTraefikHash = crypto
      .createHash("sha256")
      .update(expectedTraefikToken, "utf8")
      .digest();

    this.app.get(TRAEFIK_TLS_ENDPOINT_PATH, async (req, res) => {
      const rawHeader = req.headers[TRAEFIK_TLS_HEADER_NAME.toLowerCase()];
      const provided = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader || "";
      const providedHash = crypto.createHash("sha256").update(String(provided), "utf8").digest();
      if (!provided || !crypto.timingSafeEqual(providedHash, expectedTraefikHash)) {
        res.status(401).json({ ok: false, error: "Unauthorized" });
        return;
      }

      try {
        const payload = await buildTraefikDynamicTlsPayload();
        res.setHeader("Cache-Control", "no-store");
        res.json(payload);
      } catch {
        res.status(500).json({ ok: false, error: "Failed to build TLS payload" });
      }
    });

    this.app.use(createAuthRouter());
  }

  private loadTlsOptions(): https.ServerOptions {
    if (!fs.existsSync(this.sslKeyPath)) {
      throw new Error(
        `Chave privada SSL não encontrada em ${this.sslKeyPath}. Configure SSL_KEY em conf/panel.json.`
      );
    }
    if (!fs.existsSync(this.sslCertPath)) {
      throw new Error(
        `Certificado SSL não encontrado em ${this.sslCertPath}. Configure SSL_CERT em conf/panel.json.`
      );
    }

    return {
      key: fs.readFileSync(this.sslKeyPath),
      cert: fs.readFileSync(this.sslCertPath),
    };
  }

  public getApp(): express.Application {
    return this.app;
  }

  public async start(portOverride?: number): Promise<https.Server> {
    await ensurePanelPasswordHashed().catch((err) => {
      console.error("[auth] Aviso ao migrar senha para Argon2id:", err);
    });
    const listenPort = portOverride ?? this.port;
    const tlsOptions = this.loadTlsOptions();
    const server = https.createServer(tlsOptions, this.app);
    this.server = server;
    const route = Router();


    const apiFiles: string[] = [];
    for await (const filename of list('app/api/', '')) {
      apiFiles.push(filename);
    }

    // Registra rotas estáticas antes de rotas parametrizadas ([id]) e catch-all ([...slug])
    apiFiles.sort((a, b) => {
      const score = (name: string) => {
        if (name.includes("[...")) return 2;
        if (name.includes("[")) return 1;
        return 0;
      };
      const diff = score(a) - score(b);
      return diff !== 0 ? diff : a.localeCompare(b);
    });

    for (const filename of apiFiles) {
      const file = filename.split(".");
      file.pop();
      const apiRoutePath = "/" + file.join(".").replace(/\[(\.\.\.)?([^\]]+)\]/g, (m, m1, m2) => {
        if(m1) return "*" + m2;
        else return ":" + m2;
      }).replace(/\/index$/, "");

      const imp = await import("../../app/api/" + file.join("."));
      if(typeof imp?.default === "function") route.all(apiRoutePath, imp.default);
      if(typeof imp?.get === "function") route.get(apiRoutePath, imp.get);
      if(typeof imp?.post === "function") route.post(apiRoutePath, imp.post);
      if(typeof imp?.put === "function") route.put(apiRoutePath, imp.put);
      if(typeof imp?.delete === "function") route.delete(apiRoutePath, imp.delete);
      if(typeof imp?.head === "function") route.head(apiRoutePath, imp.head);
    }

    this.app.use('/api', requireAuthApi, route);
    this.app.use(createPanelRouter());

    attachIdeWebSocketProxy(server, this.sessionMiddleware);
    startAppServicesCronScheduler();
    startAppServicesDockerEventWatcher();
    void ensureTraefikHttpTlsProviderEnabled(listenPort).catch(() => {});

    return server.listen(listenPort, () => {
      console.log(`[panel] Servidor Express HTTPS rodando em https://localhost:${listenPort}`);
    });
  }

  public async stop(): Promise<void> {
    const activeServer = this.server;
    this.server = null;

    if (activeServer) {
      await new Promise<void>((resolve) => {
        const done = () => resolve();
        try {
          activeServer.close(done);
          if (typeof activeServer.closeIdleConnections === "function") {
            activeServer.closeIdleConnections();
          }
          if (typeof activeServer.closeAllConnections === "function") {
            activeServer.closeAllConnections();
          }
        } catch {
          resolve();
        }
        setTimeout(resolve, 400).unref();
      });
    }

    await shutdownAllSubprocesses(500);
  }
}

async function* list(basePath: string, relativePath: string = ""): AsyncGenerator<string> {
  const fullPath = join(basePath, relativePath);

  for (const file of await readdir(fullPath, { withFileTypes: true })) {
    const nextRelative = join(relativePath, file.name);

    if (file.isDirectory()) {
      yield* list(basePath, nextRelative);
    } else if (file.isFile()) {
      yield nextRelative;
    }
  }
}