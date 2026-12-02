import { route, z } from "@app/router";
import { findAppServiceFastMetaByServiceId } from "../../../../src/sys/appServices";
import {
  createIdeChat,
  deleteIdeChat,
  getWorkspaceLlmConfig,
  listIdeChats,
  probeIdeLlmModels,
  renameIdeChat,
  sanitizeLlmConfig,
  saveWorkspaceLlmConfig,
} from "../../../../src/sys/ideChat";

export const get = route({ params: ["serviceId"] }, async ({ params, request }) => {
  const meta = findAppServiceFastMetaByServiceId(params.serviceId);
  const config = getWorkspaceLlmConfig(meta.workspaceId);
  const chats = listIdeChats(meta.workspaceId, meta.id);
  const probeFlag = String(request.query?.probe || "").trim().toLowerCase();

  if (probeFlag === "1" || probeFlag === "true") {
    const customBaseUrl = String(request.query?.baseUrl || "").trim();
    const probeCfg = customBaseUrl
      ? sanitizeLlmConfig({ ...config, baseUrl: customBaseUrl })
      : config;
    const probe = await probeIdeLlmModels(probeCfg);
    return {
      config,
      chats,
      probe,
    };
  }

  return {
    config,
    chats,
  };
});

export const post = route(
  {
    params: ["serviceId"],
    body: {
      title: z.string().max(80).optional(),
    },
  },
  async ({ params, body }) => {
    const meta = findAppServiceFastMetaByServiceId(params.serviceId);
    const chat = await createIdeChat(meta.workspaceId, meta.id, body.title);
    return {
      chat,
      chats: listIdeChats(meta.workspaceId, meta.id),
    };
  }
);

export const put = route(
  {
    params: ["serviceId"],
    body: {
      config: z.any().optional(),
      chatId: z.string().max(64).optional(),
      title: z.string().max(80).optional(),
    },
  },
  async ({ params, body }) => {
    const meta = findAppServiceFastMetaByServiceId(params.serviceId);
    if (body.chatId && typeof body.title === "string") {
      const chat = await renameIdeChat(meta.workspaceId, meta.id, body.chatId, body.title);
      return {
        chat,
        chats: listIdeChats(meta.workspaceId, meta.id),
      };
    }
    const config = await saveWorkspaceLlmConfig(meta.workspaceId, body.config);
    return {
      config,
      chats: listIdeChats(meta.workspaceId, meta.id),
    };
  }
);

const removeIdeChat = route(
  {
    params: ["serviceId"],
    body: {
      chatId: z.string().min(1).max(64),
    },
  },
  async ({ params, body }) => {
    const meta = findAppServiceFastMetaByServiceId(params.serviceId);
    const chats = await deleteIdeChat(meta.workspaceId, meta.id, body.chatId);
    return { chats };
  }
);

export { removeIdeChat as delete };
