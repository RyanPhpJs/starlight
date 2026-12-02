import { route, z } from "@app/router";
import {
  createDatabaseType,
  deleteDatabaseType,
  editDatabaseType,
  listDatabaseTypes,
} from "../../../../../../src/sys/databaseManager";

export const get = route(
  {
    params: ["id", "engine"],
    body: {
      db: z.string().trim().min(1).max(128),
    },
  },
  async ({ params, body }) => {
    return await listDatabaseTypes(params.id, params.engine, body.db);
  }
);

export const post = route(
  {
    params: ["id", "engine"],
    body: {
      db: z.string().trim().min(1).max(128),
      name: z.string().trim().min(1).max(128),
      kind: z.enum(["enum", "domain", "composite"]).default("enum"),
      values: z.array(z.string()).optional(),
      baseType: z.string().max(256).optional(),
      checkConstraint: z.string().max(256).optional(),
      fields: z
        .array(
          z.object({
            name: z.string().trim().min(1).max(128),
            type: z.string().trim().min(1).max(256),
          })
        )
        .optional(),
    },
  },
  async ({ params, body, success }) => {
    const result = await createDatabaseType(params.id, params.engine, {
      database: body.db,
      name: body.name,
      kind: body.kind,
      values: body.values,
      baseType: body.baseType,
      checkConstraint: body.checkConstraint,
      fields: body.fields,
    });
    return success(result, 201);
  }
);

export const put = route(
  {
    params: ["id", "engine"],
    body: {
      db: z.string().trim().min(1).max(128),
      name: z.string().trim().min(1).max(128),
      newName: z.string().trim().max(128).optional(),
      addValues: z.array(z.string()).optional(),
      renameValue: z
        .object({
          from: z.string(),
          to: z.string(),
        })
        .optional(),
      table: z.string().trim().max(128).optional(),
      column: z.string().trim().max(128).optional(),
      replaceValues: z.array(z.string()).optional(),
    },
  },
  async ({ params, body }) => {
    return await editDatabaseType(params.id, params.engine, {
      database: body.db,
      name: body.name,
      newName: body.newName,
      addValues: body.addValues,
      renameValue: body.renameValue,
      table: body.table,
      column: body.column,
      replaceValues: body.replaceValues,
    });
  }
);

const remove = route(
  {
    params: ["id", "engine"],
    body: {
      db: z.string().trim().min(1).max(128),
      name: z.string().trim().min(1).max(128),
      cascade: z.boolean().optional(),
    },
  },
  async ({ params, body }) => {
    return await deleteDatabaseType(
      params.id,
      params.engine,
      body.db,
      body.name,
      Boolean(body.cascade)
    );
  }
);

export { remove as delete };
