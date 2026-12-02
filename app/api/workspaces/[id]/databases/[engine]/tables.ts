import { route, z } from "@app/router";
import { listDatabaseTables } from "../../../../../../src/sys/databases";
import {
  createDatabaseTable,
  deleteDatabaseTable,
  renameDatabaseTable,
} from "../../../../../../src/sys/databaseManager";

export const get = route(
  {
    params: ["id", "engine"],
    body: {
      db: z.string().trim().min(1).max(128),
    },
  },
  async ({ params, body }) => {
    return await listDatabaseTables(params.id, params.engine, body.db);
  }
);

export const post = route(
  {
    params: ["id", "engine"],
    body: {
      db: z.string().trim().min(1).max(128),
      name: z.string().trim().min(1).max(128),
      columns: z
        .array(
          z.object({
            name: z.string().trim().min(1).max(128),
            type: z.string().trim().min(1).max(256),
            nullable: z.boolean().optional(),
            defaultValue: z.string().max(256).optional(),
            primaryKey: z.boolean().optional(),
            unique: z.boolean().optional(),
            autoIncrement: z.boolean().optional(),
          })
        )
        .optional(),
    },
  },
  async ({ params, body, success }) => {
    const result = await createDatabaseTable(
      params.id,
      params.engine,
      body.db,
      body.name,
      body.columns
    );
    return success(result, 201);
  }
);

export const put = route(
  {
    params: ["id", "engine"],
    body: {
      db: z.string().trim().min(1).max(128),
      oldName: z.string().trim().min(1).max(256),
      newName: z.string().trim().min(1).max(256),
    },
  },
  async ({ params, body }) => {
    return await renameDatabaseTable(
      params.id,
      params.engine,
      body.db,
      body.oldName,
      body.newName
    );
  }
);

const remove = route(
  {
    params: ["id", "engine"],
    body: {
      db: z.string().trim().min(1).max(128),
      name: z.string().trim().min(1).max(256),
      cascade: z.boolean().optional(),
    },
  },
  async ({ params, body }) => {
    return await deleteDatabaseTable(
      params.id,
      params.engine,
      body.db,
      body.name,
      Boolean(body.cascade)
    );
  }
);

export { remove as delete };
