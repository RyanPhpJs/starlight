import { route } from "@app/router";
import { touchIdeSessionActivity } from "../../../../sys/ideTerminal";

export const post = route({ params: ["serviceId"] }, async ({ params }) => {
  return touchIdeSessionActivity(params.serviceId);
});
