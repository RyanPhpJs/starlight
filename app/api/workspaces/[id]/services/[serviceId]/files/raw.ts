import { RouteError } from "@app/router";
import type { Request, Response } from "express";
import { resolveRawServiceFile } from "../../../../../../../src/sys/fileManager";

export const get = async (req: Request, res: Response) => {
  try {
    const workspaceId = String(req.params.id || "");
    const serviceId = String(req.params.serviceId || "");
    const filePath = typeof req.query.path === "string" ? req.query.path : "";
    const resolved = await resolveRawServiceFile(workspaceId, serviceId, filePath);
    res.setHeader("Cache-Control", "no-store");
    res.sendFile(resolved.fullPath);
  } catch (err: any) {
    const status = err instanceof RouteError ? err.status : 500;
    res.status(status).json({
      ok: false,
      error: err?.message || "Erro ao carregar arquivo.",
    });
  }
};
