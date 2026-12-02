import { route } from "@app/router";
import { buildCustomImage } from "../../../../src/sys/images";

export const post = route({ params: ["id"] }, async ({ params }) => {
  return await buildCustomImage(params.id);
});
