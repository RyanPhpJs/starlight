import { RouteError } from "@app/router";
import type { Request, Response } from "express";
import { findAppServiceFastMetaByServiceId } from "../../../../../sys/appServices";
import {
  applySafeRawFileHeaders,
  prepareServiceDownload,
  SAFE_RAW_FILE_CSP,
} from "../../../../../sys/fileManager";

export const get = async (req: Request, res: Response) => {
  try {
    const meta = findAppServiceFastMetaByServiceId(String(req.params.serviceId || ""));

    let paths: string[] = [];
    if (typeof req.query.paths === "string") {
      try {
        const parsed = JSON.parse(req.query.paths);
        if (Array.isArray(parsed)) {
          paths = parsed.map((p) => String(p));
        }
      } catch {
        paths = req.query.paths.split(",").filter(Boolean);
      }
    } else if (typeof req.query.path === "string" && req.query.path) {
      paths = [req.query.path];
    }

    const prepared = await prepareServiceDownload(meta.workspaceId, meta.id, paths);

    if (prepared.mode === "file") {
      applySafeRawFileHeaders(res, prepared.filename, { forceOctetStream: true });
      res.setHeader("Content-Length", String(prepared.stat.size));
      const stream = prepared.fh.createReadStream({ autoClose: true });
      res.once("close", () => {
        if (!stream.destroyed) stream.destroy();
      });
      stream.on("error", () => {
        if (!res.headersSent) {
          res.status(500).json({ ok: false, error: "Erro ao transmitir arquivo." });
        } else {
          res.destroy();
        }
      });
      stream.pipe(res);
      return;
    }

    const safeName = prepared.filename.replace(/["\r\n]/g, "_");
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="${safeName}"`);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", SAFE_RAW_FILE_CSP);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Length", String(prepared.buffer.length));
    res.send(prepared.buffer);
  } catch (err: any) {
    const status = err instanceof RouteError ? err.status : 500;
    res.status(status).json({
      ok: false,
      error: err?.message || "Erro ao gerar download.",
    });
  }
};
