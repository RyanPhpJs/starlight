import { route, z } from "@app/router";
import { toggleDatabaseService } from "../../../../../../src/sys/databases";

export const post = route(
  {
    params: ["id", "engine"],
    body: {
      enabled: z.boolean(),
    },
  },
  async ({ params, body }) => {
    return await toggleDatabaseService(params.id, params.engine, body.enabled);
  }
);
