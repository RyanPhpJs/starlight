import { route, z } from "@app/router";
import { sendIdeChatMessage } from "../../../../../src/sys/ideChat";

export const post = route(
  {
    params: ["serviceId"],
    limit: 8, // 8MB para múltiplos arquivos abertos anexados
    body: {
      chatId: z.string().max(64).optional(),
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
      config: z.any().optional(),
    },
  },
  async ({ params, body }) => {
    return await sendIdeChatMessage(params.serviceId, {
      chatId: body.chatId,
      message: body.message,
      attachedFiles: body.attachedFiles,
      configOverride: body.config,
    });
  }
);
