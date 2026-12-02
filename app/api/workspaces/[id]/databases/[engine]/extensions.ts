import { route, z } from "@app/router";
import {
  installPostgresExtension,
  listPostgresExtensions,
  uninstallPostgresExtension,
} from "../../../../../../src/sys/databaseManager";

export const get = route(
  {
    params: ["id", "engine"],
    body: {
      db: z.string().trim().min(1).max(128),
    },
  },
  async ({ params, body }) => {
    return await listPostgresExtensions(params.id, params.engine, body.db);
  }
);

export const post = route(
  {
    params: ["id", "engine"],
    body: {
      db: z.string().trim().min(1).max(128),
      name: z.string().trim().min(1).max(128),
      cascade: z.boolean().optional(),
    },
  },
  async ({ params, body, success }) => {
    const result = await installPostgresExtension(
      params.id,
      params.engine,
      body.db,
      body.name,
      body.cascade !== false
    );
    return success(result, 200);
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
    return await uninstallPostgresExtension(
      params.id,
      params.engine,
      body.db,
      body.name,
      Boolean(body.cascade)
    );
  }
);

export { remove as delete };
