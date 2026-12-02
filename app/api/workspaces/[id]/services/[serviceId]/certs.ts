import { route, z } from "@app/router";
import {
  createAppServiceCertificate,
  deleteAppServiceCertificate,
} from "../../../../../../src/sys/appServices";

export const post = route(
  {
    params: ["id", "serviceId"],
    body: {
      domain: z.string().trim().min(1).max(253),
      type: z.enum(["self-signed", "letsencrypt"]),
      days: z.number().int().min(1).max(3650).optional(),
    },
  },
  async ({ params, body, success }) => {
    const cert = await createAppServiceCertificate(params.id, params.serviceId, {
      domain: body.domain,
      type: body.type,
      days: body.days,
    });
    return success(cert, 201);
  }
);

const remove = route(
  {
    params: ["id", "serviceId"],
    body: {
      certId: z.string().trim().min(1).max(64),
    },
  },
  async ({ params, body }) => {
    return await deleteAppServiceCertificate(params.id, params.serviceId, body.certId);
  }
);

export { remove as delete };
