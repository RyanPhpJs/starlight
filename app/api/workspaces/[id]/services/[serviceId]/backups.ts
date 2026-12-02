import { RouteError, route, z } from "@app/router";
import {
  createAppServiceBackup,
  deleteBackupRecord,
  listBackups,
  restoreAppServiceBackup,
} from "../../../../../../src/sys/backups";
import { listBackupProviders } from "../../../../../../src/sys/globalSettings";

export const get = route({ params: ["id", "serviceId"] }, async ({ params }) => {
  return {
    backups: listBackups({
      kind: "app",
      workspaceId: params.id,
      serviceId: params.serviceId,
    }),
    providers: listBackupProviders(),
  };
});

export const post = route(
  {
    params: ["id", "serviceId"],
    body: {
      action: z.enum(["create", "restore"]).optional(),
      providerId: z.string().trim().max(64).optional(),
      note: z.string().max(200).optional(),
      backupId: z.string().trim().max(64).optional(),
    },
  },
  async ({ params, body, success }) => {
    const action = body.action || "create";

    if (action === "restore") {
      if (!body.backupId) {
        throw new RouteError(400, "Informe o backupId para restaurar.");
      }
      return await restoreAppServiceBackup(params.id, params.serviceId, body.backupId);
    }

    const record = await createAppServiceBackup(params.id, params.serviceId, {
      providerId: body.providerId,
      note: body.note,
    });
    return success(record, 201);
  }
);

const remove = route(
  {
    params: ["id", "serviceId"],
    body: {
      backupId: z.string().trim().min(1).max(64),
    },
  },
  async ({ body }) => {
    return await deleteBackupRecord(body.backupId);
  }
);

export { remove as delete };
