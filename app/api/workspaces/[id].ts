import { route, z } from "@app/router";
import {
  deleteWorkspace,
  getWorkspaceById,
  updateWorkspace,
} from "../../../src/sys/workspaces";

export const get = route({ params: ["id"] }, async ({ params }) => {
  return await getWorkspaceById(params.id);
});

export const put = route(
  {
    params: ["id"],
    body: {
      name: z.string().trim().min(2).max(80).optional(),
      description: z.string().trim().max(500).optional(),
    },
  },
  async ({ params, body }) => {
    return await updateWorkspace(params.id, {
      name: body.name,
      description: body.description,
    });
  }
);

const remove = route({ params: ["id"] }, async ({ params }) => {
  return await deleteWorkspace(params.id);
});

export { remove as delete };
