import { route, z } from "@app/router";
import {
  createEngineDatabase,
  listEngineDatabases,
} from "../../../../../../src/sys/databases";
import {
  deleteEngineDatabase,
  renameEngineDatabase,
} from "../../../../../../src/sys/databaseManager";

export const get = route({ params: ["id", "engine"] }, async ({ params }) => {
  return await listEngineDatabases(params.id, params.engine);
});

export const post = route(
  {
    params: ["id", "engine"],
    body: {
      name: z.string().trim().min(1).max(128),
    },
  },
  async ({ params, body, success }) => {
    const result = await createEngineDatabase(params.id, params.engine, body.name);
    return success(result, 201);
  }
);

export const put = route(
  {
    params: ["id", "engine"],
    body: {
      oldName: z.string().trim().min(1).max(128),
      newName: z.string().trim().min(1).max(128),
    },
  },
  async ({ params, body }) => {
    return await renameEngineDatabase(
      params.id,
      params.engine,
      body.oldName,
      body.newName
    );
  }
);

const remove = route(
  {
    params: ["id", "engine"],
    body: {
      name: z.string().trim().min(1).max(128),
    },
  },
  async ({ params, body }) => {
    return await deleteEngineDatabase(params.id, params.engine, body.name);
  }
);

export { remove as delete };
