import { RouteError } from "@app/router";
import type { Request, Response } from "express";
import type fsp from "node:fs/promises";
import { openUploadDestinationHandle } from "../../../../../../../src/sys/fileManager";

const MAX_UPLOAD_BYTES = 100 * 1024 * 1024; // 100MB por arquivo

export const post = async (req: Request, res: Response) => {
  let fh: fsp.FileHandle | null = null;

  try {
    const workspaceId = String(req.params.id || "");
    const serviceId = String(req.params.serviceId || "");
    const dirPath = typeof req.query.path === "string" ? req.query.path : "";
    const fileName =
      typeof req.query.filename === "string" ? req.query.filename : "";

    if (!fileName) {
      res.status(400).json({ ok: false, error: "Informe o nome do arquivo (filename)." });
      return;
    }

    const contentLength = Number(req.headers["content-length"]);
    if (Number.isFinite(contentLength) && contentLength > MAX_UPLOAD_BYTES) {
      res.status(413).json({ ok: false, error: "Arquivo excede o limite de 100MB." });
      return;
    }

    const dest = await openUploadDestinationHandle(
      workspaceId,
      serviceId,
      dirPath,
      fileName
    );
    fh = dest.fh;

    // Caso o middleware express.json já tenha consumido o corpo (ex.: upload de arquivo .json)
    if (req.readableEnded) {
      const content =
        typeof req.body === "string"
          ? req.body
          : req.body !== undefined
            ? JSON.stringify(req.body, null, 2)
            : "";
      await fh.writeFile(content, "utf8");
      const stat = await fh.stat();
      await fh.close();
      fh = null;
      res.status(201).json({
        ok: true,
        data: {
          relativePath: dest.relativePath,
          displayPath: dest.displayPath,
          size: stat.size,
        },
      });
      return;
    }

    const activeFh = fh;
    fh = null;
    const totalWritten = await new Promise<number>((resolve, reject) => {
      const writeStream = activeFh.createWriteStream({ autoClose: true });
      let bytes = 0;
      let aborted = false;

      const fail = (err: Error) => {
        if (aborted) return;
        aborted = true;
        req.pause();
        writeStream.destroy();
        reject(err);
      };

      req.on("data", (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        bytes += buf.length;
        if (bytes > MAX_UPLOAD_BYTES) {
          fail(new RouteError(413, "Arquivo excede o limite de 100MB."));
          return;
        }
        if (!writeStream.write(buf)) {
          req.pause();
          writeStream.once("drain", () => {
            if (!aborted) req.resume();
          });
        }
      });

      req.on("end", () => {
        if (!aborted) writeStream.end();
      });

      req.on("error", (err) => fail(err));
      req.on("aborted", () =>
        fail(new RouteError(400, "Upload abortado pelo cliente."))
      );

      writeStream.on("finish", () => {
        if (!aborted) resolve(bytes);
      });
      writeStream.on("error", (err) => fail(err));
    });

    res.status(201).json({
      ok: true,
      data: {
        relativePath: dest.relativePath,
        displayPath: dest.displayPath,
        size: totalWritten,
      },
    });
  } catch (err: any) {
    if (fh) {
      await fh.close().catch(() => {});
    }
    const status = err instanceof RouteError ? err.status : 500;
    res.status(status).json({
      ok: false,
      error: err?.message || "Erro ao fazer upload do arquivo.",
    });
  }
};
