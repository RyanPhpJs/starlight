import { route, z } from "@app/router";
import { findAppServiceFastMetaByServiceId } from "../../../../../sys/appServices";
import { runServiceFileAction } from "../../../../../sys/fileManager";

export const post = route(
  {
    params: ["serviceId"],
    body: {
      action: z.enum([
        "mkdir",
        "touch",
        "rename",
        "delete",
        "copy",
        "move",
        "compress",
      ]),
      path: z.string().max(1000).optional(),
      paths: z.array(z.string().max(1000)).optional(),
      name: z.string().max(255).optional(),
      destination: z.string().max(1000).optional(),
    },
  },
  async ({ params, body }) => {
    const meta = findAppServiceFastMetaByServiceId(params.serviceId);
    return await runServiceFileAction(meta.workspaceId, meta.id, {
      action: body.action,
      path: body.path,
      paths: body.paths,
      name: body.name,
      destination: body.destination,
    });
  }
);
