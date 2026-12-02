import { route, z } from "@app/router";
import { createAppService, listAppServices } from "../../../../../src/sys/appServices";

export const get = route({ params: ["id"] }, async ({ params }) => {
  return await listAppServices(params.id);
});

export const post = route(
  {
    params: ["id"],
    body: {
      name: z.string().trim().min(2).max(80),
      image: z.string().trim().min(1).max(200),
      command: z.string().max(2000).optional(),
      internalPort: z.number().int().min(1).max(65535).optional(),
      containerWorkDir: z.string().trim().max(256).optional(),
    },
  },
  async ({ params, body, success }) => {
    const created = await createAppService(params.id, {
      name: body.name,
      image: body.image,
      command: body.command,
      internalPort: body.internalPort,
      containerWorkDir: body.containerWorkDir,
    });
    return success(created, 201);
  }
);
