import { route, z } from "@app/router";
import { cancelIdeAcpTurn } from "../../../../../src/sys/ideAcp";

export const post = route(
  {
    params: ["serviceId"],
    body: {
      sessionId: z.string().max(64).optional(),
    },
  },
  async ({ params, body }) => {
    await cancelIdeAcpTurn(params.serviceId, body.sessionId);
    return { ok: true };
  }
);
