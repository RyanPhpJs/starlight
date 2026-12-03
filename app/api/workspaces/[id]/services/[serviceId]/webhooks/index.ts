import { route, z } from "@app/router";
import {
  createAppServiceWebhook,
  deleteAppServiceWebhook,
  listAppServiceWebhooks,
  updateAppServiceWebhook,
} from "../../../../../../../src/sys/appServices";

const discordSchema = z
  .object({
    title: z.string().max(256).optional(),
    description: z.string().max(4000).optional(),
    imageUrl: z.string().max(2000).optional(),
    color: z.string().max(16).optional(),
  })
  .optional();

export const get = route({ params: ["id", "serviceId"] }, ({ params }) => {
  return listAppServiceWebhooks(params.id, params.serviceId);
});

export const post = route(
  {
    params: ["id", "serviceId"],
    body: {
      name: z.string().trim().min(1).max(80),
      urls: z.array(z.string().max(2000)).min(1).max(25),
      enabled: z.boolean().optional(),
      events: z.array(z.string().max(40)).optional(),
      discordMode: z.boolean().optional(),
      discord: discordSchema,
    },
  },
  async ({ params, body, success }) => {
    const webhook = await createAppServiceWebhook(params.id, params.serviceId, {
      name: body.name,
      urls: body.urls,
      enabled: body.enabled,
      events: body.events,
      discordMode: body.discordMode,
      discord: body.discord,
    });
    return success(webhook, 201);
  }
);

export const put = route(
  {
    params: ["id", "serviceId"],
    body: {
      webhookId: z.string().trim().min(1).max(64),
      name: z.string().trim().min(1).max(80).optional(),
      urls: z.array(z.string().max(2000)).min(1).max(25).optional(),
      enabled: z.boolean().optional(),
      events: z.array(z.string().max(40)).optional(),
      discordMode: z.boolean().optional(),
      discord: discordSchema,
    },
  },
  async ({ params, body }) => {
    return await updateAppServiceWebhook(params.id, params.serviceId, {
      webhookId: body.webhookId,
      name: body.name,
      urls: body.urls,
      enabled: body.enabled,
      events: body.events,
      discordMode: body.discordMode,
      discord: body.discord,
    });
  }
);

const remove = route(
  {
    params: ["id", "serviceId"],
    body: {
      webhookId: z.string().trim().min(1).max(64),
    },
  },
  async ({ params, body }) => {
    return await deleteAppServiceWebhook(params.id, params.serviceId, body.webhookId);
  }
);

export { remove as delete };
