import { route, z } from "@app/router";
import { decideIdeChatToolPermission } from "../../../../../src/sys/ideChat";

export const post = route(
  {
    params: ["serviceId"],
    body: {
      chatId: z.string().min(1).max(64),
      messageId: z.string().min(1).max(64),
      toolCallId: z.string().min(1).max(128),
      approved: z.boolean(),
    },
  },
  async ({ params, body }) => {
    return await decideIdeChatToolPermission(params.serviceId, {
      chatId: body.chatId,
      messageId: body.messageId,
      toolCallId: body.toolCallId,
      approved: body.approved,
    });
  }
);
