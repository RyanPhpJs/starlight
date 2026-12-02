import { route, z } from "@app/router";
import { resolveIdeAcpPermission } from "../../../../../src/sys/ideAcp";

export const post = route(
  {
    params: ["serviceId"],
    body: {
      requestId: z.string().min(1).max(64),
      optionId: z.string().max(128).optional(),
      cancelled: z.boolean().optional(),
    },
  },
  async ({ params, body }) => {
    return resolveIdeAcpPermission(params.serviceId, {
      requestId: body.requestId,
      optionId: body.optionId,
      cancelled: body.cancelled,
    });
  }
);
