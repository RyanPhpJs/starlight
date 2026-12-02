import { route } from "@app/router";
import { getDatabaseServiceStatus } from "../../../../../../src/sys/databases";

export const get = route({ params: ["id", "engine"] }, async ({ params }) => {
  return await getDatabaseServiceStatus(params.id, params.engine);
});
