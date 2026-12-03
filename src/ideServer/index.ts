import crypto from "node:crypto";
import fs from "node:fs";
import { readdir } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import express, { Router, type NextFunction, type Request, type Response } from "express";
import { ROOT_DIR } from "../sys/config";
import { attachIdeAcpWebSocketServer } from "../sys/ideAcp";
import {
  attachIdeTerminalWebSocketServer,
  setIdeIdleSelfShutdownHook,
  touchIdeSessionActivity,
} from "../sys/ideTerminal";
import { attachLspWebSocketServer } from "../sys/lspManager";
import { shutdownAllSubprocesses } from "../sys/processManager";

const IDE_PORT = Number(process.env.IDE_PORT || "3100");
const IDE_INTERNAL_TOKEN = (process.env.IDE_INTERNAL_TOKEN || "").trim();
const IDE_VIEW_PATH = path.join(ROOT_DIR, "views", "ide.html");
const IDE_ASSETS_DIR = path.join(ROOT_DIR, "public", "ide-assets");
const IDE_MANIFEST_PATH = path.join(IDE_ASSETS_DIR, "manifest.json");

function safeTokenEquals(a: string, b: string): boolean {
  if (!a || !b) return false;
  const ha = crypto.createHash("sha256").update(a, "utf8").digest();
  const hb = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(ha, hb);
}

function isInternalAuthorized(req: http.IncomingMessage): boolean {
  if (!IDE_INTERNAL_TOKEN) return true;
  const raw = req.headers["x-starlight-ide-token"];
  const token = Array.isArray(raw) ? raw[0] : raw || "";
  return safeTokenEquals(String(token), IDE_INTERNAL_TOKEN);
}

function escapeJsonForHtml(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function loadIdeAssetManifest(): { "ide.js": string; "panel.css": string } {
  if (!fs.existsSync(IDE_MANIFEST_PATH)) {
    throw new Error(
      `Manifesto da IDE não encontrado em ${IDE_MANIFEST_PATH}. Execute "npm run build:ide".`
    );
  }
  const parsed = JSON.parse(fs.readFileSync(IDE_MANIFEST_PATH, "utf8"));
  if (typeof parsed["ide.js"] !== "string" || typeof parsed["panel.css"] !== "string") {
    throw new Error("public/ide-assets/manifest.json inválido.");
  }
  return {
    "ide.js": parsed["ide.js"],
    "panel.css": parsed["panel.css"],
  };
}

function renderIdeHtml(serviceId: string, user: string): string {
  const template = fs.readFileSync(IDE_VIEW_PATH, "utf8");
  const assets = loadIdeAssetManifest();
  const encId = encodeURIComponent(serviceId);
  const vendorBase = `/ide/${encId}/vendor`;
  const state = {
    page: "ide",
    authenticated: true,
    user: user || "admin",
    serviceId,
  };

  return template
    .replace("{{TITLE}}", "Starlight IDE")
    .replace("{{IDE_CSS}}", `/ide/${encId}/assets/${assets["panel.css"]}`)
    .replace("{{IDE_JS}}", `/ide/${encId}/assets/${assets["ide.js"]}`)
    .replace("{{IDE_VENDOR_BASE}}", escapeJsonForHtml(vendorBase))
    .replace("{{INITIAL_STATE}}", escapeJsonForHtml(state));
}

async function* walkFiles(basePath: string, relativePath: string = ""): AsyncGenerator<string> {
  const fullPath = path.join(basePath, relativePath);
  for (const entry of await readdir(fullPath, { withFileTypes: true })) {
    const nextRel = path.join(relativePath, entry.name);
    if (entry.isDirectory()) {
      yield* walkFiles(basePath, nextRel);
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      yield nextRel;
    }
  }
}

async function startIdeServer(): Promise<void> {
  const app = express();
  app.disable("x-powered-by");

  // Healthcheck interno sem exigir token (usado pelo orquestrador do painel ao iniciar o container)
  app.get("/healthz", (_req: Request, res: Response) => {
    res.json({ ok: true, role: "starlight-ide" });
  });

  // Validação obrigatória do token interno injetado exclusivamente pelo proxy do painel
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (!isInternalAuthorized(req)) {
      res.status(401).json({ ok: false, error: "Acesso direto não autorizado ao servidor IDE." });
      return;
    }
    const proxiedUser = req.headers["x-starlight-ide-user"];
    (req as any).session = {
      authenticated: true,
      user:
        typeof proxiedUser === "string" && proxiedUser.trim()
          ? proxiedUser.trim()
          : "admin",
    };
    next();
  });

  // Não aplica express.json() globalmente para que @app/router respeite o limit de cada rota
  // (padrão 5MB e rotas que declaram mais, como formatação/edição) e uploads binários fluam intactos.

  // Estáticos da IDE isolados por /:serviceId (garantindo roteamento 100% dedicado por container)
  app.use(
    "/ide/:serviceId/assets",
    express.static(IDE_ASSETS_DIR, {
      setHeaders: (res, filePath) => {
        if (/\.[a-f0-9]{8}\.(js|css)$/i.test(filePath)) {
          res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        } else {
          res.setHeader("Cache-Control", "no-cache");
        }
      },
    })
  );

  app.use(
    "/ide/:serviceId/vendor/monaco",
    express.static(path.join(ROOT_DIR, "node_modules", "monaco-editor", "min"), {
      setHeaders: (res) => {
        res.setHeader("Cache-Control", "public, max-age=86400");
      },
    })
  );

  app.use(
    "/ide/:serviceId/vendor/onig",
    express.static(path.join(ROOT_DIR, "node_modules", "vscode-oniguruma", "release"), {
      setHeaders: (res, filePath) => {
        res.setHeader("Cache-Control", "public, max-age=86400");
        if (filePath.endsWith(".wasm")) {
          res.setHeader("Content-Type", "application/wasm");
        }
      },
    })
  );

  app.use(
    "/ide/:serviceId/vendor/grammars",
    express.static(path.join(ROOT_DIR, "node_modules", "tm-grammars", "grammars"), {
      setHeaders: (res) => {
        res.setHeader("Cache-Control", "public, max-age=86400");
      },
    })
  );

  // Carrega dinamicamente todas as rotas de API da IDE em src/ideServer/api/
  const apiRouter = Router();
  const apiRoot = path.join(ROOT_DIR, "src", "ideServer", "api");
  const apiFiles: string[] = [];
  for await (const rel of walkFiles(apiRoot)) {
    apiFiles.push(rel);
  }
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
    const noExt = filename.replace(/\.ts$/, "");
    const routePath =
      "/" +
      noExt
        .split(path.sep)
        .join("/")
        .replace(/\[(\.\.\.)?([^\]]+)\]/g, (_m, m1, m2) => (m1 ? "*" + m2 : ":" + m2))
        .replace(/\/index$/, "");

    const imp = await import("./api/" + noExt.split(path.sep).join("/"));
    if (typeof imp?.default === "function") apiRouter.all(routePath, imp.default);
    if (typeof imp?.get === "function") apiRouter.get(routePath, imp.get);
    if (typeof imp?.post === "function") apiRouter.post(routePath, imp.post);
    if (typeof imp?.put === "function") apiRouter.put(routePath, imp.put);
    if (typeof imp?.delete === "function") apiRouter.delete(routePath, imp.delete);
    if (typeof imp?.head === "function") apiRouter.head(routePath, imp.head);
  }

  // Alias de temas sob /api/ide/:serviceId/themes e /api/ide/:serviceId/themes/search
  const themesIndex = await import("./api/ide/themes/index");
  const themesSearch = await import("./api/ide/themes/search");
  apiRouter.get("/ide/:serviceId/themes", themesIndex.get);
  apiRouter.post("/ide/:serviceId/themes", themesIndex.post);
  apiRouter.delete("/ide/:serviceId/themes", themesIndex.delete);
  apiRouter.get("/ide/:serviceId/themes/search", themesSearch.get);

  app.use("/api", apiRouter);

  // Página HTML principal da IDE
  app.get("/ide/:serviceId", (req: Request, res: Response) => {
    try {
      const serviceId = String(req.params.serviceId || "");
      const user = String((req as any).session?.user || "admin");
      const html = renderIdeHtml(serviceId, user);
      res.setHeader("Cache-Control", "no-store");
      res.type("html").send(html);
    } catch (err: any) {
      res.status(500).send(err?.message || "Erro ao renderizar Starlight IDE.");
    }
  });

  const server = http.createServer(app);

  // Middleware de autenticação para upgrades WebSocket (valida token interno do proxy do painel)
  const wsAuthMiddleware: express.RequestHandler = (req, _res, next) => {
    if (!isInternalAuthorized(req)) {
      (req as any).session = { authenticated: false };
      next();
      return;
    }
    const proxiedUser = req.headers["x-starlight-ide-user"];
    (req as any).session = {
      authenticated: true,
      user:
        typeof proxiedUser === "string" && proxiedUser.trim()
          ? proxiedUser.trim()
          : "admin",
    };
    next();
  };

  attachLspWebSocketServer(server, wsAuthMiddleware);
  attachIdeTerminalWebSocketServer(server, wsAuthMiddleware);
  attachIdeAcpWebSocketServer(server, wsAuthMiddleware);

  let shuttingDown = false;
  async function gracefulShutdown(reason: string): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[starlight-ide] Encerrando servidor IDE (${reason})...`);
    try {
      server.close();
      if (typeof server.closeIdleConnections === "function") server.closeIdleConnections();
      if (typeof server.closeAllConnections === "function") server.closeAllConnections();
    } catch {
      // ignore
    }
    await shutdownAllSubprocesses(1500).catch(() => {});
    process.exit(0);
  }

  // Auto-stop: quando a IDE fica ociosa por 5 minutos sem WebSockets ativos,
  // após parar o container shell do serviço, o próprio container starlight-ide desliga.
  setIdeIdleSelfShutdownHook(async (svcId) => {
    await gracefulShutdown(`idle timeout para serviço ${svcId}`);
  });

  process.on("SIGTERM", () => void gracefulShutdown("SIGTERM"));
  process.on("SIGINT", () => void gracefulShutdown("SIGINT"));

  server.listen(IDE_PORT, "0.0.0.0", () => {
    console.log(`[starlight-ide] Servidor IDE isolado rodando na porta ${IDE_PORT}`);
    // Arma o timer de auto-stop desde o boot caso o cliente não chegue a abrir WebSocket
    try {
      const rawSpec = process.env.IDE_SERVICE_SPEC_JSON?.trim();
      if (rawSpec) {
        const spec = JSON.parse(rawSpec) as { id?: string };
        if (spec?.id) {
          touchIdeSessionActivity(spec.id);
        }
      }
    } catch {
      // ignore
    }
  });
}

startIdeServer().catch((err) => {
  console.error("[starlight-ide] Falha fatal ao iniciar servidor IDE:", err);
  process.exit(1);
});
