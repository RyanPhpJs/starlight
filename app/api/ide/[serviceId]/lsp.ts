import { route, z } from "@app/router";
import { findAppServiceFastMetaByServiceId } from "../../../../src/sys/appServices";
import {
  getFullWorkspaceLspCatalog,
  getLspCapabilitiesSummary,
  getWorkspaceLspCatalog,
  installWorkspaceLsp,
  uninstallWorkspaceLsp,
} from "../../../../src/sys/lspManager";

export const get = route(
  {
    params: ["serviceId"],
  },
  async ({ params, request }) => {
    const meta = findAppServiceFastMetaByServiceId(params.serviceId);
    const fullParam = String(request.query?.full || "").trim().toLowerCase();
    if (fullParam === "1" || fullParam === "true") {
      const fullResult = await getFullWorkspaceLspCatalog(meta.workspaceId);
      return {
        servers: getLspCapabilitiesSummary(meta.workspaceId),
        catalog: fullResult.items,
        officialCount: fullResult.officialCount,
        officialError: fullResult.officialError,
      };
    }
    return {
      servers: getLspCapabilitiesSummary(meta.workspaceId),
      catalog: getWorkspaceLspCatalog(meta.workspaceId),
    };
  }
);

export const post = route(
  {
    params: ["serviceId"],
    body: {
      lspId: z.string().min(1).max(60),
    },
  },
  async ({ params, body }) => {
    const meta = findAppServiceFastMetaByServiceId(params.serviceId);
    return await installWorkspaceLsp(meta.workspaceId, body.lspId);
  }
);

const removeWorkspaceLsp = route(
  {
    params: ["serviceId"],
    body: {
      lspId: z.string().min(1).max(60),
    },
  },
  async ({ params, body }) => {
    const meta = findAppServiceFastMetaByServiceId(params.serviceId);
    return await uninstallWorkspaceLsp(meta.workspaceId, meta.id, body.lspId);
  }
);

export { removeWorkspaceLsp as delete };
