import { route, z } from "@app/router";
import { findAppServiceFastMetaByServiceId } from "../../../../../sys/appServices";
import {
  readServiceTextFile,
  writeServiceTextFile,
} from "../../../../../sys/fileManager";

export const get = route(
  {
    params: ["serviceId"],
    body: {
      path: z.string().min(1).max(1000),
    },
  },
  async ({ params, body }) => {
    const meta = findAppServiceFastMetaByServiceId(params.serviceId);
    return await readServiceTextFile(meta.workspaceId, meta.id, body.path);
  }
);

export const put = route(
  {
    params: ["serviceId"],
    limit: 5,
    body: {
      path: z.string().min(1).max(1000),
      content: z.string(),
    },
  },
  async ({ params, body }) => {
    const meta = findAppServiceFastMetaByServiceId(params.serviceId);
    return await writeServiceTextFile(meta.workspaceId, meta.id, body.path, body.content);
  }
);
