import { route, z } from "@app/router";
import {
  getTableSchema,
  mutateTableSchema,
  type TableSchemaAction,
} from "../../../../../../src/sys/databaseManager";

export const get = route(
  {
    params: ["id", "engine"],
    body: {
      db: z.string().trim().min(1).max(128),
      table: z.string().trim().min(1).max(256),
    },
  },
  async ({ params, body }) => {
    return await getTableSchema(params.id, params.engine, body.db, body.table);
  }
);

export const post = route(
  {
    params: ["id", "engine"],
    body: {
      db: z.string().trim().min(1).max(128),
      table: z.string().trim().min(1).max(256),
      action: z.record(z.string(), z.unknown()),
    },
  },
  async ({ params, body }) => {
    return await mutateTableSchema(
      params.id,
      params.engine,
      body.db,
      body.table,
      body.action as unknown as TableSchemaAction
    );
  }
);
