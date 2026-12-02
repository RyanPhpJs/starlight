import { RouteError } from "@app/router";
import { docker } from "./workspaces";
import {
  assertSafeIdentifier,
  execInContainer,
  getDatabaseConfigStore,
  getRunningServiceConfig,
  mysqlLiteral,
  parseRedisDbIndex,
  serviceKey,
  sqlLiteral,
  waitForDatabaseReady,
  type DatabaseServiceConfig,
  type QueryAnalysisResult,
  type QueryExecutionResult,
  type QueryPlanNode,
  type TableColumnMeta,
} from "./databases";

// =============================
// INTERFACES DE SCHEMA E TIPOS
// =============================

export interface TableColumnCreateInput {
  name: string;
  type: string;
  nullable?: boolean;
  defaultValue?: string;
  primaryKey?: boolean;
  unique?: boolean;
  autoIncrement?: boolean;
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

export type TableSchemaAction =
  | {
      op: "add_column";
      name: string;
      type: string;
      nullable?: boolean;
      defaultValue?: string;
      unique?: boolean;
    }
  | {
      op: "edit_column";
      oldName: string;
      newName?: string;
      type?: string;
      nullable?: boolean;
      defaultValue?: string;
      dropDefault?: boolean;
    }
  | {
      op: "drop_column";
      name: string;
      cascade?: boolean;
    }
  | {
      op: "add_fk";
      name?: string;
      column: string;
      refTable: string;
      refColumn: string;
      onDelete?: string;
      onUpdate?: string;
    }
  | {
      op: "edit_fk";
      oldName: string;
      name?: string;
      column: string;
      refTable: string;
      refColumn: string;
      onDelete?: string;
      onUpdate?: string;
    }
  | {
      op: "drop_fk";
      name: string;
    }
  | {
      op: "add_unique";
      name?: string;
      columns: string[];
    }
  | {
      op: "edit_unique";
      oldName: string;
      name?: string;
      columns: string[];
    }
  | {
      op: "drop_unique";
      name: string;
    }
  | {
      op: "add_index";
      name?: string;
      columns: string[];
      unique?: boolean;
      method?: string;
    }
  | {
      op: "edit_index";
      oldName: string;
      name?: string;
      columns: string[];
      unique?: boolean;
      method?: string;
    }
  | {
      op: "drop_index";
      name: string;
    };

export interface CreateDatabaseTypeInput {
  database: string;
  name: string;
  kind: "enum" | "domain" | "composite";
  values?: string[];
  baseType?: string;
  checkConstraint?: string;
  fields?: Array<{ name: string; type: string }>;
}

export interface EditDatabaseTypeInput {
  database: string;
  name: string;
  newName?: string;
  addValues?: string[];
  renameValue?: { from: string; to: string };
  // Para MySQL/MariaDB onde ENUM vive na coluna
  table?: string;
  column?: string;
  replaceValues?: string[];
}

const PROTECTED_DATABASES = new Set([
  "postgres",
  "template0",
  "template1",
  "mysql",
  "information_schema",
  "performance_schema",
  "sys",
  "admin",
  "local",
  "config",
]);

const FK_ACTIONS = new Set([
  "NO ACTION",
  "RESTRICT",
  "CASCADE",
  "SET NULL",
  "SET DEFAULT",
]);

const PG_INDEX_METHODS = new Set(["btree", "hash", "gin", "gist", "brin", "spgist"]);
const MYSQL_INDEX_METHODS = new Set(["BTREE", "HASH"]);

// =============================
// VALIDAÇÕES AUXILIARES
// =============================

function assertSafeSqlType(rawType: string): string {
  const trimmed = (rawType || "").trim();
  if (!trimmed || trimmed.length > 256) {
    throw new RouteError(400, "Tipo de coluna inválido ou muito longo.");
  }
  if (/[;`\r\n\0]/.test(trimmed) || trimmed.includes("--") || trimmed.includes("/*")) {
    throw new RouteError(400, `Tipo SQL inválido: "${trimmed}".`);
  }
  if (!/^[a-zA-Z0-9_\s(),.'"[\]-]+$/.test(trimmed)) {
    throw new RouteError(400, `Caracteres não permitidos no tipo SQL: "${trimmed}".`);
  }
  return trimmed;
}

function assertSafeDefaultExpr(rawDefault: string): string {
  const trimmed = (rawDefault || "").trim();
  if (trimmed.length > 256) {
    throw new RouteError(400, "Expressão DEFAULT muito longa.");
  }
  if (/[;\r\n\0]/.test(trimmed) || trimmed.includes("--") || trimmed.includes("/*")) {
    throw new RouteError(400, `Valor padrão (DEFAULT) inválido: "${trimmed}".`);
  }
  return trimmed;
}

function normalizeFkAction(raw?: string): string {
  const upper = (raw || "NO ACTION").trim().toUpperCase();
  if (!FK_ACTIONS.has(upper)) {
    throw new RouteError(
      400,
      `Ação referencial inválida "${raw}". Use: NO ACTION, RESTRICT, CASCADE, SET NULL ou SET DEFAULT.`
    );
  }
  return upper;
}

async function runPsql(
  config: DatabaseServiceConfig,
  database: string,
  sql: string,
  tupleOnly: boolean = true
): Promise<string> {
  const args = ["psql", "-U", config.username, "-d", database, "-v", "ON_ERROR_STOP=1"];
  if (tupleOnly) {
    args.push("-q", "-t", "-A");
  }
  args.push("-c", sql);

  const res = await execInContainer(config.containerName, args, [
    `PGPASSWORD=${config.password}`,
  ]);
  if (res.exitCode !== 0) {
    throw new RouteError(
      400,
      res.stderr.trim() || res.stdout.trim() || "Erro ao executar comando PostgreSQL."
    );
  }
  return res.stdout;
}

async function runMysql(
  config: DatabaseServiceConfig,
  database: string | null,
  sql: string,
  tabular: boolean = false
): Promise<string> {
  const cli = config.engine === "mariadb" ? "mariadb" : "mysql";
  const args = [cli, "-u", "root", `-p${config.password}`];
  if (database) {
    args.push("-D", database);
  }
  if (tabular) {
    args.push("-t");
  } else {
    args.push("-N", "-B");
  }
  args.push("-e", sql);

  const res = await execInContainer(config.containerName, args);
  if (res.exitCode !== 0) {
    throw new RouteError(
      400,
      res.stderr.trim() || res.stdout.trim() || "Erro ao executar comando MySQL/MariaDB."
    );
  }
  return res.stdout;
}

async function runMongosh(
  config: DatabaseServiceConfig,
  database: string,
  script: string
): Promise<string> {
  const res = await execInContainer(config.containerName, [
    "mongosh",
    "--quiet",
    "-u",
    config.username,
    "-p",
    config.password,
    "--authenticationDatabase",
    "admin",
    database,
    "--eval",
    script,
  ]);
  if (res.exitCode !== 0) {
    throw new RouteError(
      400,
      res.stderr.trim() || res.stdout.trim() || "Erro ao executar comando MongoDB."
    );
  }
  return res.stdout;
}

// =============================
// DETECÇÃO DE TIPOS DE COLUNAS
// =============================

export function classifySqlInputKind(
  rawType: string,
  isEnum: boolean = false
): TableColumnMeta["inputKind"] {
  if (isEnum) return "enum";
  const t = (rawType || "").toLowerCase().trim();

  if (t.startsWith("enum(") || t.startsWith("set(")) return "enum";
  if (t === "boolean" || t === "bool" || t === "tinyint(1)" || t === "bit(1)") {
    return "boolean";
  }
  if (t === "json" || t === "jsonb") return "json";
  if (t === "uuid") return "uuid";
  if (t === "date") return "date";
  if (t.startsWith("timestamp") || t.startsWith("datetime")) return "datetime";
  if (t.startsWith("time")) return "time";
  if (
    t === "integer" ||
    t === "int" ||
    t === "bigint" ||
    t === "smallint" ||
    t === "tinyint" ||
    t === "mediumint" ||
    t === "int2" ||
    t === "int4" ||
    t === "int8" ||
    t === "serial" ||
    t === "bigserial" ||
    t === "smallserial" ||
    t === "real" ||
    t === "double precision" ||
    t === "float4" ||
    t === "float8" ||
    t === "money" ||
    t.startsWith("int(") ||
    t.startsWith("bigint(") ||
    t.startsWith("smallint(") ||
    t.startsWith("mediumint(") ||
    t.startsWith("tinyint(") ||
    t.startsWith("numeric") ||
    t.startsWith("decimal") ||
    t.startsWith("float") ||
    t.startsWith("double")
  ) {
    return "number";
  }
  if (t === "text" || t === "mediumtext" || t === "longtext" || t === "tinytext") {
    return "text";
  }
  return "string";
}

export function parseMysqlEnumValues(columnType: string): string[] | undefined {
  const match = /^(?:enum|set)\((.*)\)$/i.exec((columnType || "").trim());
  if (!match) return undefined;
  const inner = match[1];
  const values: string[] = [];
  let i = 0;
  while (i < inner.length) {
    while (i < inner.length && (inner[i] === "," || inner[i] === " ")) i++;
    if (i >= inner.length) break;
    if (inner[i] === "'") {
      i++;
      let val = "";
      while (i < inner.length) {
        if (inner[i] === "'" && inner[i + 1] === "'") {
          val += "'";
          i += 2;
        } else if (inner[i] === "\\" && i + 1 < inner.length) {
          val += inner[i + 1];
          i += 2;
        } else if (inner[i] === "'") {
          i++;
          break;
        } else {
          val += inner[i];
          i++;
        }
      }
      values.push(val);
    } else {
      let val = "";
      while (i < inner.length && inner[i] !== ",") {
        val += inner[i];
        i++;
      }
      if (val.trim()) values.push(val.trim());
    }
  }
  return values;
}

export async function inspectTableColumnsForConfig(
  config: DatabaseServiceConfig,
  database: string,
  table: string,
  sampledRows?: Record<string, any>[]
): Promise<TableColumnMeta[]> {
  if (config.engine === "postgres") {
    const sql = `
SELECT COALESCE(json_agg(col ORDER BY col.attnum), '[]'::json)
FROM (
  SELECT
    a.attnum,
    a.attname AS name,
    pg_catalog.format_type(a.atttypid, a.atttypmod) AS raw_type,
    t.typname AS udt_name,
    t.typtype AS typ_type,
    NOT a.attnotnull AS nullable,
    pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS default_value,
    a.attidentity AS identity,
    EXISTS (
      SELECT 1 FROM pg_index i
      WHERE i.indrelid = a.attrelid AND i.indisprimary AND a.attnum = ANY(i.indkey)
    ) AS is_pk,
    EXISTS (
      SELECT 1 FROM pg_index i
      WHERE i.indrelid = a.attrelid AND i.indisunique AND NOT i.indisprimary
        AND array_length(i.indkey, 1) = 1 AND a.attnum = ANY(i.indkey)
    ) AS is_unique,
    CASE
      WHEN t.typtype = 'e' THEN (
        SELECT COALESCE(json_agg(e.enumlabel ORDER BY e.enumsortorder), '[]'::json)
        FROM pg_enum e WHERE e.enumtypid = t.oid
      )
      WHEN t.typtype = 'd' THEN (
        SELECT CASE WHEN bt.typtype = 'e' THEN (
          SELECT COALESCE(json_agg(e.enumlabel ORDER BY e.enumsortorder), '[]'::json)
          FROM pg_enum e WHERE e.enumtypid = bt.oid
        ) ELSE NULL END
        FROM pg_type bt WHERE bt.oid = t.typbasetype
      )
      ELSE NULL
    END AS enum_values,
    CASE
      WHEN t.typtype = 'e' THEN t.typname
      ELSE NULL
    END AS enum_type_name
  FROM pg_attribute a
  JOIN pg_class c ON c.oid = a.attrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_type t ON t.oid = a.atttypid
  LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
  WHERE n.nspname = 'public'
    AND c.relname = ${sqlLiteral(table)}
    AND a.attnum > 0
    AND NOT a.attisdropped
) col;`;

    const out = await runPsql(config, database, sql, true);
    const parsed = JSON.parse(out.trim() || "[]");
    if (!Array.isArray(parsed)) return [];

    return parsed.map((c: any) => {
      const enumVals = Array.isArray(c.enum_values) ? c.enum_values.map(String) : undefined;
      const isEnum = Boolean(enumVals && enumVals.length >= 0 && (c.typ_type === "e" || enumVals.length > 0));
      const defVal = c.default_value !== null && c.default_value !== undefined ? String(c.default_value) : null;
      const isAuto =
        Boolean(c.identity && String(c.identity).trim() !== "") ||
        Boolean(defVal && defVal.includes("nextval("));
      const rawType = String(c.raw_type || c.udt_name || "text");
      return {
        name: String(c.name),
        rawType,
        inputKind: classifySqlInputKind(rawType, isEnum),
        ...(isEnum ? { enumValues: enumVals || [], enumTypeName: c.enum_type_name || rawType } : {}),
        nullable: Boolean(c.nullable),
        defaultValue: defVal,
        isPrimaryKey: Boolean(c.is_pk),
        isUnique: Boolean(c.is_unique),
        isAutoIncrement: isAuto,
      };
    });
  }

  if (config.engine === "mysql" || config.engine === "mariadb") {
    const out = await runMysql(
      config,
      database,
      `SHOW FULL COLUMNS FROM \`${table}\`;`,
      false
    );
    const metas: TableColumnMeta[] = [];
    for (const line of out.split("\n")) {
      if (!line.trim()) continue;
      // Field, Type, Collation, Null, Key, Default, Extra, Privileges, Comment
      const parts = line.split("\t");
      const name = parts[0];
      if (!name) continue;
      const rawType = parts[1] || "varchar(255)";
      const nullable = (parts[3] || "").toUpperCase() === "YES";
      const key = (parts[4] || "").toUpperCase();
      const rawDef = parts[5];
      const defaultValue = rawDef === "NULL" || rawDef === undefined ? null : rawDef;
      const extra = (parts[6] || "").toLowerCase();
      const enumValues = parseMysqlEnumValues(rawType);
      const isEnum = Array.isArray(enumValues);

      metas.push({
        name,
        rawType,
        inputKind: classifySqlInputKind(rawType, isEnum),
        ...(isEnum ? { enumValues } : {}),
        nullable,
        defaultValue,
        isPrimaryKey: key === "PRI",
        isUnique: key === "UNI",
        isAutoIncrement: extra.includes("auto_increment"),
      });
    }
    return metas;
  }

  if (config.engine === "mongodb") {
    const rows = Array.isArray(sampledRows) ? sampledRows : [];
    const seen = new Map<string, TableColumnMeta>();
    seen.set("_id", {
      name: "_id",
      rawType: "ObjectId",
      inputKind: "string",
      nullable: false,
      defaultValue: null,
      isPrimaryKey: true,
      isUnique: true,
      isAutoIncrement: true,
    });
    for (const r of rows) {
      if (!r || typeof r !== "object") continue;
      for (const [k, v] of Object.entries(r)) {
        if (seen.has(k)) continue;
        let kind: TableColumnMeta["inputKind"] = "string";
        let rawType = "string";
        if (v === null || v === undefined) {
          kind = "string";
          rawType = "mixed";
        } else if (typeof v === "boolean") {
          kind = "boolean";
          rawType = "boolean";
        } else if (typeof v === "number") {
          kind = "number";
          rawType = Number.isInteger(v) ? "int" : "double";
        } else if (typeof v === "object") {
          kind = "json";
          rawType = Array.isArray(v) ? "array" : "object";
        } else if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v)) {
          kind = "datetime";
          rawType = "ISODate";
        }
        seen.set(k, {
          name: k,
          rawType,
          inputKind: kind,
          nullable: true,
          defaultValue: null,
          isPrimaryKey: false,
          isUnique: false,
          isAutoIncrement: false,
        });
      }
    }
    return Array.from(seen.values());
  }

  return [
    { name: "key", rawType: "string", inputKind: "string", nullable: false, defaultValue: null, isPrimaryKey: true, isUnique: true, isAutoIncrement: false },
    { name: "type", rawType: "string", inputKind: "string", nullable: false, defaultValue: null, isPrimaryKey: false, isUnique: false, isAutoIncrement: false },
    { name: "ttl", rawType: "integer", inputKind: "number", nullable: false, defaultValue: null, isPrimaryKey: false, isUnique: false, isAutoIncrement: false },
    { name: "value", rawType: "text", inputKind: "text", nullable: true, defaultValue: null, isPrimaryKey: false, isUnique: false, isAutoIncrement: false },
  ];
}

// =============================
// RENOMEAR E DELETAR BANCOS
// =============================

export async function renameEngineDatabase(
  rawWorkspaceId: string,
  rawEngine: string,
  rawOldName: string,
  rawNewName: string
): Promise<{ oldName: string; newName: string; renamed: true }> {
  const config = await getRunningServiceConfig(rawWorkspaceId, rawEngine);
  const oldName = assertSafeIdentifier(rawOldName, "Nome atual do banco");
  const newName = assertSafeIdentifier(rawNewName, "Novo nome do banco");

  if (oldName === newName) {
    return { oldName, newName, renamed: true };
  }
  if (PROTECTED_DATABASES.has(oldName.toLowerCase())) {
    throw new RouteError(400, `O banco de sistema "${oldName}" não pode ser renomeado.`);
  }

  if (config.engine === "postgres") {
    // Encerra conexões ativas no banco antigo para permitir o RENAME
    await runPsql(
      config,
      "postgres",
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ${sqlLiteral(oldName)} AND pid <> pg_backend_pid();`,
      true
    ).catch(() => {});

    await runPsql(
      config,
      "postgres",
      `ALTER DATABASE "${oldName}" RENAME TO "${newName}";`,
      true
    );
  } else if (config.engine === "mysql" || config.engine === "mariadb") {
    await runMysql(
      config,
      null,
      `CREATE DATABASE \`${newName}\`; GRANT ALL PRIVILEGES ON \`${newName}\`.* TO '${config.username}'@'%'; FLUSH PRIVILEGES;`
    );
    const tablesOut = await runMysql(config, oldName, "SHOW TABLES;");
    const tables = tablesOut
      .split("\n")
      .map((t) => t.trim())
      .filter(Boolean);
    if (tables.length > 0) {
      const renames = tables
        .map((t) => {
          const safeT = assertSafeIdentifier(t, "Tabela");
          return `\`${oldName}\`.\`${safeT}\` TO \`${newName}\`.\`${safeT}\``;
        })
        .join(", ");
      await runMysql(config, null, `RENAME TABLE ${renames};`);
    }
    await runMysql(config, null, `DROP DATABASE \`${oldName}\`;`);
  } else if (config.engine === "mongodb") {
    const script = `
      const src = db.getSiblingDB(${JSON.stringify(oldName)});
      const cols = src.getCollectionNames();
      const admin = db.getSiblingDB('admin');
      if (cols.length === 0) {
        db.getSiblingDB(${JSON.stringify(newName)}).createCollection('_init');
      } else {
        for (const c of cols) {
          const r = admin.runCommand({ renameCollection: ${JSON.stringify(oldName)} + '.' + c, to: ${JSON.stringify(newName)} + '.' + c });
          if (!r.ok) throw new Error(r.errmsg || 'Falha ao renomear collection ' + c);
        }
      }
      src.dropDatabase();
      'ok';
    `;
    await runMongosh(config, "admin", script);
  } else {
    throw new RouteError(400, "Redis utiliza bancos fixos (db0 a db15) e não suporta renomear.");
  }

  // Atualiza defaultDatabase no LMDB se era o banco padrão
  if (config.defaultDatabase === oldName) {
    const store = getDatabaseConfigStore();
    await store.put(serviceKey(config.workspaceId, config.engine), {
      ...config,
      defaultDatabase: newName,
      updatedAt: Date.now(),
    });
  }

  return { oldName, newName, renamed: true };
}

export async function deleteEngineDatabase(
  rawWorkspaceId: string,
  rawEngine: string,
  rawName: string
): Promise<{ name: string; deleted: true }> {
  const config = await getRunningServiceConfig(rawWorkspaceId, rawEngine);

  if (config.engine === "redis") {
    const dbIdx = parseRedisDbIndex(rawName);
    const res = await execInContainer(config.containerName, [
      "redis-cli",
      "-a",
      config.password,
      "--no-auth-warning",
      "-n",
      String(dbIdx),
      "FLUSHDB",
    ]);
    if (res.exitCode !== 0) {
      throw new RouteError(400, res.stderr.trim() || "Erro ao limpar banco Redis.");
    }
    return { name: `db${dbIdx}`, deleted: true };
  }

  const name = assertSafeIdentifier(rawName, "Nome do banco");
  if (PROTECTED_DATABASES.has(name.toLowerCase())) {
    throw new RouteError(400, `O banco de sistema "${name}" não pode ser excluído.`);
  }

  if (config.engine === "postgres") {
    await runPsql(
      config,
      "postgres",
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ${sqlLiteral(name)} AND pid <> pg_backend_pid();`,
      true
    ).catch(() => {});
    await runPsql(config, "postgres", `DROP DATABASE "${name}";`, true);
  } else if (config.engine === "mysql" || config.engine === "mariadb") {
    await runMysql(config, null, `DROP DATABASE \`${name}\`;`);
  } else if (config.engine === "mongodb") {
    await runMongosh(config, name, "JSON.stringify(db.dropDatabase())");
  }

  return { name, deleted: true };
}

// =============================
// CRIAR, RENOMEAR E DELETAR TABELAS
// =============================

export async function createDatabaseTable(
  rawWorkspaceId: string,
  rawEngine: string,
  rawDatabase: string,
  rawTableName: string,
  columns?: TableColumnCreateInput[]
): Promise<{ database: string; table: string; created: true }> {
  const config = await getRunningServiceConfig(rawWorkspaceId, rawEngine);

  if (config.engine === "redis") {
    const dbIdx = parseRedisDbIndex(rawDatabase);
    const key = (rawTableName || "").trim();
    if (!key) throw new RouteError(400, "Informe o nome da chave Redis.");
    const res = await execInContainer(config.containerName, [
      "redis-cli",
      "-a",
      config.password,
      "--no-auth-warning",
      "-n",
      String(dbIdx),
      "SET",
      key,
      "",
    ]);
    if (res.exitCode !== 0) throw new RouteError(400, res.stderr.trim() || "Erro ao criar chave Redis.");
    return { database: `db${dbIdx}`, table: key, created: true };
  }

  const database = assertSafeIdentifier(rawDatabase, "Nome do banco");
  const table = assertSafeIdentifier(rawTableName, "Nome da tabela/collection");

  if (config.engine === "mongodb") {
    await runMongosh(config, database, `JSON.stringify(db.createCollection(${JSON.stringify(table)}))`);
    return { database, table, created: true };
  }

  const colDefs: TableColumnCreateInput[] =
    Array.isArray(columns) && columns.length > 0
      ? columns
      : [
          {
            name: "id",
            type: config.engine === "postgres" ? "SERIAL" : "INT",
            primaryKey: true,
            autoIncrement: true,
            nullable: false,
          },
          {
            name: "nome",
            type: "VARCHAR(120)",
            nullable: true,
          },
        ];

  if (config.engine === "postgres") {
    const pkCols: string[] = [];
    const parts: string[] = [];

    for (const col of colDefs) {
      const colName = assertSafeIdentifier(col.name, "Nome da coluna");
      let colType = assertSafeSqlType(col.type);
      if (col.autoIncrement && /^(int|integer|bigint|smallint)$/i.test(colType)) {
        colType = colType.toLowerCase() === "bigint" ? "BIGSERIAL" : "SERIAL";
      }
      const chunks = [`"${colName}"`, colType];
      if (col.nullable === false || col.primaryKey) chunks.push("NOT NULL");
      if (col.unique && !col.primaryKey) chunks.push("UNIQUE");
      if (col.defaultValue && col.defaultValue.trim() !== "") {
        chunks.push(`DEFAULT ${assertSafeDefaultExpr(col.defaultValue)}`);
      }
      parts.push(chunks.join(" "));
      if (col.primaryKey) pkCols.push(`"${colName}"`);
    }

    if (pkCols.length > 0) {
      parts.push(`PRIMARY KEY (${pkCols.join(", ")})`);
    }

    await runPsql(config, database, `CREATE TABLE "${table}" (\n  ${parts.join(",\n  ")}\n);`, true);
    return { database, table, created: true };
  }

  if (config.engine === "mysql" || config.engine === "mariadb") {
    const pkCols: string[] = [];
    const parts: string[] = [];

    for (const col of colDefs) {
      const colName = assertSafeIdentifier(col.name, "Nome da coluna");
      const colType = assertSafeSqlType(col.type);
      const chunks = [`\`${colName}\``, colType];
      if (col.nullable === false || col.primaryKey) chunks.push("NOT NULL");
      if (col.autoIncrement) chunks.push("AUTO_INCREMENT");
      if (col.unique && !col.primaryKey) chunks.push("UNIQUE");
      if (col.defaultValue && col.defaultValue.trim() !== "") {
        chunks.push(`DEFAULT ${assertSafeDefaultExpr(col.defaultValue)}`);
      }
      parts.push(chunks.join(" "));
      if (col.primaryKey) pkCols.push(`\`${colName}\``);
    }

    if (pkCols.length > 0) {
      parts.push(`PRIMARY KEY (${pkCols.join(", ")})`);
    }

    await runMysql(config, database, `CREATE TABLE \`${table}\` (${parts.join(", ")});`);
    return { database, table, created: true };
  }

  throw new RouteError(400, "Motor não suportado.");
}

export async function renameDatabaseTable(
  rawWorkspaceId: string,
  rawEngine: string,
  rawDatabase: string,
  rawOldTable: string,
  rawNewTable: string
): Promise<{ database: string; oldName: string; newName: string; renamed: true }> {
  const config = await getRunningServiceConfig(rawWorkspaceId, rawEngine);

  if (config.engine === "redis") {
    const dbIdx = parseRedisDbIndex(rawDatabase);
    const oldKey = (rawOldTable || "").trim();
    const newKey = (rawNewTable || "").trim();
    if (!oldKey || !newKey) throw new RouteError(400, "Informe o nome atual e o novo nome da chave.");
    const res = await execInContainer(config.containerName, [
      "redis-cli",
      "-a",
      config.password,
      "--no-auth-warning",
      "-n",
      String(dbIdx),
      "RENAME",
      oldKey,
      newKey,
    ]);
    if (res.exitCode !== 0) throw new RouteError(400, res.stderr.trim() || "Erro ao renomear chave Redis.");
    return { database: `db${dbIdx}`, oldName: oldKey, newName: newKey, renamed: true };
  }

  const database = assertSafeIdentifier(rawDatabase, "Nome do banco");
  const oldName = assertSafeIdentifier(rawOldTable, "Nome atual da tabela");
  const newName = assertSafeIdentifier(rawNewTable, "Novo nome da tabela");

  if (oldName === newName) {
    return { database, oldName, newName, renamed: true };
  }

  if (config.engine === "postgres") {
    await runPsql(config, database, `ALTER TABLE "${oldName}" RENAME TO "${newName}";`, true);
  } else if (config.engine === "mysql" || config.engine === "mariadb") {
    await runMysql(config, database, `RENAME TABLE \`${oldName}\` TO \`${newName}\`;`);
  } else if (config.engine === "mongodb") {
    await runMongosh(
      config,
      database,
      `JSON.stringify(db.getCollection(${JSON.stringify(oldName)}).renameCollection(${JSON.stringify(newName)}))`
    );
  }

  return { database, oldName, newName, renamed: true };
}

export async function deleteDatabaseTable(
  rawWorkspaceId: string,
  rawEngine: string,
  rawDatabase: string,
  rawTable: string,
  cascade: boolean = false
): Promise<{ database: string; table: string; deleted: true }> {
  const config = await getRunningServiceConfig(rawWorkspaceId, rawEngine);

  if (config.engine === "redis") {
    const dbIdx = parseRedisDbIndex(rawDatabase);
    const key = (rawTable || "").trim();
    if (!key) throw new RouteError(400, "Informe a chave Redis.");
    const res = await execInContainer(config.containerName, [
      "redis-cli",
      "-a",
      config.password,
      "--no-auth-warning",
      "-n",
      String(dbIdx),
      "DEL",
      key,
    ]);
    if (res.exitCode !== 0) throw new RouteError(400, res.stderr.trim() || "Erro ao excluir chave Redis.");
    return { database: `db${dbIdx}`, table: key, deleted: true };
  }

  const database = assertSafeIdentifier(rawDatabase, "Nome do banco");
  const table = assertSafeIdentifier(rawTable, "Nome da tabela/collection");

  if (config.engine === "postgres") {
    await runPsql(
      config,
      database,
      `DROP TABLE "${table}"${cascade ? " CASCADE" : ""};`,
      true
    );
  } else if (config.engine === "mysql" || config.engine === "mariadb") {
    await runMysql(config, database, `DROP TABLE \`${table}\`;`);
  } else if (config.engine === "mongodb") {
    await runMongosh(config, database, `JSON.stringify(db.getCollection(${JSON.stringify(table)}).drop())`);
  }

  return { database, table, deleted: true };
}

// =============================
// INSPEÇÃO DE ESTRUTURA (COLUNAS, FKs, UNIQUEs, INDEXES)
// =============================

export async function getTableSchema(
  rawWorkspaceId: string,
  rawEngine: string,
  rawDatabase: string,
  rawTable: string
): Promise<TableSchemaDetails> {
  const config = await getRunningServiceConfig(rawWorkspaceId, rawEngine);
  const database = config.engine === "redis" ? rawDatabase : assertSafeIdentifier(rawDatabase, "Nome do banco");
  const table = config.engine === "redis" ? rawTable : assertSafeIdentifier(rawTable, "Nome da tabela");

  const columns = await inspectTableColumnsForConfig(config, database, table);

  if (config.engine === "postgres") {
    const fkSql = `
SELECT COALESCE(json_agg(fk ORDER BY fk.name), '[]'::json)
FROM (
  SELECT
    con.conname AS name,
    a_src.attname AS column_name,
    c_ref.relname AS ref_table,
    a_ref.attname AS ref_column,
    CASE con.confdeltype
      WHEN 'a' THEN 'NO ACTION'
      WHEN 'r' THEN 'RESTRICT'
      WHEN 'c' THEN 'CASCADE'
      WHEN 'n' THEN 'SET NULL'
      WHEN 'd' THEN 'SET DEFAULT'
      ELSE 'NO ACTION'
    END AS on_delete,
    CASE con.confupdtype
      WHEN 'a' THEN 'NO ACTION'
      WHEN 'r' THEN 'RESTRICT'
      WHEN 'c' THEN 'CASCADE'
      WHEN 'n' THEN 'SET NULL'
      WHEN 'd' THEN 'SET DEFAULT'
      ELSE 'NO ACTION'
    END AS on_update
  FROM pg_constraint con
  JOIN pg_class c_src ON c_src.oid = con.conrelid
  JOIN pg_namespace n_src ON n_src.oid = c_src.relnamespace
  JOIN pg_class c_ref ON c_ref.oid = con.confrelid
  JOIN pg_attribute a_src ON a_src.attrelid = con.conrelid AND a_src.attnum = con.conkey[1]
  JOIN pg_attribute a_ref ON a_ref.attrelid = con.confrelid AND a_ref.attnum = con.confkey[1]
  WHERE con.contype = 'f'
    AND n_src.nspname = 'public'
    AND c_src.relname = ${sqlLiteral(table)}
) fk;`;

    const ukSql = `
SELECT COALESCE(json_agg(uk ORDER BY uk.name), '[]'::json)
FROM (
  SELECT
    con.conname AS name,
    (
      SELECT COALESCE(json_agg(a.attname ORDER BY u.ord), '[]'::json)
      FROM unnest(con.conkey) WITH ORDINALITY AS u(attnum, ord)
      JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = u.attnum
    ) AS columns
  FROM pg_constraint con
  JOIN pg_class c ON c.oid = con.conrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE con.contype = 'u'
    AND n.nspname = 'public'
    AND c.relname = ${sqlLiteral(table)}
) uk;`;

    const idxSql = `
SELECT COALESCE(json_agg(idx ORDER BY idx.name), '[]'::json)
FROM (
  SELECT
    ic.relname AS name,
    ix.indisunique AS is_unique,
    ix.indisprimary AS is_primary,
    am.amname AS method,
    pg_get_indexdef(ix.indexrelid) AS definition,
    (
      SELECT COALESCE(json_agg(a.attname ORDER BY u.ord), '[]'::json)
      FROM unnest(ix.indkey) WITH ORDINALITY AS u(attnum, ord)
      JOIN pg_attribute a ON a.attrelid = ix.indrelid AND a.attnum = u.attnum
      WHERE u.attnum > 0
    ) AS columns
  FROM pg_index ix
  JOIN pg_class tc ON tc.oid = ix.indrelid
  JOIN pg_namespace tn ON tn.oid = tc.relnamespace
  JOIN pg_class ic ON ic.oid = ix.indexrelid
  JOIN pg_am am ON am.oid = ic.relam
  WHERE tn.nspname = 'public'
    AND tc.relname = ${sqlLiteral(table)}
) idx;`;

    const [fkOut, ukOut, idxOut] = await Promise.all([
      runPsql(config, database, fkSql, true),
      runPsql(config, database, ukSql, true),
      runPsql(config, database, idxSql, true),
    ]);

    const rawFks = JSON.parse(fkOut.trim() || "[]");
    const rawUks = JSON.parse(ukOut.trim() || "[]");
    const rawIdxs = JSON.parse(idxOut.trim() || "[]");

    const foreignKeys: TableForeignKeyMeta[] = Array.isArray(rawFks)
      ? rawFks.map((f: any) => ({
          name: String(f.name),
          column: String(f.column_name),
          refTable: String(f.ref_table),
          refColumn: String(f.ref_column),
          onDelete: String(f.on_delete || "NO ACTION"),
          onUpdate: String(f.on_update || "NO ACTION"),
        }))
      : [];

    const uniqueKeys: TableUniqueKeyMeta[] = Array.isArray(rawUks)
      ? rawUks.map((u: any) => ({
          name: String(u.name),
          columns: Array.isArray(u.columns) ? u.columns.map(String) : [],
        }))
      : [];

    const indexes: TableIndexMeta[] = Array.isArray(rawIdxs)
      ? rawIdxs.map((i: any) => ({
          name: String(i.name),
          columns: Array.isArray(i.columns) ? i.columns.map(String) : [],
          unique: Boolean(i.is_unique),
          isPrimary: Boolean(i.is_primary),
          method: String(i.method || "btree"),
          definition: String(i.definition || ""),
        }))
      : [];

    return { database, table, columns, foreignKeys, uniqueKeys, indexes };
  }

  if (config.engine === "mysql" || config.engine === "mariadb") {
    const fkSql = `
SELECT
  kcu.CONSTRAINT_NAME,
  kcu.COLUMN_NAME,
  kcu.REFERENCED_TABLE_NAME,
  kcu.REFERENCED_COLUMN_NAME,
  COALESCE(rc.DELETE_RULE, 'NO ACTION'),
  COALESCE(rc.UPDATE_RULE, 'NO ACTION')
FROM information_schema.KEY_COLUMN_USAGE kcu
LEFT JOIN information_schema.REFERENTIAL_CONSTRAINTS rc
  ON rc.CONSTRAINT_SCHEMA = kcu.TABLE_SCHEMA
  AND rc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME
  AND rc.TABLE_NAME = kcu.TABLE_NAME
WHERE kcu.TABLE_SCHEMA = ${mysqlLiteral(database)}
  AND kcu.TABLE_NAME = ${mysqlLiteral(table)}
  AND kcu.REFERENCED_TABLE_NAME IS NOT NULL
ORDER BY kcu.CONSTRAINT_NAME;`;

    const [fkOut, idxOut] = await Promise.all([
      runMysql(config, database, fkSql, false),
      runMysql(config, database, `SHOW INDEX FROM \`${table}\`;`, false),
    ]);

    const foreignKeys: TableForeignKeyMeta[] = [];
    for (const line of fkOut.split("\n")) {
      if (!line.trim()) continue;
      const parts = line.split("\t");
      if (parts.length >= 4) {
        foreignKeys.push({
          name: parts[0],
          column: parts[1],
          refTable: parts[2],
          refColumn: parts[3],
          onDelete: parts[4] || "NO ACTION",
          onUpdate: parts[5] || "NO ACTION",
        });
      }
    }

    const idxMap = new Map<
      string,
      { name: string; columns: string[]; unique: boolean; method: string; isPrimary: boolean }
    >();
    for (const line of idxOut.split("\n")) {
      if (!line.trim()) continue;
      // Table, Non_unique, Key_name, Seq_in_index, Column_name, Collation, Cardinality, Sub_part, Packed, Null, Index_type
      const parts = line.split("\t");
      const keyName = parts[2];
      const colName = parts[4];
      if (!keyName || !colName) continue;
      const nonUnique = parts[1] === "1";
      const method = parts[10] || "BTREE";
      const existing = idxMap.get(keyName);
      if (existing) {
        existing.columns.push(colName);
      } else {
        idxMap.set(keyName, {
          name: keyName,
          columns: [colName],
          unique: !nonUnique,
          method,
          isPrimary: keyName === "PRIMARY",
        });
      }
    }

    const indexes: TableIndexMeta[] = Array.from(idxMap.values()).map((idx) => ({
      ...idx,
      definition: `${idx.unique ? "UNIQUE " : ""}INDEX \`${idx.name}\` (${idx.columns.join(", ")}) USING ${idx.method}`,
    }));

    const uniqueKeys: TableUniqueKeyMeta[] = indexes
      .filter((idx) => idx.unique && !idx.isPrimary)
      .map((idx) => ({ name: idx.name, columns: idx.columns }));

    return { database, table, columns, foreignKeys, uniqueKeys, indexes };
  }

  if (config.engine === "mongodb") {
    const idxOut = await runMongosh(
      config,
      database,
      `JSON.stringify(db.getCollection(${JSON.stringify(table)}).getIndexes())`
    );
    const rawIdxs = JSON.parse(idxOut.trim() || "[]");
    const indexes: TableIndexMeta[] = Array.isArray(rawIdxs)
      ? rawIdxs.map((i: any) => ({
          name: String(i.name || ""),
          columns: i.key && typeof i.key === "object" ? Object.keys(i.key) : [],
          unique: Boolean(i.unique || i.name === "_id_"),
          isPrimary: i.name === "_id_",
          method: "btree",
          definition: JSON.stringify(i.key || {}),
        }))
      : [];
    const uniqueKeys: TableUniqueKeyMeta[] = indexes
      .filter((idx) => idx.unique && !idx.isPrimary)
      .map((idx) => ({ name: idx.name, columns: idx.columns }));
    return { database, table, columns, foreignKeys: [], uniqueKeys, indexes };
  }

  return { database, table, columns, foreignKeys: [], uniqueKeys: [], indexes: [] };
}

// =============================
// ALTERAÇÃO DE ESTRUTURA (COLUNAS, FKs, UNIQUEs, INDEXES)
// =============================

export async function mutateTableSchema(
  rawWorkspaceId: string,
  rawEngine: string,
  rawDatabase: string,
  rawTable: string,
  action: TableSchemaAction
): Promise<TableSchemaDetails> {
  const config = await getRunningServiceConfig(rawWorkspaceId, rawEngine);
  const database = assertSafeIdentifier(rawDatabase, "Nome do banco");
  const table = assertSafeIdentifier(rawTable, "Nome da tabela");

  if (config.engine === "mongodb") {
    if (action.op === "add_index" || action.op === "add_unique") {
      const cols = action.columns.map((c) => assertSafeIdentifier(c, "Campo"));
      if (cols.length === 0) throw new RouteError(400, "Selecione ao menos um campo.");
      const keyObj: Record<string, number> = {};
      for (const c of cols) keyObj[c] = 1;
      const opts: Record<string, unknown> = {};
      if (action.name && action.name.trim()) opts.name = assertSafeIdentifier(action.name, "Nome do índice");
      if (action.op === "add_unique" || action.unique) opts.unique = true;
      await runMongosh(
        config,
        database,
        `JSON.stringify(db.getCollection(${JSON.stringify(table)}).createIndex(${JSON.stringify(keyObj)}, ${JSON.stringify(opts)}))`
      );
      return await getTableSchema(rawWorkspaceId, rawEngine, database, table);
    }
    if (action.op === "drop_index" || action.op === "drop_unique") {
      const idxName = assertSafeIdentifier(action.name, "Nome do índice");
      await runMongosh(
        config,
        database,
        `JSON.stringify(db.getCollection(${JSON.stringify(table)}).dropIndex(${JSON.stringify(idxName)}))`
      );
      return await getTableSchema(rawWorkspaceId, rawEngine, database, table);
    }
    if (action.op === "edit_index" || action.op === "edit_unique") {
      const oldIdx = assertSafeIdentifier(action.oldName, "Nome do índice atual");
      const cols = action.columns.map((c) => assertSafeIdentifier(c, "Campo"));
      if (cols.length === 0) throw new RouteError(400, "Selecione ao menos um campo.");
      const keyObj: Record<string, number> = {};
      for (const c of cols) keyObj[c] = 1;
      const opts: Record<string, unknown> = {};
      if (action.name && action.name.trim()) opts.name = assertSafeIdentifier(action.name, "Novo nome do índice");
      if (action.op === "edit_unique" || action.unique) opts.unique = true;
      await runMongosh(
        config,
        database,
        `db.getCollection(${JSON.stringify(table)}).dropIndex(${JSON.stringify(oldIdx)}); JSON.stringify(db.getCollection(${JSON.stringify(table)}).createIndex(${JSON.stringify(keyObj)}, ${JSON.stringify(opts)}));`
      );
      return await getTableSchema(rawWorkspaceId, rawEngine, database, table);
    }
    throw new RouteError(400, "MongoDB é schemaless; use índices/unique keys ou edite campos diretamente nos documentos.");
  }

  if (config.engine === "redis") {
    throw new RouteError(400, "Redis não possui estrutura de tabelas SQL.");
  }

  // ========================
  // POSTGRESQL
  // ========================
  if (config.engine === "postgres") {
    switch (action.op) {
      case "add_column": {
        const colName = assertSafeIdentifier(action.name, "Nome da coluna");
        const colType = assertSafeSqlType(action.type);
        const parts = [`ALTER TABLE "${table}" ADD COLUMN "${colName}" ${colType}`];
        if (action.defaultValue && action.defaultValue.trim() !== "") {
          parts.push(`DEFAULT ${assertSafeDefaultExpr(action.defaultValue)}`);
        }
        if (action.nullable === false) {
          parts.push("NOT NULL");
        }
        if (action.unique) {
          parts.push("UNIQUE");
        }
        await runPsql(config, database, parts.join(" ") + ";", true);
        break;
      }

      case "edit_column": {
        const oldName = assertSafeIdentifier(action.oldName, "Nome atual da coluna");
        let targetCol = oldName;
        const stmts: string[] = [];

        if (action.newName && action.newName.trim() && action.newName.trim() !== oldName) {
          const newName = assertSafeIdentifier(action.newName, "Novo nome da coluna");
          stmts.push(`ALTER TABLE "${table}" RENAME COLUMN "${oldName}" TO "${newName}";`);
          targetCol = newName;
        }
        if (action.type && action.type.trim()) {
          const safeType = assertSafeSqlType(action.type);
          stmts.push(
            `ALTER TABLE "${table}" ALTER COLUMN "${targetCol}" TYPE ${safeType} USING "${targetCol}"::text::${safeType};`
          );
        }
        if (action.nullable === true) {
          stmts.push(`ALTER TABLE "${table}" ALTER COLUMN "${targetCol}" DROP NOT NULL;`);
        } else if (action.nullable === false) {
          stmts.push(`ALTER TABLE "${table}" ALTER COLUMN "${targetCol}" SET NOT NULL;`);
        }
        if (action.dropDefault) {
          stmts.push(`ALTER TABLE "${table}" ALTER COLUMN "${targetCol}" DROP DEFAULT;`);
        } else if (action.defaultValue !== undefined && action.defaultValue.trim() !== "") {
          stmts.push(
            `ALTER TABLE "${table}" ALTER COLUMN "${targetCol}" SET DEFAULT ${assertSafeDefaultExpr(action.defaultValue)};`
          );
        }
        if (stmts.length > 0) {
          await runPsql(config, database, `BEGIN;\n${stmts.join("\n")}\nCOMMIT;`, true);
        }
        break;
      }

      case "drop_column": {
        const colName = assertSafeIdentifier(action.name, "Nome da coluna");
        await runPsql(
          config,
          database,
          `ALTER TABLE "${table}" DROP COLUMN "${colName}"${action.cascade ? " CASCADE" : ""};`,
          true
        );
        break;
      }

      case "add_fk": {
        const col = assertSafeIdentifier(action.column, "Coluna local");
        const refTable = assertSafeIdentifier(action.refTable, "Tabela referenciada");
        const refCol = assertSafeIdentifier(action.refColumn, "Coluna referenciada");
        const constraintName = assertSafeIdentifier(
          action.name && action.name.trim() ? action.name : `fk_${table}_${col}_${refTable}`,
          "Nome da relação"
        );
        const onDelete = normalizeFkAction(action.onDelete);
        const onUpdate = normalizeFkAction(action.onUpdate);
        await runPsql(
          config,
          database,
          `ALTER TABLE "${table}" ADD CONSTRAINT "${constraintName}" FOREIGN KEY ("${col}") REFERENCES "${refTable}" ("${refCol}") ON DELETE ${onDelete} ON UPDATE ${onUpdate};`,
          true
        );
        break;
      }

      case "edit_fk": {
        const oldName = assertSafeIdentifier(action.oldName, "Nome da relação atual");
        const col = assertSafeIdentifier(action.column, "Coluna local");
        const refTable = assertSafeIdentifier(action.refTable, "Tabela referenciada");
        const refCol = assertSafeIdentifier(action.refColumn, "Coluna referenciada");
        const newName = assertSafeIdentifier(
          action.name && action.name.trim() ? action.name : oldName,
          "Nome da relação"
        );
        const onDelete = normalizeFkAction(action.onDelete);
        const onUpdate = normalizeFkAction(action.onUpdate);
        await runPsql(
          config,
          database,
          `BEGIN;\nALTER TABLE "${table}" DROP CONSTRAINT "${oldName}";\nALTER TABLE "${table}" ADD CONSTRAINT "${newName}" FOREIGN KEY ("${col}") REFERENCES "${refTable}" ("${refCol}") ON DELETE ${onDelete} ON UPDATE ${onUpdate};\nCOMMIT;`,
          true
        );
        break;
      }

      case "drop_fk": {
        const name = assertSafeIdentifier(action.name, "Nome da relação");
        await runPsql(config, database, `ALTER TABLE "${table}" DROP CONSTRAINT "${name}";`, true);
        break;
      }

      case "add_unique": {
        const cols = action.columns.map((c) => assertSafeIdentifier(c, "Coluna"));
        if (cols.length === 0) throw new RouteError(400, "Selecione ao menos uma coluna para a Unique Key.");
        const name = assertSafeIdentifier(
          action.name && action.name.trim() ? action.name : `uq_${table}_${cols.join("_")}`,
          "Nome da Unique Key"
        );
        const colList = cols.map((c) => `"${c}"`).join(", ");
        await runPsql(
          config,
          database,
          `ALTER TABLE "${table}" ADD CONSTRAINT "${name}" UNIQUE (${colList});`,
          true
        );
        break;
      }

      case "edit_unique": {
        const oldName = assertSafeIdentifier(action.oldName, "Nome atual da Unique Key");
        const cols = action.columns.map((c) => assertSafeIdentifier(c, "Coluna"));
        if (cols.length === 0) throw new RouteError(400, "Selecione ao menos uma coluna para a Unique Key.");
        const newName = assertSafeIdentifier(
          action.name && action.name.trim() ? action.name : oldName,
          "Nome da Unique Key"
        );
        const colList = cols.map((c) => `"${c}"`).join(", ");
        await runPsql(
          config,
          database,
          `BEGIN;\nALTER TABLE "${table}" DROP CONSTRAINT "${oldName}";\nALTER TABLE "${table}" ADD CONSTRAINT "${newName}" UNIQUE (${colList});\nCOMMIT;`,
          true
        );
        break;
      }

      case "drop_unique": {
        const name = assertSafeIdentifier(action.name, "Nome da Unique Key");
        await runPsql(config, database, `ALTER TABLE "${table}" DROP CONSTRAINT "${name}";`, true);
        break;
      }

      case "add_index": {
        const cols = action.columns.map((c) => assertSafeIdentifier(c, "Coluna"));
        if (cols.length === 0) throw new RouteError(400, "Selecione ao menos uma coluna para o índice.");
        const name = assertSafeIdentifier(
          action.name && action.name.trim() ? action.name : `idx_${table}_${cols.join("_")}`,
          "Nome do índice"
        );
        const method = (action.method || "btree").trim().toLowerCase();
        if (!PG_INDEX_METHODS.has(method)) {
          throw new RouteError(400, `Método de índice PostgreSQL inválido: "${method}".`);
        }
        const colList = cols.map((c) => `"${c}"`).join(", ");
        await runPsql(
          config,
          database,
          `CREATE ${action.unique ? "UNIQUE " : ""}INDEX "${name}" ON "${table}" USING ${method} (${colList});`,
          true
        );
        break;
      }

      case "edit_index": {
        const oldName = assertSafeIdentifier(action.oldName, "Nome atual do índice");
        const cols = action.columns.map((c) => assertSafeIdentifier(c, "Coluna"));
        if (cols.length === 0) throw new RouteError(400, "Selecione ao menos uma coluna para o índice.");
        const newName = assertSafeIdentifier(
          action.name && action.name.trim() ? action.name : oldName,
          "Nome do índice"
        );
        const method = (action.method || "btree").trim().toLowerCase();
        if (!PG_INDEX_METHODS.has(method)) {
          throw new RouteError(400, `Método de índice PostgreSQL inválido: "${method}".`);
        }
        const colList = cols.map((c) => `"${c}"`).join(", ");
        await runPsql(
          config,
          database,
          `BEGIN;\nDROP INDEX "${oldName}";\nCREATE ${action.unique ? "UNIQUE " : ""}INDEX "${newName}" ON "${table}" USING ${method} (${colList});\nCOMMIT;`,
          true
        );
        break;
      }

      case "drop_index": {
        const name = assertSafeIdentifier(action.name, "Nome do índice");
        await runPsql(config, database, `DROP INDEX "${name}";`, true);
        break;
      }
    }

    return await getTableSchema(rawWorkspaceId, rawEngine, database, table);
  }

  // ========================
  // MYSQL / MARIADB
  // ========================
  if (config.engine === "mysql" || config.engine === "mariadb") {
    switch (action.op) {
      case "add_column": {
        const colName = assertSafeIdentifier(action.name, "Nome da coluna");
        const colType = assertSafeSqlType(action.type);
        const parts = [`ALTER TABLE \`${table}\` ADD COLUMN \`${colName}\` ${colType}`];
        if (action.nullable === false) parts.push("NOT NULL");
        if (action.defaultValue && action.defaultValue.trim() !== "") {
          parts.push(`DEFAULT ${assertSafeDefaultExpr(action.defaultValue)}`);
        }
        if (action.unique) parts.push("UNIQUE");
        await runMysql(config, database, parts.join(" ") + ";");
        break;
      }

      case "edit_column": {
        const oldName = assertSafeIdentifier(action.oldName, "Nome atual da coluna");
        const newName = assertSafeIdentifier(
          action.newName && action.newName.trim() ? action.newName : oldName,
          "Novo nome da coluna"
        );
        const existingCols = await inspectTableColumnsForConfig(config, database, table);
        const current = existingCols.find((c) => c.name === oldName);
        const colType = assertSafeSqlType(action.type || current?.rawType || "VARCHAR(255)");
        const nullable = action.nullable !== undefined ? action.nullable : current?.nullable ?? true;
        const parts = [`ALTER TABLE \`${table}\` CHANGE COLUMN \`${oldName}\` \`${newName}\` ${colType}`];
        parts.push(nullable ? "NULL" : "NOT NULL");
        if (!action.dropDefault) {
          const def = action.defaultValue !== undefined ? action.defaultValue : current?.defaultValue;
          if (def !== null && def !== undefined && String(def).trim() !== "") {
            parts.push(`DEFAULT ${assertSafeDefaultExpr(String(def))}`);
          }
        }
        await runMysql(config, database, parts.join(" ") + ";");
        break;
      }

      case "drop_column": {
        const colName = assertSafeIdentifier(action.name, "Nome da coluna");
        await runMysql(config, database, `ALTER TABLE \`${table}\` DROP COLUMN \`${colName}\`;`);
        break;
      }

      case "add_fk": {
        const col = assertSafeIdentifier(action.column, "Coluna local");
        const refTable = assertSafeIdentifier(action.refTable, "Tabela referenciada");
        const refCol = assertSafeIdentifier(action.refColumn, "Coluna referenciada");
        const name = assertSafeIdentifier(
          action.name && action.name.trim() ? action.name : `fk_${table}_${col}_${refTable}`,
          "Nome da relação"
        );
        const onDelete = normalizeFkAction(action.onDelete);
        const onUpdate = normalizeFkAction(action.onUpdate);
        await runMysql(
          config,
          database,
          `ALTER TABLE \`${table}\` ADD CONSTRAINT \`${name}\` FOREIGN KEY (\`${col}\`) REFERENCES \`${refTable}\` (\`${refCol}\`) ON DELETE ${onDelete} ON UPDATE ${onUpdate};`
        );
        break;
      }

      case "edit_fk": {
        const oldName = assertSafeIdentifier(action.oldName, "Nome atual da relação");
        const col = assertSafeIdentifier(action.column, "Coluna local");
        const refTable = assertSafeIdentifier(action.refTable, "Tabela referenciada");
        const refCol = assertSafeIdentifier(action.refColumn, "Coluna referenciada");
        const newName = assertSafeIdentifier(
          action.name && action.name.trim() ? action.name : oldName,
          "Nome da relação"
        );
        const onDelete = normalizeFkAction(action.onDelete);
        const onUpdate = normalizeFkAction(action.onUpdate);
        await runMysql(
          config,
          database,
          `ALTER TABLE \`${table}\` DROP FOREIGN KEY \`${oldName}\`, ADD CONSTRAINT \`${newName}\` FOREIGN KEY (\`${col}\`) REFERENCES \`${refTable}\` (\`${refCol}\`) ON DELETE ${onDelete} ON UPDATE ${onUpdate};`
        );
        break;
      }

      case "drop_fk": {
        const name = assertSafeIdentifier(action.name, "Nome da relação");
        await runMysql(config, database, `ALTER TABLE \`${table}\` DROP FOREIGN KEY \`${name}\`;`);
        break;
      }

      case "add_unique": {
        const cols = action.columns.map((c) => assertSafeIdentifier(c, "Coluna"));
        if (cols.length === 0) throw new RouteError(400, "Selecione ao menos uma coluna.");
        const name = assertSafeIdentifier(
          action.name && action.name.trim() ? action.name : `uq_${table}_${cols.join("_")}`,
          "Nome da Unique Key"
        );
        const colList = cols.map((c) => `\`${c}\``).join(", ");
        await runMysql(config, database, `ALTER TABLE \`${table}\` ADD CONSTRAINT \`${name}\` UNIQUE (${colList});`);
        break;
      }

      case "edit_unique": {
        const oldName = assertSafeIdentifier(action.oldName, "Nome atual da Unique Key");
        const cols = action.columns.map((c) => assertSafeIdentifier(c, "Coluna"));
        if (cols.length === 0) throw new RouteError(400, "Selecione ao menos uma coluna.");
        const newName = assertSafeIdentifier(
          action.name && action.name.trim() ? action.name : oldName,
          "Nome da Unique Key"
        );
        const colList = cols.map((c) => `\`${c}\``).join(", ");
        await runMysql(
          config,
          database,
          `ALTER TABLE \`${table}\` DROP INDEX \`${oldName}\`, ADD CONSTRAINT \`${newName}\` UNIQUE (${colList});`
        );
        break;
      }

      case "drop_unique": {
        const name = assertSafeIdentifier(action.name, "Nome da Unique Key");
        await runMysql(config, database, `ALTER TABLE \`${table}\` DROP INDEX \`${name}\`;`);
        break;
      }

      case "add_index": {
        const cols = action.columns.map((c) => assertSafeIdentifier(c, "Coluna"));
        if (cols.length === 0) throw new RouteError(400, "Selecione ao menos uma coluna.");
        const name = assertSafeIdentifier(
          action.name && action.name.trim() ? action.name : `idx_${table}_${cols.join("_")}`,
          "Nome do índice"
        );
        const method = (action.method || "BTREE").trim().toUpperCase();
        if (!MYSQL_INDEX_METHODS.has(method)) {
          throw new RouteError(400, `Método de índice inválido: "${method}".`);
        }
        const colList = cols.map((c) => `\`${c}\``).join(", ");
        await runMysql(
          config,
          database,
          `CREATE ${action.unique ? "UNIQUE " : ""}INDEX \`${name}\` USING ${method} ON \`${table}\` (${colList});`
        );
        break;
      }

      case "edit_index": {
        const oldName = assertSafeIdentifier(action.oldName, "Nome atual do índice");
        const cols = action.columns.map((c) => assertSafeIdentifier(c, "Coluna"));
        if (cols.length === 0) throw new RouteError(400, "Selecione ao menos uma coluna.");
        const newName = assertSafeIdentifier(
          action.name && action.name.trim() ? action.name : oldName,
          "Nome do índice"
        );
        const method = (action.method || "BTREE").trim().toUpperCase();
        if (!MYSQL_INDEX_METHODS.has(method)) {
          throw new RouteError(400, `Método de índice inválido: "${method}".`);
        }
        const colList = cols.map((c) => `\`${c}\``).join(", ");
        await runMysql(
          config,
          database,
          `ALTER TABLE \`${table}\` DROP INDEX \`${oldName}\`, ADD ${action.unique ? "UNIQUE " : ""}INDEX \`${newName}\` (${colList}) USING ${method};`
        );
        break;
      }

      case "drop_index": {
        const name = assertSafeIdentifier(action.name, "Nome do índice");
        await runMysql(config, database, `ALTER TABLE \`${table}\` DROP INDEX \`${name}\`;`);
        break;
      }
    }

    return await getTableSchema(rawWorkspaceId, rawEngine, database, table);
  }

  throw new RouteError(400, "Motor não suportado.");
}

// =============================
// TIPOS PERSONALIZADOS E ENUMS
// =============================

export async function listDatabaseTypes(
  rawWorkspaceId: string,
  rawEngine: string,
  rawDatabase: string
): Promise<DatabaseCustomType[]> {
  const config = await getRunningServiceConfig(rawWorkspaceId, rawEngine);

  if (config.engine === "postgres") {
    const database = assertSafeIdentifier(rawDatabase, "Nome do banco");
    const sql = `
SELECT COALESCE(json_agg(tp ORDER BY tp.name), '[]'::json)
FROM (
  SELECT
    t.typname AS name,
    CASE t.typtype
      WHEN 'e' THEN 'enum'
      WHEN 'd' THEN 'domain'
      WHEN 'c' THEN 'composite'
      ELSE 'enum'
    END AS kind,
    CASE
      WHEN t.typtype = 'e' THEN (
        SELECT COALESCE(json_agg(e.enumlabel ORDER BY e.enumsortorder), '[]'::json)
        FROM pg_enum e WHERE e.enumtypid = t.oid
      )
      ELSE '[]'::json
    END AS values,
    CASE
      WHEN t.typtype = 'd' THEN pg_catalog.format_type(t.typbasetype, t.typtypmod)
      WHEN t.typtype = 'c' THEN (
        SELECT string_agg(a.attname || ' ' || pg_catalog.format_type(a.atttypid, a.atttypmod), ', ' ORDER BY a.attnum)
        FROM pg_attribute a WHERE a.attrelid = t.typrelid AND a.attnum > 0 AND NOT a.attisdropped
      )
      ELSE NULL
    END AS definition
  FROM pg_type t
  JOIN pg_namespace n ON n.oid = t.typnamespace
  LEFT JOIN pg_class c ON c.oid = t.typrelid
  WHERE n.nspname = 'public'
    AND (
      t.typtype IN ('e', 'd')
      OR (t.typtype = 'c' AND c.relkind = 'c')
    )
) tp;`;
    const out = await runPsql(config, database, sql, true);
    const parsed = JSON.parse(out.trim() || "[]");
    return Array.isArray(parsed)
      ? parsed.map((t: any) => ({
          name: String(t.name),
          kind: (t.kind === "domain" || t.kind === "composite" ? t.kind : "enum") as DatabaseCustomType["kind"],
          values: Array.isArray(t.values) ? t.values.map(String) : [],
          definition: t.definition ? String(t.definition) : null,
        }))
      : [];
  }

  if (config.engine === "mysql" || config.engine === "mariadb") {
    const database = assertSafeIdentifier(rawDatabase, "Nome do banco");
    const out = await runMysql(
      config,
      database,
      `SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ${mysqlLiteral(database)} AND DATA_TYPE = 'enum' ORDER BY TABLE_NAME, COLUMN_NAME;`
    );
    const list: DatabaseCustomType[] = [];
    for (const line of out.split("\n")) {
      if (!line.trim()) continue;
      const parts = line.split("\t");
      if (parts.length >= 3) {
        list.push({
          name: `${parts[0]}.${parts[1]}`,
          kind: "enum",
          values: parseMysqlEnumValues(parts[2]) || [],
          definition: parts[2],
          table: parts[0],
          column: parts[1],
        });
      }
    }
    return list;
  }

  return [];
}

export async function createDatabaseType(
  rawWorkspaceId: string,
  rawEngine: string,
  input: CreateDatabaseTypeInput
): Promise<DatabaseCustomType[]> {
  const config = await getRunningServiceConfig(rawWorkspaceId, rawEngine);
  const database = assertSafeIdentifier(input.database, "Nome do banco");

  if (config.engine !== "postgres") {
    throw new RouteError(
      400,
      "Tipos globais customizados (CREATE TYPE) são exclusivos do PostgreSQL. No MySQL/MariaDB, crie uma coluna do tipo ENUM('valor1','valor2') diretamente na estrutura da tabela."
    );
  }

  const typeName = assertSafeIdentifier(input.name, "Nome do tipo");

  if (input.kind === "enum") {
    const values = (input.values || []).map((v) => String(v).trim()).filter(Boolean);
    if (values.length === 0) {
      throw new RouteError(400, "Informe ao menos um valor para o tipo ENUM.");
    }
    const literals = values.map((v) => sqlLiteral(v)).join(", ");
    await runPsql(config, database, `CREATE TYPE "${typeName}" AS ENUM (${literals});`, true);
  } else if (input.kind === "domain") {
    const baseType = assertSafeSqlType(input.baseType || "TEXT");
    let sql = `CREATE DOMAIN "${typeName}" AS ${baseType}`;
    if (input.checkConstraint && input.checkConstraint.trim()) {
      const check = assertSafeDefaultExpr(input.checkConstraint);
      sql += ` CHECK (${check})`;
    }
    sql += ";";
    await runPsql(config, database, sql, true);
  } else if (input.kind === "composite") {
    const fields = Array.isArray(input.fields) ? input.fields : [];
    if (fields.length === 0) {
      throw new RouteError(400, "Informe ao menos um campo para o tipo composto.");
    }
    const fieldDefs = fields
      .map((f) => `"${assertSafeIdentifier(f.name, "Campo do tipo")}" ${assertSafeSqlType(f.type)}`)
      .join(", ");
    await runPsql(config, database, `CREATE TYPE "${typeName}" AS (${fieldDefs});`, true);
  } else {
    throw new RouteError(400, "Tipo inválido.");
  }

  return await listDatabaseTypes(rawWorkspaceId, rawEngine, database);
}

export async function editDatabaseType(
  rawWorkspaceId: string,
  rawEngine: string,
  input: EditDatabaseTypeInput
): Promise<DatabaseCustomType[]> {
  const config = await getRunningServiceConfig(rawWorkspaceId, rawEngine);
  const database = assertSafeIdentifier(input.database, "Nome do banco");

  if (config.engine === "postgres") {
    let targetName = assertSafeIdentifier(input.name, "Nome do tipo");

    if (input.newName && input.newName.trim() && input.newName.trim() !== targetName) {
      const nextName = assertSafeIdentifier(input.newName, "Novo nome do tipo");
      await runPsql(config, database, `ALTER TYPE "${targetName}" RENAME TO "${nextName}";`, true);
      targetName = nextName;
    }

    if (input.renameValue && input.renameValue.from && input.renameValue.to) {
      await runPsql(
        config,
        database,
        `ALTER TYPE "${targetName}" RENAME VALUE ${sqlLiteral(input.renameValue.from)} TO ${sqlLiteral(input.renameValue.to)};`,
        true
      );
    }

    if (Array.isArray(input.addValues) && input.addValues.length > 0) {
      for (const rawVal of input.addValues) {
        const val = String(rawVal).trim();
        if (!val) continue;
        // ALTER TYPE ... ADD VALUE não pode rodar dentro de bloco transacional explícito no PG
        await runPsql(
          config,
          database,
          `ALTER TYPE "${targetName}" ADD VALUE IF NOT EXISTS ${sqlLiteral(val)};`,
          true
        );
      }
    }

    return await listDatabaseTypes(rawWorkspaceId, rawEngine, database);
  }

  if (config.engine === "mysql" || config.engine === "mariadb") {
    if (!input.table || !input.column || !Array.isArray(input.replaceValues) || input.replaceValues.length === 0) {
      throw new RouteError(400, "Informe tabela, coluna e lista de valores para atualizar o ENUM no MySQL/MariaDB.");
    }
    const table = assertSafeIdentifier(input.table, "Tabela");
    const column = assertSafeIdentifier(input.column, "Coluna");
    const values = input.replaceValues.map((v) => String(v).trim()).filter(Boolean);
    if (values.length === 0) throw new RouteError(400, "Informe ao menos um valor ENUM.");
    const enumDef = `ENUM(${values.map((v) => mysqlLiteral(v)).join(", ")})`;
    await runMysql(config, database, `ALTER TABLE \`${table}\` MODIFY COLUMN \`${column}\` ${enumDef};`);
    return await listDatabaseTypes(rawWorkspaceId, rawEngine, database);
  }

  throw new RouteError(400, "Motor não suporta edição de tipos.");
}

export async function deleteDatabaseType(
  rawWorkspaceId: string,
  rawEngine: string,
  rawDatabase: string,
  rawTypeName: string,
  cascade: boolean = false
): Promise<DatabaseCustomType[]> {
  const config = await getRunningServiceConfig(rawWorkspaceId, rawEngine);
  const database = assertSafeIdentifier(rawDatabase, "Nome do banco");

  if (config.engine !== "postgres") {
    throw new RouteError(400, "Exclusão de tipos globais é suportada apenas no PostgreSQL.");
  }

  const typeName = assertSafeIdentifier(rawTypeName, "Nome do tipo");
  await runPsql(
    config,
    database,
    `DROP TYPE "${typeName}"${cascade ? " CASCADE" : ""};`,
    true
  );

  return await listDatabaseTypes(rawWorkspaceId, rawEngine, database);
}

// =============================
// EXPLAIN_QUERY & ANALYZE_QUERY
// =============================

function stripLeadingExplain(rawSql: string): string {
  let sql = (rawSql || "").trim();
  // Remove ponto e vírgula final
  sql = sql.replace(/;\s*$/, "").trim();
  // Se o usuário já colocou EXPLAIN (...), remove para evitarmos EXPLAIN EXPLAIN
  sql = sql.replace(/^EXPLAIN\s*(?:\([^)]*\)\s*)?(?:ANALYZE\s+)?/i, "").trim();
  return sql;
}

function flattenPostgresPlan(
  plan: any,
  depth: number,
  nodes: QueryPlanNode[],
  warnings: string[],
  buffers: { hit: number; read: number }
): void {
  if (!plan || typeof plan !== "object") return;

  const nodeType = String(plan["Node Type"] || "Unknown");
  const relationName = plan["Relation Name"] ? String(plan["Relation Name"]) : undefined;
  const indexName = plan["Index Name"] ? String(plan["Index Name"]) : undefined;
  const startupCost = typeof plan["Startup Cost"] === "number" ? plan["Startup Cost"] : undefined;
  const totalCost = typeof plan["Total Cost"] === "number" ? plan["Total Cost"] : undefined;
  const planRows = typeof plan["Plan Rows"] === "number" ? plan["Plan Rows"] : undefined;
  const actualRows = typeof plan["Actual Rows"] === "number" ? plan["Actual Rows"] : undefined;
  const actualTotalTime =
    typeof plan["Actual Total Time"] === "number" ? plan["Actual Total Time"] : undefined;
  const actualLoops = typeof plan["Actual Loops"] === "number" ? plan["Actual Loops"] : undefined;
  const filter = plan["Filter"] ? String(plan["Filter"]) : undefined;
  const indexCond = plan["Index Cond"] ? String(plan["Index Cond"]) : undefined;

  if (typeof plan["Shared Hit Blocks"] === "number") {
    buffers.hit += plan["Shared Hit Blocks"];
  }
  if (typeof plan["Shared Read Blocks"] === "number") {
    buffers.read += plan["Shared Read Blocks"];
  }

  nodes.push({
    nodeType,
    relationName,
    indexName,
    startupCost,
    totalCost,
    planRows,
    actualRows,
    actualTotalTime,
    actualLoops,
    filter,
    indexCond,
    depth,
  });

  if (nodeType === "Seq Scan" && relationName) {
    if ((planRows ?? 0) >= 100 || (actualRows ?? 0) >= 100 || filter) {
      warnings.push(
        `Seq Scan detectado na tabela "${relationName}"${filter ? ` com filtro (${filter})` : ""} — considere criar um índice adequado.`
      );
    }
  }
  if (
    planRows !== undefined &&
    actualRows !== undefined &&
    planRows > 0 &&
    actualRows > 0 &&
    Math.max(planRows / actualRows, actualRows / planRows) >= 10 &&
    Math.abs(planRows - actualRows) >= 50
  ) {
    warnings.push(
      `Estimativa de linhas divergente em ${nodeType}${relationName ? ` (${relationName})` : ""}: estimado=${planRows}, real=${actualRows}. Considere executar ANALYZE na tabela.`
    );
  }
  if (plan["Sort Space Type"] === "Disk") {
    warnings.push(`Ordenação em disco detectada (${nodeType}): work_mem insuficiente para sort em memória.`);
  }

  if (Array.isArray(plan.Plans)) {
    for (const child of plan.Plans) {
      flattenPostgresPlan(child, depth + 1, nodes, warnings, buffers);
    }
  }
}

function formatPlanNodesText(analysis: QueryAnalysisResult): string {
  const lines: string[] = [];
  lines.push(
    analysis.mode === "analyze"
      ? "=== ANALYZE QUERY (Execução Real com Rollback Seguro) ==="
      : "=== EXPLAIN QUERY (Plano Estimado) ==="
  );
  if (analysis.planningTimeMs !== undefined) {
    lines.push(`Tempo de Planejamento: ${analysis.planningTimeMs.toFixed(3)} ms`);
  }
  if (analysis.executionTimeMs !== undefined) {
    lines.push(`Tempo de Execução:     ${analysis.executionTimeMs.toFixed(3)} ms`);
  }
  if (analysis.totalCost !== undefined) {
    lines.push(`Custo Total Estimado:  ${analysis.totalCost.toFixed(2)}`);
  }
  if (analysis.sharedHitBlocks !== undefined || analysis.sharedReadBlocks !== undefined) {
    lines.push(
      `Buffers (Shared):      hit=${analysis.sharedHitBlocks ?? 0}, read=${analysis.sharedReadBlocks ?? 0}`
    );
  }
  lines.push("");
  for (const n of analysis.nodes) {
    const indent = "  ".repeat(n.depth) + (n.depth > 0 ? "-> " : "");
    const target = n.relationName
      ? ` on ${n.relationName}${n.indexName ? ` using ${n.indexName}` : ""}`
      : n.indexName
        ? ` using ${n.indexName}`
        : "";
    const costStr =
      n.totalCost !== undefined
        ? ` (cost=${(n.startupCost ?? 0).toFixed(2)}..${n.totalCost.toFixed(2)} rows=${n.planRows ?? 0})`
        : "";
    const actualStr =
      n.actualTotalTime !== undefined
        ? ` [actual time=${n.actualTotalTime.toFixed(3)}ms rows=${n.actualRows ?? 0} loops=${n.actualLoops ?? 1}]`
        : "";
    lines.push(`${indent}${n.nodeType}${target}${costStr}${actualStr}`);
    if (n.indexCond) lines.push(`${"  ".repeat(n.depth + 1)}Index Cond: ${n.indexCond}`);
    if (n.filter) lines.push(`${"  ".repeat(n.depth + 1)}Filter: ${n.filter}`);
  }
  if (analysis.warnings.length > 0) {
    lines.push("");
    lines.push("Alertas / Sugestões:");
    for (const w of analysis.warnings) {
      lines.push(`  ! ${w}`);
    }
  }
  return lines.join("\n");
}

export async function runQueryExplanation(
  config: DatabaseServiceConfig,
  rawDatabase: string,
  rawQuery: string,
  mode: "explain" | "analyze"
): Promise<QueryExecutionResult> {
  if (config.engine === "redis") {
    throw new RouteError(
      400,
      "Redis não suporta explain_query/analyze_query SQL. Utilize comandos como MEMORY USAGE ou INFO no console."
    );
  }

  const database = assertSafeIdentifier(rawDatabase, "Nome do banco");
  const trimmedQuery = (rawQuery || "").trim();
  if (!trimmedQuery) {
    throw new RouteError(400, "Informe a consulta para analisar.");
  }

  // ========================
  // POSTGRESQL
  // ========================
  if (config.engine === "postgres") {
    const cleanedSql = stripLeadingExplain(trimmedQuery);
    if (!cleanedSql) throw new RouteError(400, "Informe uma consulta SQL válida.");

    const explainStmt =
      mode === "analyze"
        ? `BEGIN; EXPLAIN (ANALYZE, BUFFERS, VERBOSE, COSTS, FORMAT JSON) ${cleanedSql}; ROLLBACK;`
        : `EXPLAIN (VERBOSE, COSTS, FORMAT JSON) ${cleanedSql};`;

    const out = await runPsql(config, database, explainStmt, true);
    const jsonText = out.trim();

    let parsed: any = null;
    try {
      parsed = JSON.parse(jsonText);
    } catch {
      return {
        ok: true,
        columns: [],
        rows: [],
        output: jsonText || "Sem saída do plano.",
      };
    }

    const root = Array.isArray(parsed) ? parsed[0] : parsed;
    const plan = root?.Plan || root;
    const nodes: QueryPlanNode[] = [];
    const warnings: string[] = [];
    const buffers = { hit: 0, read: 0 };

    flattenPostgresPlan(plan, 0, nodes, warnings, buffers);

    const analysis: QueryAnalysisResult = {
      mode,
      engine: config.engine,
      planningTimeMs: typeof root?.["Planning Time"] === "number" ? root["Planning Time"] : undefined,
      executionTimeMs: typeof root?.["Execution Time"] === "number" ? root["Execution Time"] : undefined,
      totalCost: typeof plan?.["Total Cost"] === "number" ? plan["Total Cost"] : undefined,
      estimatedRows: typeof plan?.["Plan Rows"] === "number" ? plan["Plan Rows"] : undefined,
      actualRows: typeof plan?.["Actual Rows"] === "number" ? plan["Actual Rows"] : undefined,
      sharedHitBlocks: mode === "analyze" ? buffers.hit : undefined,
      sharedReadBlocks: mode === "analyze" ? buffers.read : undefined,
      nodes,
      warnings,
      rawJson: parsed,
    };

    return {
      ok: true,
      columns: [],
      rows: [],
      output: formatPlanNodesText(analysis),
      analysis,
    };
  }

  // ========================
  // MYSQL / MARIADB
  // ========================
  if (config.engine === "mysql" || config.engine === "mariadb") {
    const cleanedSql = stripLeadingExplain(trimmedQuery);
    if (!cleanedSql) throw new RouteError(400, "Informe uma consulta SQL válida.");

    if (mode === "analyze") {
      const sql =
        config.engine === "mariadb"
          ? `ANALYZE FORMAT=JSON ${cleanedSql};`
          : `EXPLAIN ANALYZE ${cleanedSql};`;
      const out = await runMysql(config, database, sql, false);
      let rawJson: unknown;
      try {
        rawJson = JSON.parse(out.trim());
      } catch {
        rawJson = undefined;
      }
      const analysis: QueryAnalysisResult = {
        mode: "analyze",
        engine: config.engine,
        nodes: [],
        warnings: [],
        rawJson,
      };
      return {
        ok: true,
        columns: [],
        rows: [],
        output: out.trim() || "OK",
        analysis,
      };
    }

    const out = await runMysql(config, database, `EXPLAIN FORMAT=JSON ${cleanedSql};`, false);
    let rawJson: unknown;
    const nodes: QueryPlanNode[] = [];
    const warnings: string[] = [];
    let totalCost: number | undefined;
    try {
      rawJson = JSON.parse(out.trim());
      const qb = (rawJson as any)?.query_block;
      if (qb?.cost_info?.query_cost) {
        totalCost = Number(qb.cost_info.query_cost);
      }
      const tbl = qb?.table;
      if (tbl) {
        nodes.push({
          nodeType: String(tbl.access_type || "table"),
          relationName: tbl.table_name ? String(tbl.table_name) : undefined,
          indexName: tbl.key ? String(tbl.key) : undefined,
          planRows: typeof tbl.rows_examined_per_scan === "number" ? tbl.rows_examined_per_scan : undefined,
          totalCost: tbl.cost_info?.eval_cost ? Number(tbl.cost_info.eval_cost) : undefined,
          depth: 0,
        });
        if (String(tbl.access_type || "").toUpperCase() === "ALL") {
          warnings.push(`Full Table Scan (access_type=ALL) em "${tbl.table_name}" — considere criar um índice.`);
        }
      }
    } catch {
      rawJson = undefined;
    }

    const analysis: QueryAnalysisResult = {
      mode: "explain",
      engine: config.engine,
      totalCost,
      nodes,
      warnings,
      rawJson,
    };

    return {
      ok: true,
      columns: [],
      rows: [],
      output: rawJson ? JSON.stringify(rawJson, null, 2) : out.trim(),
      analysis,
    };
  }

  // ========================
  // MONGODB
  // ========================
  if (config.engine === "mongodb") {
    const verbosity = mode === "analyze" ? "executionStats" : "queryPlanner";
    let expr = trimmedQuery.replace(/;\s*$/, "");
    if (/\.toArray\(\s*\)$/.test(expr)) {
      expr = expr.replace(/\.toArray\(\s*\)$/, "");
    }
    if (!/\.explain\(/.test(expr)) {
      expr = `${expr}.explain(${JSON.stringify(verbosity)})`;
    }
    const out = await runMongosh(config, database, `JSON.stringify(${expr}, null, 2)`);
    let rawJson: any;
    const nodes: QueryPlanNode[] = [];
    const warnings: string[] = [];
    let executionTimeMs: number | undefined;
    let actualRows: number | undefined;

    try {
      rawJson = JSON.parse(out.trim());
      const stats = rawJson?.executionStats;
      if (stats) {
        if (typeof stats.executionTimeMillis === "number") executionTimeMs = stats.executionTimeMillis;
        if (typeof stats.nReturned === "number") actualRows = stats.nReturned;
      }
      const win = rawJson?.queryPlanner?.winningPlan;
      if (win?.stage) {
        nodes.push({
          nodeType: String(win.stage),
          indexName: win.inputStage?.indexName ? String(win.inputStage.indexName) : undefined,
          actualRows,
          actualTotalTime: executionTimeMs,
          depth: 0,
        });
        if (win.stage === "COLLSCAN" || win.inputStage?.stage === "COLLSCAN") {
          warnings.push("COLLSCAN detectado — a consulta está varrendo toda a collection sem índice.");
        }
      }
    } catch {
      rawJson = undefined;
    }

    const analysis: QueryAnalysisResult = {
      mode,
      engine: config.engine,
      executionTimeMs,
      actualRows,
      nodes,
      warnings,
      rawJson,
    };

    return {
      ok: true,
      columns: [],
      rows: [],
      output: out.trim() || "OK",
      analysis,
    };
  }

  throw new RouteError(400, "Motor não suportado.");
}

// =============================
// EXTENSÕES POSTGRESQL (pg_trgm, pg_cron, vector, etc.)
// =============================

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

interface ExternalExtensionSpec {
  name: string;
  defaultVersion: string;
  comment: string;
  requiresPreload: boolean;
  debianSuffix: string;
  gitRepo: string;
  gitTag: string;
}

const POPULAR_PG_EXTENSIONS = new Set([
  "pg_trgm",
  "pg_cron",
  "uuid-ossp",
  "pgcrypto",
  "unaccent",
  "citext",
  "hstore",
  "pg_stat_statements",
  "vector",
  "fuzzystrmatch",
  "btree_gin",
  "btree_gist",
  "ltree",
  "tablefunc",
]);

const PRELOAD_PG_EXTENSIONS = new Set(["pg_cron", "pg_stat_statements"]);

const EXTERNAL_PG_EXTENSIONS: Record<string, ExternalExtensionSpec> = {
  pg_cron: {
    name: "pg_cron",
    defaultVersion: "1.6",
    comment: "Agendador de tarefas cron nativo dentro do PostgreSQL (Job scheduler)",
    requiresPreload: true,
    debianSuffix: "cron",
    gitRepo: "https://github.com/citusdata/pg_cron.git",
    gitTag: "v1.6.7",
  },
  vector: {
    name: "vector",
    defaultVersion: "0.8.0",
    comment: "pgvector: armazenamento e busca de similaridade vetorial (embeddings/IA)",
    requiresPreload: false,
    debianSuffix: "pgvector",
    gitRepo: "https://github.com/pgvector/pgvector.git",
    gitTag: "v0.8.0",
  },
};

export async function listPostgresExtensions(
  rawWorkspaceId: string,
  rawEngine: string,
  rawDatabase: string
): Promise<PostgresExtensionInfo[]> {
  const config = await getRunningServiceConfig(rawWorkspaceId, rawEngine);
  if (config.engine !== "postgres") {
    throw new RouteError(400, "Extensões estão disponíveis apenas para PostgreSQL.");
  }
  const database = assertSafeIdentifier(rawDatabase, "Nome do banco");

  const sql = `
SELECT COALESCE(json_agg(ext ORDER BY ext.name), '[]'::json)
FROM (
  SELECT
    name,
    default_version,
    installed_version,
    COALESCE(comment, '') AS comment
  FROM pg_available_extensions
) ext;`;

  const out = await runPsql(config, database, sql, true);
  const rawList = JSON.parse(out.trim() || "[]");

  const byName = new Map<string, PostgresExtensionInfo>();
  if (Array.isArray(rawList)) {
    for (const item of rawList) {
      const name = String(item.name || "").trim();
      if (!name) continue;
      const installedVersion = item.installed_version ? String(item.installed_version) : null;
      byName.set(name, {
        name,
        defaultVersion: String(item.default_version || ""),
        installedVersion,
        installed: Boolean(installedVersion),
        comment: String(item.comment || ""),
        popular: POPULAR_PG_EXTENSIONS.has(name),
        requiresPreload: PRELOAD_PG_EXTENSIONS.has(name),
        externalPackage: false,
      });
    }
  }

  for (const spec of Object.values(EXTERNAL_PG_EXTENSIONS)) {
    if (!byName.has(spec.name)) {
      byName.set(spec.name, {
        name: spec.name,
        defaultVersion: spec.defaultVersion,
        installedVersion: null,
        installed: false,
        comment: spec.comment,
        popular: true,
        requiresPreload: spec.requiresPreload,
        externalPackage: true,
      });
    }
  }

  const list = Array.from(byName.values());
  list.sort((a, b) => {
    if (a.installed !== b.installed) return a.installed ? -1 : 1;
    if (a.popular !== b.popular) return a.popular ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return list;
}

async function installExternalPostgresBinary(
  config: DatabaseServiceConfig,
  spec: ExternalExtensionSpec
): Promise<void> {
  const script = `
set -e
if command -v apt-get >/dev/null 2>&1; then
  PG_MAJOR="$(pg_config --version | sed -E 's/^PostgreSQL ([0-9]+).*/\\1/')"
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq "postgresql-\${PG_MAJOR}-${spec.debianSuffix}"
elif command -v apk >/dev/null 2>&1; then
  apk add --no-cache --virtual .pg-ext-build build-base git
  TMPD="$(mktemp -d /tmp/pgext.XXXXXX)"
  trap 'rm -rf "$TMPD"; apk del .pg-ext-build >/dev/null 2>&1 || true' EXIT
  git clone --depth 1 --branch "${spec.gitTag}" "${spec.gitRepo}" "$TMPD/src"
  cd "$TMPD/src"
  make USE_PGXS=1 PG_CONFIG="$(which pg_config)" with_llvm=no
  make USE_PGXS=1 PG_CONFIG="$(which pg_config)" with_llvm=no install
else
  echo "Gerenciador de pacotes (apk/apt-get) não encontrado no container." >&2
  exit 1
fi
`;

  const res = await execInContainer(config.containerName, ["sh", "-c", script]);
  if (res.exitCode !== 0) {
    throw new RouteError(
      500,
      `Falha ao instalar binário da extensão "${spec.name}" no container PostgreSQL: ${
        (res.stderr || res.stdout || "erro desconhecido").trim().slice(-600)
      }`
    );
  }
}

async function ensurePostgresPreloadLibrary(
  config: DatabaseServiceConfig,
  libName: string,
  cronDatabaseName?: string
): Promise<boolean> {
  const currentPreloadRaw = (
    await runPsql(config, "postgres", "SHOW shared_preload_libraries;", true)
  ).trim();

  const existingLibs = currentPreloadRaw
    .split(",")
    .map((s) => s.trim().replace(/^['"]|['"]$/g, ""))
    .filter(Boolean);

  let needsRestart = false;
  const libAlreadyLoaded = existingLibs.includes(libName);

  if (!libAlreadyLoaded) {
    existingLibs.push(libName);
    await runPsql(
      config,
      "postgres",
      `ALTER SYSTEM SET shared_preload_libraries = ${sqlLiteral(existingLibs.join(","))};`,
      true
    );
    needsRestart = true;
  }

  if (libName === "pg_cron" && cronDatabaseName) {
    if (libAlreadyLoaded) {
      let currentCronDb = "";
      try {
        currentCronDb = (
          await runPsql(config, "postgres", "SHOW cron.database_name;", true)
        ).trim();
      } catch {
        currentCronDb = "";
      }
      if (currentCronDb !== cronDatabaseName) {
        await runPsql(
          config,
          "postgres",
          `ALTER SYSTEM SET cron.database_name = ${sqlLiteral(cronDatabaseName)};`,
          true
        );
        needsRestart = true;
      }
    } else {
      // Antes do primeiro restart o GUC cron.database_name ainda não está registrado no postmaster;
      // gravamos diretamente em postgresql.auto.conf para aplicar em um único restart.
      const dataDir = (
        await runPsql(config, "postgres", "SHOW data_directory;", true)
      ).trim();
      const autoConfPath = `${dataDir}/postgresql.auto.conf`;
      const safeLine = `cron.database_name = ${sqlLiteral(cronDatabaseName)}`;
      const updRes = await execInContainer(config.containerName, [
        "sh",
        "-c",
        `touch "${autoConfPath}" && grep -v '^cron\\.database_name[[:space:]]*=' "${autoConfPath}" > "${autoConfPath}.tmp" || true; printf '%s\\n' "${safeLine.replace(/"/g, '\\"')}" >> "${autoConfPath}.tmp" && mv "${autoConfPath}.tmp" "${autoConfPath}" && chown postgres:postgres "${autoConfPath}" 2>/dev/null || true`,
      ]);
      if (updRes.exitCode !== 0) {
        throw new RouteError(
          500,
          `Falha ao configurar cron.database_name: ${updRes.stderr.trim() || "erro"}`
        );
      }
      needsRestart = true;
    }
  }

  if (needsRestart) {
    await docker.getContainer(config.containerName).restart({ t: 10 });
    await waitForDatabaseReady(config, 25000);
  }

  return needsRestart;
}

export async function installPostgresExtension(
  rawWorkspaceId: string,
  rawEngine: string,
  rawDatabase: string,
  rawExtName: string,
  cascade: boolean = true
): Promise<{
  name: string;
  installed: true;
  restarted: boolean;
  extensions: PostgresExtensionInfo[];
}> {
  const config = await getRunningServiceConfig(rawWorkspaceId, rawEngine);
  if (config.engine !== "postgres") {
    throw new RouteError(400, "Extensões estão disponíveis apenas para PostgreSQL.");
  }
  const database = assertSafeIdentifier(rawDatabase, "Nome do banco");
  const extName = assertSafeIdentifier(rawExtName, "Nome da extensão");

  // Verifica se já existe em pg_available_extensions
  const availCheck = (
    await runPsql(
      config,
      database,
      `SELECT count(*) FROM pg_available_extensions WHERE name = ${sqlLiteral(extName)};`,
      true
    )
  ).trim();

  if (Number(availCheck) === 0) {
    const extSpec = EXTERNAL_PG_EXTENSIONS[extName];
    if (!extSpec) {
      throw new RouteError(
        400,
        `A extensão "${extName}" não está disponível neste container PostgreSQL.`
      );
    }
    await installExternalPostgresBinary(config, extSpec);
  }

  let restarted = false;
  if (PRELOAD_PG_EXTENSIONS.has(extName)) {
    restarted = await ensurePostgresPreloadLibrary(
      config,
      extName,
      extName === "pg_cron" ? database : undefined
    );
  }

  await runPsql(
    config,
    database,
    `CREATE EXTENSION IF NOT EXISTS "${extName}"${cascade ? " CASCADE" : ""};`,
    true
  );

  const extensions = await listPostgresExtensions(rawWorkspaceId, rawEngine, database);
  return { name: extName, installed: true, restarted, extensions };
}

export async function uninstallPostgresExtension(
  rawWorkspaceId: string,
  rawEngine: string,
  rawDatabase: string,
  rawExtName: string,
  cascade: boolean = false
): Promise<{
  name: string;
  deleted: true;
  extensions: PostgresExtensionInfo[];
}> {
  const config = await getRunningServiceConfig(rawWorkspaceId, rawEngine);
  if (config.engine !== "postgres") {
    throw new RouteError(400, "Extensões estão disponíveis apenas para PostgreSQL.");
  }
  const database = assertSafeIdentifier(rawDatabase, "Nome do banco");
  const extName = assertSafeIdentifier(rawExtName, "Nome da extensão");

  await runPsql(
    config,
    database,
    `DROP EXTENSION IF EXISTS "${extName}"${cascade ? " CASCADE" : ""};`,
    true
  );

  const extensions = await listPostgresExtensions(rawWorkspaceId, rawEngine, database);
  return { name: extName, deleted: true, extensions };
}
