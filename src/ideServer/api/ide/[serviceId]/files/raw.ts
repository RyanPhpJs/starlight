import { RouteError } from "@app/router";
import type { Request, Response } from "express";
import { findAppServiceFastMetaByServiceId } from "../../../../../sys/appServices";
import {
  applySafeRawFileHeaders,
  openRawServiceFile,
} from "../../../../../sys/fileManager";

export const get = async (req: Request, res: Response) => {
  let openedFh: { close(): Promise<void> } | null = null;
  try {
    const meta = findAppServiceFastMetaByServiceId(String(req.params.serviceId || ""));
    const filePath = typeof req.query.path === "string" ? req.query.path : "";
    const opened = await openRawServiceFile(meta.workspaceId, meta.id, filePath);
    openedFh = opened.fh;

    applySafeRawFileHeaders(res, opened.name);
    res.setHeader("Content-Length", String(opened.stat.size));

    const stream = opened.fh.createReadStream({ autoClose: true });
    openedFh = null;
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
  } catch (err: any) {
    if (openedFh) {
      await openedFh.close().catch(() => {});
    }
    const status = err instanceof RouteError ? err.status : 500;
    res.status(status).json({
      ok: false,
      error: err?.message || "Erro ao carregar arquivo.",
    });
  }
};
