import { route, z } from "@app/router";
import {
  getPanelAccountInfo,
  updatePanelAccountCredentials,
} from "../../../src/sys/globalSettings";

export const get = route(async () => {
  return getPanelAccountInfo();
});

export const put = route(
  {
    body: {
      currentPassword: z.string().min(1).max(128),
      newUsername: z.string().max(64).optional(),
      newPassword: z.string().max(128).optional(),
    },
  },
  async ({ body, request }) => {
    const result = await updatePanelAccountCredentials({
      currentPassword: body.currentPassword,
      newUsername: body.newUsername,
      newPassword: body.newPassword,
    });

    if (request.session) {
      request.session.user = result.username;
    }

    return result;
  }
);
