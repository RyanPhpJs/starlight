import { route, z } from "@app/router";
import { createWorkspace, listWorkspaces } from "../../../src/sys/workspaces";

export const get = route(() => {
  return listWorkspaces();
});

export const post = route(
  {
    body: {
      name: z.string().trim().min(2).max(80),
      description: z.string().trim().max(500).optional(),
    },
  },
  async ({ body, success }) => {
    const created = await createWorkspace({
      name: body.name,
      description: body.description,
    });
    return success(created, 201);
  }
);
