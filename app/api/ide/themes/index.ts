import { route, z } from "@app/router";
import {
  installOpenVsxTheme,
  listInstalledIdeThemes,
  uninstallOpenVsxTheme,
} from "../../../../src/sys/ideThemes";

export const get = route(async () => {
  return {
    installed: listInstalledIdeThemes(),
  };
});

export const post = route(
  {
    body: {
      namespace: z.string().min(1).max(100),
      name: z.string().min(1).max(100),
    },
  },
  async ({ body }) => {
    return await installOpenVsxTheme(body.namespace, body.name);
  }
);

const removeTheme = route(
  {
    body: {
      extensionId: z.string().min(1).max(210),
    },
  },
  async ({ body }) => {
    return await uninstallOpenVsxTheme(body.extensionId);
  }
);

export { removeTheme as delete };
