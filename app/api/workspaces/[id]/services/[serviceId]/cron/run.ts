import { route, z } from "@app/router";
import { runAppServiceCronJob } from "../../../../../../../src/sys/appServices";

export const post = route(
  {
    params: ["id", "serviceId"],
    body: {
      jobId: z.string().trim().min(1).max(64),
    },
  },
  async ({ params, body }) => {
    return await runAppServiceCronJob(params.id, params.serviceId, body.jobId);
  }
);
