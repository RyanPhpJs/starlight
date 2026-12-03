import { route, z } from "@app/router";
import { invalidateAllOtherPanelSessions } from "../../../src/sys/application";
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

    let revokedSessions = 0;

    if (result.passwordChanged) {
      if (request.session && typeof request.session.regenerate === "function") {
        await new Promise<void>((resolve, reject) => {
          request.session.regenerate((err) => {
            if (err) {
              reject(err);
              return;
            }
            request.session.authenticated = true;
            request.session.user = result.username;
            request.session.save((saveErr) => {
              if (saveErr) {
                reject(saveErr);
                return;
              }
              resolve();
            });
          });
        });
      }
      revokedSessions = await invalidateAllOtherPanelSessions(request.sessionID);
    } else if (request.session) {
      request.session.user = result.username;
    }

    return {
      ...result,
      revokedSessions,
    };
  }
);
