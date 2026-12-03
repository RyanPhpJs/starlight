import { route, z } from "@app/router";
import { getGlobalGitSettings, updateGlobalGitSettings } from "../../../src/sys/globalSettings";

export const get = route(async () => {
  return getGlobalGitSettings();
});

export const put = route(
  {
    body: {
      userName: z.string().max(120).optional(),
      userEmail: z.string().max(160).optional(),
      accessToken: z.string().max(512).optional(),
      allowedHost: z.string().max(255).optional(),
      clearAccessToken: z.boolean().optional(),
    },
  },
  async ({ body }) => {
    return await updateGlobalGitSettings({
      userName: body.userName,
      userEmail: body.userEmail,
      accessToken: body.accessToken,
      allowedHost: body.allowedHost,
      clearAccessToken: body.clearAccessToken,
    });
  }
);
