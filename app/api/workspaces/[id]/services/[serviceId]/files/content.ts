import { route, z } from "@app/router";
import {
  readServiceTextFile,
  writeServiceTextFile,
} from "../../../../../../../src/sys/fileManager";

export const get = route(
  {
    params: ["id", "serviceId"],
    body: {
      path: z.string().min(1).max(1000),
    },
  },
  async ({ params, body }) => {
    return await readServiceTextFile(params.id, params.serviceId, body.path);
  }
);

export const put = route(
  {
    params: ["id", "serviceId"],
    limit: 5,
    body: {
      path: z.string().min(1).max(1000),
      content: z.string(),
    },
  },
  async ({ params, body }) => {
    return await writeServiceTextFile(
      params.id,
      params.serviceId,
      body.path,
      body.content
    );
  }
);
