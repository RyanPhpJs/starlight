import { route, z } from "@app/router";
import { findAppServiceFastMetaByServiceId } from "../../../../src/sys/appServices";
import {
  getWorkspaceFormattingConfig,
  runIdeFormattingTool,
  saveWorkspaceFormattingConfig,
} from "../../../../src/sys/ideFormatting";

export const get = route({ params: ["serviceId"] }, async ({ params }) => {
  const meta = findAppServiceFastMetaByServiceId(params.serviceId);
  return {
    config: getWorkspaceFormattingConfig(meta.workspaceId),
  };
});

export const put = route(
  {
    params: ["serviceId"],
    body: {
      config: z.any(),
    },
  },
  async ({ params, body }) => {
    const meta = findAppServiceFastMetaByServiceId(params.serviceId);
    const config = await saveWorkspaceFormattingConfig(meta.workspaceId, body.config);
    return { config };
  }
);

export const post = route(
  {
    params: ["serviceId"],
    limit: 6, // 6MB para arquivos grandes
    body: {
      action: z.enum(["format", "lint", "fix"]),
      path: z.string().min(1).max(1000),
      content: z.string(),
      config: z.any().optional(),
    },
  },
  async ({ params, body }) => {
    return await runIdeFormattingTool(
      params.serviceId,
      body.action,
      body.path,
      body.content,
      body.config
    );
  }
);
