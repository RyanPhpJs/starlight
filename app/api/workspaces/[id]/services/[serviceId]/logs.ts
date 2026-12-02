import { route, z } from "@app/router";
import {
  getAppServiceLogs,
  openAppServiceLogStream,
} from "../../../../../../src/sys/appServices";

export const get = route(
  {
    params: ["id", "serviceId"],
    body: {
      stream: z.enum(["1", "0"]).default("0"),
      tail: z.number().int().min(10).max(1000).optional(),
    },
  },
  async ({ params, body, sse }) => {
    const tail = body.tail ?? 250;

    if (body.stream === "1") {
      const service = sse();
      const logStream = await openAppServiceLogStream(
        params.id,
        params.serviceId,
        tail
      );

      if (!logStream) {
        service.emit("log", JSON.stringify({ chunk: "" }));
        return;
      }

      const cleanup = () => {
        try {
          (logStream as any).destroy?.();
        } catch {
          // ignore
        }
      };

      service.onClose(cleanup);

      logStream.on("data", (chunk: Buffer | string) => {
        const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
        try {
          service.emit("log", JSON.stringify({ chunk: text }));
        } catch {
          cleanup();
        }
      });

      logStream.on("end", () => {
        try {
          service.emit("end", JSON.stringify({ ended: true }));
        } catch {
          // ignore
        }
      });

      logStream.on("error", () => {
        cleanup();
      });

      return;
    }

    const logs = await getAppServiceLogs(params.id, params.serviceId, tail);
    return { logs };
  }
);
