import { route, z } from "@app/router";
import { findAppServiceFastMetaByServiceId } from "../../../../../sys/appServices";
import { listServiceFiles } from "../../../../../sys/fileManager";

export const get = route(
  {
    params: ["serviceId"],
    body: {
      path: z.string().max(1000).optional(),
    },
  },
  async ({ params, body }) => {
    const meta = findAppServiceFastMetaByServiceId(params.serviceId);
    return await listServiceFiles(meta.workspaceId, meta.id, body.path);
  }
);
