import { route, z } from "@app/router";
import {
  browseDatabaseTable,
  type TableBrowseFilter,
} from "../../../../../../src/sys/databases";

const filterItemSchema = z.object({
  column: z.string().trim().min(1).max(128),
  operator: z.enum([
    "eq",
    "neq",
    "gt",
    "gte",
    "lt",
    "lte",
    "contains",
    "not_contains",
    "starts_with",
    "ends_with",
    "in",
    "not_in",
    "between",
    "is_null",
    "is_not_null",
  ]),
  value: z.string().max(4000).optional(),
  valueTo: z.string().max(4000).optional(),
});

export const get = route(
  {
    params: ["id", "engine"],
    body: {
      db: z.string().trim().min(1).max(128),
      table: z.string().trim().min(1).max(256),
      limit: z.number().int().min(1).max(200).optional(),
    },
  },
  async ({ params, body }) => {
    return await browseDatabaseTable(params.id, params.engine, body.db, body.table, {
      limit: body.limit ?? 50,
    });
  }
);

export const post = route(
  {
    params: ["id", "engine"],
    body: {
      db: z.string().trim().min(1).max(128),
      table: z.string().trim().min(1).max(256),
      limit: z.number().int().min(1).max(200).optional(),
      columns: z.array(z.string().trim().min(1).max(128)).optional(),
      filters: z.array(filterItemSchema).optional(),
      orderBy: z.string().trim().max(128).optional(),
      orderDir: z.enum(["asc", "desc"]).optional(),
    },
  },
  async ({ params, body }) => {
    return await browseDatabaseTable(params.id, params.engine, body.db, body.table, {
      limit: body.limit ?? 50,
      columns: body.columns,
      filters: body.filters as TableBrowseFilter[] | undefined,
      orderBy: body.orderBy || undefined,
      orderDir: body.orderDir,
    });
  }
);
