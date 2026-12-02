import { route, z } from "@app/router";
import {
  deleteManagedImage,
  getImageById,
  updateManagedImage,
} from "../../../src/sys/images";

export const get = route({ params: ["id"] }, async ({ params }) => {
  return await getImageById(params.id);
});

export const put = route(
  {
    params: ["id"],
    body: {
      name: z.string().trim().min(1).max(128).optional(),
      tag: z.string().trim().max(128).optional(),
      description: z.string().trim().max(500).optional(),
      dockerfile: z.string().min(1).max(200000).optional(),
    },
  },
  async ({ params, body }) => {
    return await updateManagedImage(params.id, {
      name: body.name,
      tag: body.tag,
      description: body.description,
      dockerfile: body.dockerfile,
    });
  }
);

const remove = route({ params: ["id"] }, async ({ params }) => {
  return await deleteManagedImage(params.id);
});

export { remove as delete };
