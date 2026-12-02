import { route, z } from "@app/router";
import { fetchDockerHubReadme } from "../../../src/sys/images";

export const get = route(
  {
    body: {
      image: z.string().trim().min(1).max(200),
    },
  },
  async ({ body }) => {
    return await fetchDockerHubReadme(body.image);
  }
);
