import { route, z } from "@app/router";
import { sendAppServiceStdin } from "../../../../../../src/sys/appServices";

export const post = route(
  {
    params: ["id", "serviceId"],
    body: {
      line: z.string().max(8192),
    },
  },
  async ({ params, body }) => {
    return await sendAppServiceStdin(params.id, params.serviceId, body.line);
  }
);
