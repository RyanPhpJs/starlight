import { route, z } from "@app/router";
import { testAppServiceWebhook } from "../../../../../../../src/sys/appServices";

export const post = route(
  {
    params: ["id", "serviceId"],
    body: {
      webhookId: z.string().trim().min(1).max(64),
      details: z.string().max(1000).optional(),
    },
  },
  async ({ params, body }) => {
    return await testAppServiceWebhook(
      params.id,
      params.serviceId,
      body.webhookId,
      body.details
    );
  }
);
