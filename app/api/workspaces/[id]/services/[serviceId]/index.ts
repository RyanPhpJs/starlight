import { route, z } from "@app/router";
import {
  deleteAppService,
  getAppServiceById,
  updateAppService,
} from "../../../../../../src/sys/appServices";

export const get = route({ params: ["id", "serviceId"] }, async ({ params }) => {
  return await getAppServiceById(params.id, params.serviceId);
});

export const put = route(
  {
    params: ["id", "serviceId"],
    body: {
      name: z.string().trim().min(2).max(80).optional(),
      slug: z.string().trim().min(1).max(64).optional(),
      image: z.string().trim().min(1).max(200).optional(),
      command: z.string().max(2000).optional(),
      internalPort: z.number().int().min(1).max(65535).optional(),
      containerWorkDir: z.string().trim().max(256).optional(),
      replicas: z.number().int().min(1).max(32).optional(),
      gpuAccess: z.boolean().optional(),
      ideType: z.enum(["starlight", "theia"]).optional(),
      resources: z
        .object({
          cpuLimit: z.number().min(0.05).max(256).nullable().optional(),
          cpuReservation: z.number().min(0.05).max(256).nullable().optional(),
          memoryLimitMb: z.number().int().min(16).max(1048576).nullable().optional(),
          memoryReservationMb: z.number().int().min(16).max(1048576).nullable().optional(),
          memorySwapMb: z.number().int().min(0).max(1048576).nullable().optional(),
          pidsLimit: z.number().int().min(16).max(1000000).nullable().optional(),
          shmSizeMb: z.number().int().min(16).max(65536).nullable().optional(),
        })
        .optional(),
      exportedPorts: z
        .array(
          z.object({
            id: z.string().optional(),
            containerPort: z.number().int().min(1).max(65535),
            hostPort: z.number().int().min(0).max(65535).optional(),
            hostIp: z.enum(["0.0.0.0", "127.0.0.1"]).optional(),
            protocol: z.enum(["tcp", "udp"]).optional(),
          })
        )
        .optional(),
      env: z
        .array(
          z.object({
            key: z.string(),
            value: z.string(),
          })
        )
        .optional(),
      domains: z
        .array(
          z.object({
            id: z.string().optional(),
            host: z.string(),
            pathPrefix: z.string().optional(),
            https: z.boolean().optional(),
            certResolver: z.enum(["", "letsencrypt", "custom"]).optional(),
            certificateId: z.string().optional(),
            targetPort: z.number().int().min(1).max(65535).optional(),
            targetScheme: z.enum(["http", "https"]).optional(),
          })
        )
        .optional(),
      traefikRules: z
        .array(
          z.object({
            id: z.string().optional(),
            name: z.string(),
            type: z.enum([
              "rateLimit",
              "ipAllowList",
              "headers",
              "stripPrefix",
              "redirectScheme",
              "basicAuth",
            ]),
            enabled: z.boolean().optional(),
            config: z.record(z.string(), z.unknown()).optional(),
          })
        )
        .optional(),
      git: z
        .object({
          remoteUrl: z.string().optional(),
          branch: z.string().optional(),
        })
        .optional(),
    },
  },
  async ({ params, body }) => {
    return await updateAppService(params.id, params.serviceId, body as any);
  }
);

const remove = route({ params: ["id", "serviceId"] }, async ({ params }) => {
  return await deleteAppService(params.id, params.serviceId);
});

export { remove as delete };
