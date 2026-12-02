import { route, z } from "@app/router";
import { importDockerImage, listImportableDockerImages } from "../../../src/sys/images";

export const get = route(async () => {
  return await listImportableDockerImages();
});

export const post = route(
  {
    body: {
      imageRef: z.string().trim().min(1).max(200),
      description: z.string().trim().max(500).optional(),
    },
  },
  async ({ body, success }) => {
    const record = await importDockerImage(body.imageRef, body.description);
    return success(record, 201);
  }
);
