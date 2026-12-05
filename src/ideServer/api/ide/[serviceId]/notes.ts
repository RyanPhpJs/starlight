import { route, z } from "@app/router";
import { findAppServiceFastMetaByServiceId } from "../../../../sys/appServices";
import {
  createIdeNote,
  deleteIdeNote,
  listIdeNotes,
  updateIdeNote,
} from "../../../../sys/ideNotes";

export const get = route({ params: ["serviceId"] }, async ({ params }) => {
  const meta = findAppServiceFastMetaByServiceId(params.serviceId);
  const notes = listIdeNotes(meta.workspaceId, meta.id);
  return { notes };
});

export const post = route(
  {
    params: ["serviceId"],
    body: {
      kind: z.enum(["block", "text"]).default("block"),
      title: z.string().max(120).optional(),
      content: z.string().max(524288).optional(),
      color: z.enum(["default", "blue", "green", "amber", "purple", "red"]).optional(),
      pinned: z.boolean().optional(),
    },
  },
  async ({ params, body }) => {
    const meta = findAppServiceFastMetaByServiceId(params.serviceId);
    return await createIdeNote(meta.workspaceId, meta.id, {
      kind: body.kind,
      title: body.title,
      content: body.content,
      color: body.color,
      pinned: body.pinned,
    });
  }
);

export const put = route(
  {
    params: ["serviceId"],
    body: {
      noteId: z.string().min(1).max(64),
      title: z.string().max(120).optional(),
      content: z.string().max(524288).optional(),
      pinned: z.boolean().optional(),
      color: z.enum(["default", "blue", "green", "amber", "purple", "red"]).optional(),
      taskAction: z.enum(["add", "update", "delete", "clear_done"]).optional(),
      task: z
        .object({
          id: z.string().max(64).optional(),
          title: z.string().max(240).optional(),
          details: z.string().max(4000).optional(),
          status: z.enum(["pending", "in_progress", "done"]).optional(),
          priority: z.enum(["low", "medium", "high"]).optional(),
        })
        .optional(),
    },
  },
  async ({ params, body }) => {
    const meta = findAppServiceFastMetaByServiceId(params.serviceId);
    return await updateIdeNote(meta.workspaceId, meta.id, body);
  }
);

const removeIdeNote = route(
  {
    params: ["serviceId"],
    body: {
      noteId: z.string().min(1).max(64),
    },
  },
  async ({ params, body }) => {
    const meta = findAppServiceFastMetaByServiceId(params.serviceId);
    const notes = await deleteIdeNote(meta.workspaceId, meta.id, body.noteId);
    return { notes };
  }
);

export { removeIdeNote as delete };
