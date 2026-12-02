import { route, z } from "@app/router";
import { sendIdeAcpPrompt } from "../../../../../src/sys/ideAcp";

export const post = route(
  {
    params: ["serviceId"],
    limit: 8, // 8MB para múltiplos arquivos abertos anexados como recursos ACP
    body: {
      sessionId: z.string().max(64).optional(),
      message: z.string().min(1).max(60000),
      attachedFiles: z
        .array(
          z.object({
            relativePath: z.string().min(1).max(1000),
            name: z.string().min(1).max(255),
            content: z.string(),
          })
        )
        .max(12)
        .optional(),
    },
  },
  async ({ params, body }) => {
    return await sendIdeAcpPrompt(params.serviceId, {
      sessionId: body.sessionId,
      message: body.message,
      attachedFiles: body.attachedFiles,
    });
  }
);
