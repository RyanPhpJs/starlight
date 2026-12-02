import { route, z } from "@app/router";
import { executeDatabaseOperation } from "../../../../../../src/sys/databases";

export const post = route(
  {
    params: ["id", "engine"],
    body: {
      action: z
        .enum(["query", "explain_query", "analyze_query", "insert", "update", "delete"])
        .default("query"),
      database: z.string().trim().min(1).max(128),
      table: z.string().trim().max(256).optional(),
      query: z.string().max(100000).optional(),
      values: z.record(z.string(), z.unknown()).optional(),
      where: z.record(z.string(), z.unknown()).optional(),
    },
  },
  async ({ params, body }) => {
    return await executeDatabaseOperation(params.id, params.engine, {
      action: body.action,
      database: body.database,
      table: body.table,
      query: body.query,
      values: body.values,
      where: body.where,
    });
  }
);
