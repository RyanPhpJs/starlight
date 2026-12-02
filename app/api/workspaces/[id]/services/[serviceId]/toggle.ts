import { route, z } from "@app/router";
import { toggleAppService } from "../../../../../../src/sys/appServices";

export const post = route(
  {
    params: ["id", "serviceId"],
    body: {
      enabled: z.boolean(),
      recreate: z.boolean().optional(),
    },
  },
  async ({ params, body }) => {
    return await toggleAppService(
      params.id,
      params.serviceId,
      body.enabled,
      Boolean(body.recreate)
    );
  }
);
