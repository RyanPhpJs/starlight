import { route, z } from "@app/router";
import { searchOpenVsxThemes } from "../../../../src/sys/ideThemes";

export const get = route(
  {
    body: {
      q: z.string().max(120).optional(),
      size: z.string().max(4).optional(),
    },
  },
  async ({ body }) => {
    const parsedSize = body.size ? parseInt(body.size, 10) : 20;
    const items = await searchOpenVsxThemes(
      body.q,
      Number.isFinite(parsedSize) ? parsedSize : 20
    );
    return { items };
  }
);
