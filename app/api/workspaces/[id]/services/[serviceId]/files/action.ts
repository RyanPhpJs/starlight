import { route, z } from "@app/router";
import { runServiceFileAction } from "../../../../../../../src/sys/fileManager";

export const post = route(
  {
    params: ["id", "serviceId"],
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
    return await runServiceFileAction(params.id, params.serviceId, {
      action: body.action,
      path: body.path,
      paths: body.paths,
      name: body.name,
      destination: body.destination,
    });
  }
);
