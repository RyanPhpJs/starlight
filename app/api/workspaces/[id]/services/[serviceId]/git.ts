import { route, z } from "@app/router";
import {
  getAppServiceGitStatus,
  runAppServiceGitAction,
} from "../../../../../../src/sys/appServices";

export const get = route({ params: ["id", "serviceId"] }, async ({ params }) => {
  return await getAppServiceGitStatus(params.id, params.serviceId);
});

export const post = route(
  {
    params: ["id", "serviceId"],
    body: {
      action: z.enum([
        "init",
        "clone",
        "fetch",
        "pull",
        "push",
        "commit",
        "checkout",
        "setRemote",
      ]),
      remoteUrl: z.string().max(500).optional(),
      branch: z.string().max(128).optional(),
      message: z.string().max(500).optional(),
    },
  },
  async ({ params, body }) => {
    return await runAppServiceGitAction(params.id, params.serviceId, {
      action: body.action,
      remoteUrl: body.remoteUrl,
      branch: body.branch,
      message: body.message,
    });
  }
);
