import os from "os";
import express, { Router, type Request, type Response } from "express";
import { RouteError } from "@app/router";
import { isAuthenticated, requireAuthApi, requireAuthPage } from "../../src/sys/auth";
import {
  downloadBackupFile,
  importAppServiceBackupBuffer,
  importDatabaseBackupBuffer,
} from "../../src/sys/backups";
import { isPanelSetupRequired, renderBaseView } from "../../src/sys/config";

function handleBinaryRouteError(res: Response, err: unknown): void {
  if (err instanceof RouteError) {
    res.status(err.status).json({ ok: false, error: err.message });
    return;
  }
  const msg = err instanceof Error ? err.message : "Erro interno ao processar backup.";
  res.status(500).json({ ok: false, error: msg });
}

export function createPanelRouter(): Router {
  const router = Router();

  const rawBackupParser = express.raw({
    type: ["application/octet-stream", "application/gzip", "application/x-gzip", "text/plain", "*/*"],
    limit: "250mb",
  });

  router.get("/api/backups/:backupId/download", requireAuthApi, async (req: Request, res: Response) => {
    try {
      const backupId = String(req.params.backupId || "").trim();
      const { fileName, buffer } = await downloadBackupFile(backupId);
      const safeFileName = fileName.replace(/["\\\r\n]/g, "_");
      res.setHeader("Content-Type", "application/octet-stream");
      res.setHeader("Content-Disposition", `attachment; filename="${safeFileName}"`);
      res.setHeader("Content-Length", String(buffer.length));
      res.setHeader("Cache-Control", "no-store");
      res.send(buffer);
    } catch (err) {
      handleBinaryRouteError(res, err);
    }
  });

  router.post(
    "/api/workspaces/:id/services/:serviceId/backups/import",
    requireAuthApi,
    rawBackupParser,
    async (req: Request, res: Response) => {
      try {
        const workspaceId = String(req.params.id || "");
        const serviceId = String(req.params.serviceId || "");
        const rawName = String(req.headers["x-filename"] || "backup.tar.gz");
        const fileName = decodeURIComponent(rawName).slice(0, 180);
        const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        const result = await importAppServiceBackupBuffer(workspaceId, serviceId, fileName, buf);
        res.json({ ok: true, authenticated: true, data: result });
      } catch (err) {
        handleBinaryRouteError(res, err);
      }
    }
  );

  router.post(
    "/api/workspaces/:id/databases/:engine/backups/import",
    requireAuthApi,
    rawBackupParser,
    async (req: Request, res: Response) => {
      try {
        const workspaceId = String(req.params.id || "");
        const engine = String(req.params.engine || "");
        const dbName = String(req.query.db || "").trim();
        const rawName = String(req.headers["x-filename"] || "dump.sql.gz");
        const fileName = decodeURIComponent(rawName).slice(0, 180);
        const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        const result = await importDatabaseBackupBuffer(workspaceId, engine, dbName, fileName, buf);
        res.json({ ok: true, authenticated: true, data: result });
      } catch (err) {
        handleBinaryRouteError(res, err);
      }
    }
  );

  // router.get("/", requireAuthPage, (req: Request, res: Response) => {
    
  // });

  router.get("/api/panel/status", requireAuthApi, (req: Request, res: Response) => {
    res.json({
      ok: true,
      user: req.session.user || null,
      server: {
        hostname: os.hostname(),
        platform: os.platform(),
        uptimeSeconds: Math.floor(process.uptime()),
        nodeVersion: process.version,
      },
      modules: [
        {
          id: "workspaces",
          name: "Workspaces Manager",
          description:
            "Crie ambientes de trabalho isolados com comunicação interna entre serviços (ex.: Code-Server).",
          status: "Pronto",
        },
        {
          id: "images",
          name: "Images Manager",
          description:
            "Crie e gerencie imagens customizadas para rodar serviços diretamente na VPS.",
          status: "Pronto",
        },
      ],
    });
  });

  router.get("/ide/:serviceId", requireAuthPage, (req: Request, res: Response) => {
    const html = renderBaseView("Starlight IDE", {
      page: "ide",
      authenticated: true,
      user: req.session.user || null,
      serviceId: String(req.params.serviceId || ""),
    });

    res.setHeader("Cache-Control", "no-store");
    res.type("html").send(html);
  });

  router.use((req: Request, res: Response) => {
    if (req.path.startsWith("/api/")) {
      res.status(404).json({ ok: false, error: "Endpoint não encontrado." });
      return;
    }

    if (isPanelSetupRequired()) {
      res.redirect("/setup");
      return;
    }

    if (!isAuthenticated(req)) {
      res.redirect("/login");
      return;
    }

    const html = renderBaseView("VPS Panel", {
      page: "dashboard",
      authenticated: true,
      user: req.session.user || null,
    });

    res.setHeader("Cache-Control", "no-store");
    res.type("html").send(html);
  });

  return router;
}
