import { route, z } from "@app/router";
import { pullDockerImage } from "../../../src/sys/images";

export const post = route(
  {
    body: {
      image: z.string().trim().min(1).max(200),
      description: z.string().trim().max(500).optional(),
    },
  },
  async ({ body, success }) => {
    const record = await pullDockerImage(body.image, body.description);
    return success(record, 201);
  }
);
