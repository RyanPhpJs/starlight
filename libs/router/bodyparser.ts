import type { Request } from "express";

const BYTES_PER_MB = 1024 * 1024;

export class BodyParserError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "BodyParserError";
    this.status = status;
  }
}

export function isJsonContentType(contentType: string | undefined): boolean {
  if (!contentType) return false;
  const mime = contentType.split(";")[0].trim().toLowerCase();
  return mime === "application/json" || mime === "text/json" || mime.endsWith("+json");
}

export async function parseJsonBody<T = Record<string, any>>(
  req: Request,
  maxMb: number = 1
): Promise<T> {
  if (!Number.isFinite(maxMb) || maxMb <= 0) {
    throw new BodyParserError(500, "O limite em MB deve ser um número maior que zero.");
  }

  const contentType = req.headers["content-type"];
  if (!isJsonContentType(contentType)) {
    return {} as T;
  }

  const maxBytes = Math.floor(maxMb * BYTES_PER_MB);

  // Caso algum middleware anterior (ex.: express.json) já tenha consumido o stream
  if (req.readableEnded) {
    if (req.body === undefined || req.body === null) {
      return {} as T;
    }

    const serializedSize = Buffer.byteLength(
      typeof req.body === "string" ? req.body : JSON.stringify(req.body),
      "utf8"
    );
    if (serializedSize > maxBytes) {
      throw new BodyParserError(413, `Corpo da requisição excede o limite de ${maxMb}MB.`);
    }

    if (typeof req.body === "string") {
      const trimmed = req.body.trim();
      if (trimmed.length === 0) return {} as T;
      try {
        const parsed = JSON.parse(trimmed);
        return (parsed ?? {}) as T;
      } catch {
        throw new BodyParserError(400, "JSON inválido no corpo da requisição.");
      }
    }

    return req.body as T;
  }

  const contentLengthHeader = req.headers["content-length"];
  if (contentLengthHeader !== undefined) {
    const declaredLength = Number(contentLengthHeader);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      req.pause();
      throw new BodyParserError(413, `Corpo da requisição excede o limite de ${maxMb}MB.`);
    }
  }

  const rawBody = await new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = () => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      req.pause();
      reject(err);
    };

    const onData = (chunk: Buffer | string) => {
      const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      totalBytes += buffer.length;

      if (totalBytes > maxBytes) {
        fail(new BodyParserError(413, `Corpo da requisição excede o limite de ${maxMb}MB.`));
        return;
      }

      chunks.push(buffer);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks, totalBytes).toString("utf8"));
    };

    const onError = (err: Error) => {
      fail(new BodyParserError(400, `Erro ao ler o corpo da requisição: ${err.message}`));
    };

    const onAborted = () => {
      fail(new BodyParserError(400, "Requisição abortada antes de concluir o envio do corpo."));
    };

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
  });

  const trimmed = rawBody.trim();
  if (trimmed.length === 0) {
    return {} as T;
  }

  try {
    const parsed = JSON.parse(trimmed);
    return (parsed ?? {}) as T;
  } catch {
    throw new BodyParserError(400, "JSON inválido no corpo da requisição.");
  }
}

export default parseJsonBody;
