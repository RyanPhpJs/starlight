import type { WorkspaceDatabaseEngine } from "../types";

export interface DatabaseServiceStatus {
  workspaceId: string;
  workspaceName: string;
  networkName: string;
  engine: WorkspaceDatabaseEngine;
  displayName: string;
  logo: string;
  entityLabel: string;
  exists: boolean;
  running: boolean;
  state: string;
  statusText: string;
  containerId: string | null;
  containerName: string;
  networkAlias: string;
  image: string;
  port: number;
  credentials: {
    host: string;
    port: number;
    username: string;
    password: string;
    defaultDatabase: string;
  } | null;
}

export interface TableColumnMeta {
  name: string;
  rawType: string;
  inputKind:
    | "string"
    | "text"
    | "number"
    | "boolean"
    | "enum"
    | "json"
    | "date"
    | "datetime"
    | "time"
    | "uuid"
    | "null";
  enumValues?: string[];
  enumTypeName?: string;
  nullable: boolean;
  defaultValue: string | null;
  isPrimaryKey: boolean;
  isUnique: boolean;
  isAutoIncrement: boolean;
}

export type TableFilterOperator =
  | "eq"
  | "neq"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "contains"
  | "not_contains"
  | "starts_with"
  | "ends_with"
  | "in"
  | "not_in"
  | "between"
  | "is_null"
  | "is_not_null";

export interface TableBrowseFilter {
  id: string;
  column: string;
  operator: TableFilterOperator;
  value: string;
  valueTo: string;
}

export interface PostgresExtensionInfo {
  name: string;
  defaultVersion: string;
  installedVersion: string | null;
  installed: boolean;
  comment: string;
  popular: boolean;
  requiresPreload: boolean;
  externalPackage: boolean;
}

export interface TableBrowseResult {
  database: string;
  table: string;
  columns: string[];
  allColumns?: string[];
  columnMeta?: TableColumnMeta[];
  primaryKey: string | null;
  rows: Record<string, any>[];
}

export interface TableForeignKeyMeta {
  name: string;
  column: string;
  refTable: string;
  refColumn: string;
  onDelete: string;
  onUpdate: string;
}

export interface TableUniqueKeyMeta {
  name: string;
  columns: string[];
}

export interface TableIndexMeta {
  name: string;
  columns: string[];
  unique: boolean;
  method: string;
  isPrimary: boolean;
  definition: string;
}

export interface TableSchemaDetails {
  database: string;
  table: string;
  columns: TableColumnMeta[];
  foreignKeys: TableForeignKeyMeta[];
  uniqueKeys: TableUniqueKeyMeta[];
  indexes: TableIndexMeta[];
}

export interface DatabaseCustomType {
  name: string;
  kind: "enum" | "domain" | "composite";
  values: string[];
  definition: string | null;
  table?: string;
  column?: string;
}

export interface QueryPlanNode {
  nodeType: string;
  relationName?: string;
  indexName?: string;
  startupCost?: number;
  totalCost?: number;
  planRows?: number;
  actualRows?: number;
  actualTotalTime?: number;
  actualLoops?: number;
  filter?: string;
  indexCond?: string;
  depth: number;
}

export interface QueryAnalysisResult {
  mode: "explain" | "analyze";
  engine: WorkspaceDatabaseEngine;
  planningTimeMs?: number;
  executionTimeMs?: number;
  totalCost?: number;
  estimatedRows?: number;
  actualRows?: number;
  sharedHitBlocks?: number;
  sharedReadBlocks?: number;
  nodes: QueryPlanNode[];
  warnings: string[];
  rawJson?: unknown;
}

export interface QueryExecutionResult {
  ok: boolean;
  columns: string[];
  rows: Record<string, any>[];
  output: string;
  analysis?: QueryAnalysisResult;
}

export function formatCellValue(value: unknown): string {
  if (value === null) return "NULL";
  if (value === undefined) return "";
  if (typeof value === "object") {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

export function buildConnectionUri(status: DatabaseServiceStatus): string {
  var c = status.credentials;
  if (!c) return "";
  if (status.engine === "postgres") {
    return (
      "postgresql://" +
      c.username +
      ":" +
      c.password +
      "@" +
      c.host +
      ":" +
      c.port +
      "/" +
      c.defaultDatabase
    );
  }
  if (status.engine === "mysql" || status.engine === "mariadb") {
    return (
      "mysql://" +
      c.username +
      ":" +
      c.password +
      "@" +
      c.host +
      ":" +
      c.port +
      "/" +
      c.defaultDatabase
    );
  }
  if (status.engine === "mongodb") {
    return (
      "mongodb://" +
      c.username +
      ":" +
      c.password +
      "@" +
      c.host +
      ":" +
      c.port +
      "/" +
      c.defaultDatabase +
      "?authSource=admin"
    );
  }
  return "redis://:" + c.password + "@" + c.host + ":" + c.port + "/" + c.defaultDatabase;
}

export function defaultQueryExample(
  engine: WorkspaceDatabaseEngine,
  table: string | null
): string {
  if (engine === "mongodb") {
    var col = table || "usuarios";
    return "db." + col + ".find({}).limit(20)";
  }
  if (engine === "redis") {
    return table ? "GET " + table : "KEYS *";
  }
  if (table) {
    return 'SELECT * FROM "' + table + '" LIMIT 50;'.replace(/"/g, engine === "postgres" ? '"' : "`");
  }
  if (engine === "postgres") {
    return "SELECT now(), current_database();";
  }
  return "SELECT NOW(), DATABASE();";
}

export interface SqlTypeOptionGroup {
  label: string;
  options: Array<{ value: string; label: string }>;
}

export function getSqlTypeOptionGroups(
  engine: WorkspaceDatabaseEngine,
  customTypes: DatabaseCustomType[]
): SqlTypeOptionGroup[] {
  var groups: SqlTypeOptionGroup[] = [];

  if (engine === "postgres" && customTypes.length > 0) {
    groups.push({
      label: "Tipos Personalizados / Enums",
      options: customTypes.map(function (t) {
        return {
          value: '"' + t.name + '"',
          label: t.name + " (" + t.kind.toUpperCase() + ")",
        };
      }),
    });
  }

  if (engine === "postgres") {
    groups.push(
      {
        label: "Texto",
        options: [
          { value: "VARCHAR(255)", label: "VARCHAR(255)" },
          { value: "VARCHAR(120)", label: "VARCHAR(120)" },
          { value: "TEXT", label: "TEXT" },
          { value: "UUID", label: "UUID" },
        ],
      },
      {
        label: "Números",
        options: [
          { value: "INTEGER", label: "INTEGER" },
          { value: "BIGINT", label: "BIGINT" },
          { value: "SERIAL", label: "SERIAL (auto)" },
          { value: "BIGSERIAL", label: "BIGSERIAL (auto)" },
          { value: "NUMERIC(12, 2)", label: "NUMERIC(12, 2)" },
          { value: "DOUBLE PRECISION", label: "DOUBLE PRECISION" },
        ],
      },
      {
        label: "Booleano / Data / JSON",
        options: [
          { value: "BOOLEAN", label: "BOOLEAN" },
          { value: "TIMESTAMP", label: "TIMESTAMP" },
          { value: "TIMESTAMPTZ", label: "TIMESTAMPTZ" },
          { value: "DATE", label: "DATE" },
          { value: "TIME", label: "TIME" },
          { value: "JSONB", label: "JSONB" },
          { value: "JSON", label: "JSON" },
        ],
      }
    );
  } else {
    groups.push(
      {
        label: "Texto & Enum",
        options: [
          { value: "VARCHAR(255)", label: "VARCHAR(255)" },
          { value: "VARCHAR(120)", label: "VARCHAR(120)" },
          { value: "TEXT", label: "TEXT" },
          { value: "CHAR(36)", label: "CHAR(36) (UUID)" },
          { value: "ENUM('ativo','inativo')", label: "ENUM('ativo','inativo')" },
        ],
      },
      {
        label: "Números",
        options: [
          { value: "INT", label: "INT" },
          { value: "BIGINT", label: "BIGINT" },
          { value: "DECIMAL(12, 2)", label: "DECIMAL(12, 2)" },
          { value: "DOUBLE", label: "DOUBLE" },
        ],
      },
      {
        label: "Booleano / Data / JSON",
        options: [
          { value: "TINYINT(1)", label: "BOOLEAN (TINYINT(1))" },
          { value: "DATETIME", label: "DATETIME" },
          { value: "TIMESTAMP", label: "TIMESTAMP" },
          { value: "DATE", label: "DATE" },
          { value: "TIME", label: "TIME" },
          { value: "JSON", label: "JSON" },
        ],
      }
    );
  }

  return groups;
}
