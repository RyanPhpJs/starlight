import { RouteError, route, z } from "@app/router";
import {
  createDatabaseBackup,
  deleteBackupRecord,
  listBackups,
  restoreDatabaseBackup,
} from "../../../../../../src/sys/backups";
import { assertValidEngine } from "../../../../../../src/sys/databases";
import { listBackupProviders } from "../../../../../../src/sys/globalSettings";

export const get = route(
  {
    params: ["id", "engine"],
    body: {
      db: z.string().trim().max(128).optional(),
    },
  },
  async ({ params, body }) => {
    const engine = assertValidEngine(params.engine);
    return {
      backups: listBackups({
        kind: "database",
        workspaceId: params.id,
        engine,
        database: body.db ? body.db : undefined,
      }),
      providers: listBackupProviders(),
    };
  }
);

export const post = route(
  {
    params: ["id", "engine"],
    body: {
      action: z.enum(["create", "restore"]).optional(),
      db: z.string().trim().min(1).max(128),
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
      return await restoreDatabaseBackup(params.id, params.engine, body.db, body.backupId);
    }

    const record = await createDatabaseBackup(params.id, params.engine, body.db, {
      providerId: body.providerId,
      note: body.note,
    });
    return success(record, 201);
  }
);

const remove = route(
  {
    params: ["id", "engine"],
    body: {
      backupId: z.string().trim().min(1).max(64),
    },
  },
  async ({ body }) => {
    return await deleteBackupRecord(body.backupId);
  }
);

export { remove as delete };
