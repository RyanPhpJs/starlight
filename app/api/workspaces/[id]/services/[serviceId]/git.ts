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
        "setTokenPolicy",
      ]),
      remoteUrl: z.string().max(500).optional(),
      branch: z.string().max(128).optional(),
      message: z.string().max(500).optional(),
      tokenOnlyOnPush: z.boolean().optional(),
      sendToken: z.boolean().optional(),
    },
  },
  async ({ params, body }) => {
    return await runAppServiceGitAction(params.id, params.serviceId, {
      action: body.action,
      remoteUrl: body.remoteUrl,
      branch: body.branch,
      message: body.message,
      tokenOnlyOnPush: body.tokenOnlyOnPush,
      sendToken: body.sendToken,
    });
  }
);
