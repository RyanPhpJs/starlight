import { route, z } from "@app/router";
import { listServiceFiles } from "../../../../../../../src/sys/fileManager";

export const get = route(
  {
    params: ["id", "serviceId"],
    body: {
      path: z.string().max(1000).optional(),
    },
  },
  async ({ params, body }) => {
    return await listServiceFiles(params.id, params.serviceId, body.path);
  }
);
