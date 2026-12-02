import { route, z } from "@app/router";
import { createCustomImage, listManagedImages } from "../../../src/sys/images";

export const get = route(async () => {
  return await listManagedImages();
});

export const post = route(
  {
    body: {
      name: z.string().trim().min(1).max(128),
      tag: z.string().trim().max(128).optional(),
      description: z.string().trim().max(500).optional(),
      dockerfile: z.string().min(1).max(200000),
      buildNow: z.boolean().optional(),
    },
  },
  async ({ body, success }) => {
    const created = await createCustomImage({
      name: body.name,
      tag: body.tag,
      description: body.description,
      dockerfile: body.dockerfile,
      buildNow: body.buildNow,
    });
    return success(created, 201);
  }
);
