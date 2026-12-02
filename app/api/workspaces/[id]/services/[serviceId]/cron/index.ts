import { route, z } from "@app/router";
import {
  createAppServiceCronJob,
  deleteAppServiceCronJob,
  listAppServiceCronJobs,
  updateAppServiceCronJob,
} from "../../../../../../../src/sys/appServices";

export const get = route({ params: ["id", "serviceId"] }, ({ params }) => {
  return listAppServiceCronJobs(params.id, params.serviceId);
});

export const post = route(
  {
    params: ["id", "serviceId"],
    body: {
      name: z.string().trim().min(1).max(80),
      schedule: z.string().trim().min(5).max(100),
      type: z.enum(["INPUT", "CMD", "URL"]),
      payload: z.string().trim().min(1).max(4000),
      httpMethod: z.enum(["GET", "POST", "PUT", "DELETE"]).optional(),
      enabled: z.boolean().optional(),
    },
  },
  async ({ params, body, success }) => {
    const job = await createAppServiceCronJob(params.id, params.serviceId, {
      name: body.name,
      schedule: body.schedule,
      type: body.type,
      payload: body.payload,
      httpMethod: body.httpMethod,
      enabled: body.enabled,
    });
    return success(job, 201);
  }
);

export const put = route(
  {
    params: ["id", "serviceId"],
    body: {
      jobId: z.string().trim().min(1).max(64),
      name: z.string().trim().min(1).max(80).optional(),
      schedule: z.string().trim().min(5).max(100).optional(),
      type: z.enum(["INPUT", "CMD", "URL"]).optional(),
      payload: z.string().trim().min(1).max(4000).optional(),
      httpMethod: z.enum(["GET", "POST", "PUT", "DELETE"]).optional(),
      enabled: z.boolean().optional(),
    },
  },
  async ({ params, body }) => {
    return await updateAppServiceCronJob(params.id, params.serviceId, {
      jobId: body.jobId,
      name: body.name,
      schedule: body.schedule,
      type: body.type,
      payload: body.payload,
      httpMethod: body.httpMethod,
      enabled: body.enabled,
    });
  }
);

const remove = route(
  {
    params: ["id", "serviceId"],
    body: {
      jobId: z.string().trim().min(1).max(64),
    },
  },
  async ({ params, body }) => {
    return await deleteAppServiceCronJob(params.id, params.serviceId, body.jobId);
  }
);

export { remove as delete };
