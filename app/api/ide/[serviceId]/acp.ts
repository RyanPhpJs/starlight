import { route, z } from "@app/router";
import { findAppServiceFastMetaByServiceId } from "../../../../src/sys/appServices";
import {
  IDE_ACP_AGENT_PRESETS,
  createIdeAcpSession,
  deleteIdeAcpSession,
  getIdeAcpRuntimeStatus,
  getWorkspaceAcpConfig,
  listIdeAcpSessions,
  renameIdeAcpSession,
  restartIdeAcpRuntime,
  saveWorkspaceAcpConfig,
  terminateAcpRuntimeForService,
} from "../../../../src/sys/ideAcp";

export const get = route({ params: ["serviceId"] }, async ({ params }) => {
  const meta = findAppServiceFastMetaByServiceId(params.serviceId);
  return {
    config: getWorkspaceAcpConfig(meta.workspaceId),
    presets: IDE_ACP_AGENT_PRESETS,
    sessions: listIdeAcpSessions(meta.workspaceId, meta.id),
    status: getIdeAcpRuntimeStatus(meta.id, meta.workspaceId),
  };
});

export const post = route(
  {
    params: ["serviceId"],
    body: {
      action: z.enum(["create", "restart", "stop"]).optional(),
      title: z.string().max(80).optional(),
    },
  },
  async ({ params, body }) => {
    const meta = findAppServiceFastMetaByServiceId(params.serviceId);
    if (body.action === "restart") {
      const status = await restartIdeAcpRuntime(meta.id);
      return {
        status,
        sessions: listIdeAcpSessions(meta.workspaceId, meta.id),
      };
    }
    if (body.action === "stop") {
      terminateAcpRuntimeForService(meta.id, "Parado pelo usuário");
      return {
        status: getIdeAcpRuntimeStatus(meta.id, meta.workspaceId),
        sessions: listIdeAcpSessions(meta.workspaceId, meta.id),
      };
    }
    const session = await createIdeAcpSession(meta.workspaceId, meta.id, body.title);
    return {
      session,
      sessions: listIdeAcpSessions(meta.workspaceId, meta.id),
      status: getIdeAcpRuntimeStatus(meta.id, meta.workspaceId),
    };
  }
);

export const put = route(
  {
    params: ["serviceId"],
    body: {
      config: z.any().optional(),
      sessionId: z.string().max(64).optional(),
      title: z.string().max(80).optional(),
      reconnect: z.boolean().optional(),
    },
  },
  async ({ params, body }) => {
    const meta = findAppServiceFastMetaByServiceId(params.serviceId);
    if (body.sessionId && typeof body.title === "string") {
      const session = await renameIdeAcpSession(
        meta.workspaceId,
        meta.id,
        body.sessionId,
        body.title
      );
      return {
        session,
        sessions: listIdeAcpSessions(meta.workspaceId, meta.id),
        status: getIdeAcpRuntimeStatus(meta.id, meta.workspaceId),
      };
    }

    const config = await saveWorkspaceAcpConfig(meta.workspaceId, body.config);
    let status = getIdeAcpRuntimeStatus(meta.id, meta.workspaceId);
    if (body.reconnect) {
      status = await restartIdeAcpRuntime(meta.id);
    }
    return {
      config,
      sessions: listIdeAcpSessions(meta.workspaceId, meta.id),
      status,
    };
  }
);

const removeIdeAcpSession = route(
  {
    params: ["serviceId"],
    body: {
      sessionId: z.string().min(1).max(64),
    },
  },
  async ({ params, body }) => {
    const meta = findAppServiceFastMetaByServiceId(params.serviceId);
    const sessions = await deleteIdeAcpSession(meta.workspaceId, meta.id, body.sessionId);
    return {
      sessions,
      status: getIdeAcpRuntimeStatus(meta.id, meta.workspaceId),
    };
  }
);

export { removeIdeAcpSession as delete };
