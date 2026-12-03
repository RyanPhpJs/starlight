import { RouteError } from "@app/router";
import type { Request, Response } from "express";
import { findAppServiceFastMetaByServiceId } from "../../../../../sys/appServices";
import {
  applySafeRawFileHeaders,
  resolveRawServiceFile,
} from "../../../../../sys/fileManager";

export const get = async (req: Request, res: Response) => {
  try {
    const meta = findAppServiceFastMetaByServiceId(String(req.params.serviceId || ""));
    const filePath = typeof req.query.path === "string" ? req.query.path : "";
    const resolved = await resolveRawServiceFile(meta.workspaceId, meta.id, filePath);
    applySafeRawFileHeaders(res, resolved.name);
    res.sendFile(resolved.fullPath, { dotfiles: "allow" });
  } catch (err: any) {
    const status = err instanceof RouteError ? err.status : 500;
    res.status(status).json({
      ok: false,
      error: err?.message || "Erro ao carregar arquivo.",
    });
  }
};
