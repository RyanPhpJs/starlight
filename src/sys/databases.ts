import { RouteError } from "@app/router";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Writable } from "node:stream";
import { open, type RootDatabase } from "lmdb";
import { ROOT_DIR } from "./config";
import {
  assertValidWorkspaceId,
  docker,
  getWorkspaceById,
  type WorkspaceDatabaseEngine,
} from "./workspaces";

export const DATABASES_DB_PATH = path.join(ROOT_DIR, "db", "databases.lmdb");

export interface DatabaseEngineMeta {
  engine: WorkspaceDatabaseEngine;
  displayName: string;
  defaultImage: string;
  port: number;
  dataMountPath: string;
  logo: string;
  entityLabel: string; // "Tabelas" | "Collections" | "Chaves"
}

export const DATABASE_ENGINES: Record<WorkspaceDatabaseEngine, DatabaseEngineMeta> = {
  postgres: {
    engine: "postgres",
    displayName: "PostgreSQL",
    defaultImage: "postgres:16-alpine",
    port: 5432,
    dataMountPath: "/var/lib/postgresql/data",
    logo: "/img/db/postgres.svg",
    entityLabel: "Tabelas",
  },
  mysql: {
    engine: "mysql",
    displayName: "MySQL",
    defaultImage: "mysql:8",
    port: 3306,
    dataMountPath: "/var/lib/mysql",
    logo: "/img/db/mysql.svg",
    entityLabel: "Tabelas",
  },
  mariadb: {
    engine: "mariadb",
    displayName: "MariaDB",
    defaultImage: "mariadb:11",
    port: 3306,
    dataMountPath: "/var/lib/mysql",
    logo: "/img/db/mariadb.svg",
    entityLabel: "Tabelas",
  },
  mongodb: {
    engine: "mongodb",
    displayName: "MongoDB",
    defaultImage: "mongo:7",
    port: 27017,
    dataMountPath: "/data/db",
    logo: "/img/db/mongodb.svg",
    entityLabel: "Collections",
  },
  redis: {
    engine: "redis",
    displayName: "Redis",
    defaultImage: "redis:7-alpine",
    port: 6379,
    dataMountPath: "/data",
    logo: "/img/db/redis.svg",
    entityLabel: "Chaves",
  },
};

export interface DatabaseServiceConfig {
  key: string; // `${workspaceId}:${engine}`
  workspaceId: string;
  engine: WorkspaceDatabaseEngine;
  containerName: string;
  networkAlias: string;
  image: string;
  username: string;
  password: string;
  defaultDatabase: string;
  port: number;
  dataDir: string;
  createdAt: number;
  updatedAt: number;
}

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
  column: string;
  operator: TableFilterOperator;
  value?: string;
  valueTo?: string;
}

export interface TableBrowseOptions {
  limit?: number;
  columns?: string[];
  filters?: TableBrowseFilter[];
  orderBy?: string;
  orderDir?: "asc" | "desc";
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

const SAFE_IDENT_REGEX = /^[a-zA-Z0-9_$-]{1,128}$/;

let dbInstance: RootDatabase<DatabaseServiceConfig, string> | null = null;

export function getDatabaseConfigStore(): RootDatabase<DatabaseServiceConfig, string> {
  if (dbInstance) return dbInstance;
  fs.mkdirSync(path.dirname(DATABASES_DB_PATH), { recursive: true });
  dbInstance = open<DatabaseServiceConfig, string>({
    path: DATABASES_DB_PATH,
    compression: true,
  });
  return dbInstance;
}

function getDb(): RootDatabase<DatabaseServiceConfig, string> {
  return getDatabaseConfigStore();
}

export function assertValidEngine(rawEngine: string): WorkspaceDatabaseEngine {
  const normalized = (rawEngine || "").trim().toLowerCase();
  if (normalized in DATABASE_ENGINES) {
    return normalized as WorkspaceDatabaseEngine;
  }
  throw new RouteError(
    400,
    `Banco de dados inválido "${rawEngine}". Use: postgres, mysql, mariadb, mongodb ou redis.`
  );
}

export function assertSafeIdentifier(value: string, label: string): string {
  const trimmed = (value || "").trim();
  if (!SAFE_IDENT_REGEX.test(trimmed)) {
    throw new RouteError(
      400,
      `${label} inválido "${trimmed}". Use apenas letras, números, '_', '-' ou '$'.`
    );
  }
  return trimmed;
}

function generatePassword(): string {
  return crypto
    .randomBytes(18)
    .toString("base64url")
    .replace(/[^a-zA-Z0-9]/g, "x")
    .slice(0, 20);
}

export function serviceKey(workspaceId: string, engine: WorkspaceDatabaseEngine): string {
  return `${workspaceId}:${engine}`;
}

function containerNameFor(workspaceId: string, engine: WorkspaceDatabaseEngine): string {
  return `starlight_${workspaceId}_${engine}`;
}

export function sqlLiteral(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  const str = typeof value === "object" ? JSON.stringify(value) : String(value);
  return "'" + str.replace(/'/g, "''") + "'";
}

export function mysqlLiteral(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "boolean") return value ? "1" : "0";
  const str = typeof value === "object" ? JSON.stringify(value) : String(value);
  return "'" + str.replace(/\\/g, "\\\\").replace(/'/g, "''") + "'";
}

async function ensureImageAvailable(imageRef: string): Promise<void> {
  try {
    await docker.getImage(imageRef).inspect();
    return;
  } catch {
    // Imagem não existe localmente; baixa automaticamente via dockerode
  }

  try {
    const stream = await docker.pull(imageRef);
    await new Promise<void>((resolve, reject) => {
      docker.modem.followProgress(stream, (err: Error | null) => {
        if (err) reject(err);
        else resolve();
      });
    });
  } catch (err: any) {
    const reason = err?.json?.message || err?.reason || err?.message || "erro desconhecido";
    throw new RouteError(500, `Falha ao baixar imagem ${imageRef}: ${reason}`);
  }
}

export async function execInContainer(
  containerName: string,
  cmd: string[],
  env?: string[]
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const container = docker.getContainer(containerName);
  const exec = await container.exec({
    Cmd: cmd,
    Env: env,
    AttachStdout: true,
    AttachStderr: true,
  });

  const stream = await exec.start({ hijack: true, stdin: false });
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];

  const stdoutSink = new Writable({
    write(chunk, _enc, cb) {
      stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      cb();
    },
  });

  const stderrSink = new Writable({
    write(chunk, _enc, cb) {
      stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      cb();
    },
  });

  await new Promise<void>((resolve, reject) => {
    docker.modem.demuxStream(stream, stdoutSink, stderrSink);
    stream.on("end", () => resolve());
    stream.on("error", (err: Error) => reject(err));
  });

  const inspect = await exec.inspect();
  return {
    stdout: Buffer.concat(stdoutChunks).toString("utf8"),
    stderr: Buffer.concat(stderrChunks).toString("utf8"),
    exitCode: typeof inspect.ExitCode === "number" ? inspect.ExitCode : 0,
  };
}

async function inspectContainerOptional(containerName: string): Promise<any | null> {
  try {
    return await docker.getContainer(containerName).inspect();
  } catch {
    return null;
  }
}

export async function waitForDatabaseReady(
  config: DatabaseServiceConfig,
  maxWaitMs: number = 25000
): Promise<void> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    try {
      const res = await checkEnginePing(config);
      if (res) return;
    } catch {
      // Ainda inicializando
    }
    await new Promise((r) => setTimeout(r, 700));
  }
}

async function checkEnginePing(config: DatabaseServiceConfig): Promise<boolean> {
  if (config.engine === "postgres") {
    const res = await execInContainer(
      config.containerName,
      ["pg_isready", "-U", config.username, "-d", config.defaultDatabase]
    );
    return res.exitCode === 0;
  }
  if (config.engine === "mysql") {
    const res = await execInContainer(
      config.containerName,
      ["mysqladmin", "ping", "-h", "127.0.0.1", "-u", "root", `-p${config.password}`]
    );
    return res.exitCode === 0;
  }
  if (config.engine === "mariadb") {
    const res = await execInContainer(
      config.containerName,
      ["mariadb-admin", "ping", "-h", "127.0.0.1", "-u", "root", `-p${config.password}`]
    );
    return res.exitCode === 0;
  }
  if (config.engine === "mongodb") {
    const res = await execInContainer(config.containerName, [
      "mongosh",
      "--quiet",
      "-u",
      config.username,
      "-p",
      config.password,
      "--authenticationDatabase",
      "admin",
      "--eval",
      "db.adminCommand({ ping: 1 }).ok",
    ]);
    return res.exitCode === 0 && res.stdout.trim().endsWith("1");
  }
  if (config.engine === "redis") {
    const res = await execInContainer(config.containerName, [
      "redis-cli",
      "-a",
      config.password,
      "--no-auth-warning",
      "PING",
    ]);
    return res.exitCode === 0 && res.stdout.trim() === "PONG";
  }
  return false;
}

export async function getRunningServiceConfig(
  rawWorkspaceId: string,
  rawEngine: string
): Promise<DatabaseServiceConfig> {
  const workspaceId = assertValidWorkspaceId(rawWorkspaceId);
  const engine = assertValidEngine(rawEngine);
  const config = getDb().get(serviceKey(workspaceId, engine));

  if (!config) {
    throw new RouteError(400, `O serviço ${DATABASE_ENGINES[engine].displayName} ainda não foi criado.`);
  }

  const info = await inspectContainerOptional(config.containerName);
  if (!info || !info.State?.Running) {
    throw new RouteError(
      400,
      `O serviço ${DATABASE_ENGINES[engine].displayName} está desligado. Ligue o serviço para gerenciar os dados.`
    );
  }

  return config;
}

export async function getDatabaseServiceStatus(
  rawWorkspaceId: string,
  rawEngine: string
): Promise<DatabaseServiceStatus> {
  const workspace = await getWorkspaceById(rawWorkspaceId);
  const engine = assertValidEngine(rawEngine);
  const meta = DATABASE_ENGINES[engine];
  const config = getDb().get(serviceKey(workspace.id, engine)) || null;
  const cName = config ? config.containerName : containerNameFor(workspace.id, engine);

  const info = await inspectContainerOptional(cName);
  const exists = Boolean(info);
  const running = Boolean(info?.State?.Running);
  const state = info?.State?.Status || (exists ? "stopped" : "not_created");

  return {
    workspaceId: workspace.id,
    workspaceName: workspace.name,
    networkName: workspace.networkGroup.name,
    engine,
    displayName: meta.displayName,
    logo: meta.logo,
    entityLabel: meta.entityLabel,
    exists,
    running,
    state,
    statusText: running ? "Em execução" : exists ? "Desligado" : "Não iniciado",
    containerId: info?.Id ? String(info.Id).slice(0, 12) : null,
    containerName: cName,
    networkAlias: engine,
    image: config ? config.image : meta.defaultImage,
    port: meta.port,
    credentials: config
      ? {
          host: config.networkAlias,
          port: config.port,
          username: config.username,
          password: config.password,
          defaultDatabase: config.defaultDatabase,
        }
      : null,
  };
}

export async function toggleDatabaseService(
  rawWorkspaceId: string,
  rawEngine: string,
  enabled: boolean
): Promise<DatabaseServiceStatus> {
  const workspace = await getWorkspaceById(rawWorkspaceId);
  const engine = assertValidEngine(rawEngine);
  const meta = DATABASE_ENGINES[engine];
  const db = getDb();
  const key = serviceKey(workspace.id, engine);
  const cName = containerNameFor(workspace.id, engine);

  let config = db.get(key) || null;
  const existingContainer = await inspectContainerOptional(cName);

  if (!enabled) {
    if (existingContainer && existingContainer.State?.Running) {
      try {
        await docker.getContainer(cName).stop({ t: 10 });
      } catch (err: any) {
        if (err?.statusCode !== 304) {
          throw new RouteError(
            500,
            `Falha ao desligar ${meta.displayName}: ${err?.json?.message || err?.message || "erro"}`
          );
        }
      }
    }
    return await getDatabaseServiceStatus(workspace.id, engine);
  }

  // Ligar serviço: se já existir o container, apenas inicia
  if (existingContainer) {
    if (!existingContainer.State?.Running) {
      try {
        await docker.getContainer(cName).start();
      } catch (err: any) {
        if (err?.statusCode !== 304) {
          throw new RouteError(
            500,
            `Falha ao iniciar ${meta.displayName}: ${err?.json?.message || err?.message || "erro"}`
          );
        }
      }
      if (config) {
        await waitForDatabaseReady(config, 15000);
      }
    }
    return await getDatabaseServiceStatus(workspace.id, engine);
  }

  // Não existe ainda: cria credenciais padrão (se necessário), pasta de dados, e container com network alias
  const dataDir = path.join(workspace.path, "data", engine);
  await fsp.mkdir(dataDir, { recursive: true });

  if (!config) {
    const now = Date.now();
    config = {
      key,
      workspaceId: workspace.id,
      engine,
      containerName: cName,
      networkAlias: engine,
      image: meta.defaultImage,
      username: engine === "redis" ? "default" : "starlight",
      password: generatePassword(),
      defaultDatabase: engine === "redis" ? "0" : "app",
      port: meta.port,
      dataDir,
      createdAt: now,
      updatedAt: now,
    };
    await db.put(key, config);
  }

  await ensureImageAvailable(config.image);

  let env: string[] = [];
  let cmd: string[] | undefined;

  if (engine === "postgres") {
    env = [
      `POSTGRES_USER=${config.username}`,
      `POSTGRES_PASSWORD=${config.password}`,
      `POSTGRES_DB=${config.defaultDatabase}`,
    ];
  } else if (engine === "mysql") {
    env = [
      `MYSQL_ROOT_PASSWORD=${config.password}`,
      `MYSQL_USER=${config.username}`,
      `MYSQL_PASSWORD=${config.password}`,
      `MYSQL_DATABASE=${config.defaultDatabase}`,
    ];
  } else if (engine === "mariadb") {
    env = [
      `MARIADB_ROOT_PASSWORD=${config.password}`,
      `MARIADB_USER=${config.username}`,
      `MARIADB_PASSWORD=${config.password}`,
      `MARIADB_DATABASE=${config.defaultDatabase}`,
    ];
  } else if (engine === "mongodb") {
    env = [
      `MONGO_INITDB_ROOT_USERNAME=${config.username}`,
      `MONGO_INITDB_ROOT_PASSWORD=${config.password}`,
      `MONGO_INITDB_DATABASE=${config.defaultDatabase}`,
    ];
  } else if (engine === "redis") {
    cmd = ["redis-server", "--appendonly", "yes", "--requirepass", config.password];
  }

  try {
    const container = await docker.createContainer({
      name: cName,
      Image: config.image,
      Env: env,
      Cmd: cmd,
      Labels: {
        "starlight.managed": "true",
        "starlight.workspace": workspace.id,
        "starlight.category": "database",
        "starlight.service": engine,
      },
      HostConfig: {
        Binds: [`${dataDir}:${meta.dataMountPath}`],
        RestartPolicy: { Name: "unless-stopped" },
      },
      NetworkingConfig: {
        EndpointsConfig: {
          [workspace.networkGroup.name]: {
            Aliases: [engine],
          },
        },
      },
    });

    await container.start();
  } catch (err: any) {
    const reason = err?.json?.message || err?.reason || err?.message || "erro desconhecido";
    throw new RouteError(500, `Falha ao criar container ${meta.displayName}: ${reason}`);
  }

  await waitForDatabaseReady(config, 25000);
  return await getDatabaseServiceStatus(workspace.id, engine);
}

// =============================
// GERENCIADOR DE BANCO DE DADOS
// =============================

export async function listEngineDatabases(
  rawWorkspaceId: string,
  rawEngine: string
): Promise<string[]> {
  const config = await getRunningServiceConfig(rawWorkspaceId, rawEngine);

  if (config.engine === "postgres") {
    const res = await execInContainer(
      config.containerName,
      [
        "psql",
        "-U",
        config.username,
        "-d",
        "postgres",
        "-t",
        "-A",
        "-c",
        "SELECT datname FROM pg_database WHERE datistemplate = false ORDER BY datname;",
      ],
      [`PGPASSWORD=${config.password}`]
    );
    if (res.exitCode !== 0) {
      throw new RouteError(500, res.stderr.trim() || "Erro ao listar bancos PostgreSQL.");
    }
    return res.stdout
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
  }

  if (config.engine === "mysql" || config.engine === "mariadb") {
    const cli = config.engine === "mariadb" ? "mariadb" : "mysql";
    const res = await execInContainer(config.containerName, [
      cli,
      "-u",
      "root",
      `-p${config.password}`,
      "-N",
      "-B",
      "-e",
      "SHOW DATABASES;",
    ]);
    if (res.exitCode !== 0) {
      throw new RouteError(500, res.stderr.trim() || "Erro ao listar bancos MySQL/MariaDB.");
    }
    const skip = new Set(["information_schema", "performance_schema", "sys"]);
    return res.stdout
      .split("\n")
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && !skip.has(s));
  }

  if (config.engine === "mongodb") {
    const res = await execInContainer(config.containerName, [
      "mongosh",
      "--quiet",
      "-u",
      config.username,
      "-p",
      config.password,
      "--authenticationDatabase",
      "admin",
      "--eval",
      "JSON.stringify(db.adminCommand({ listDatabases: 1 }).databases.map(d => d.name))",
    ]);
    if (res.exitCode !== 0) {
      throw new RouteError(500, res.stderr.trim() || "Erro ao listar bancos MongoDB.");
    }
    const parsed = JSON.parse(res.stdout.trim() || "[]");
    return Array.isArray(parsed) ? parsed.map(String) : [];
  }

  if (config.engine === "redis") {
    return Array.from({ length: 16 }, (_, i) => `db${i}`);
  }

  return [];
}

export async function createEngineDatabase(
  rawWorkspaceId: string,
  rawEngine: string,
  rawName: string
): Promise<{ name: string; created: true }> {
  const config = await getRunningServiceConfig(rawWorkspaceId, rawEngine);
  const name = assertSafeIdentifier(rawName, "Nome do banco");

  if (config.engine === "postgres") {
    const res = await execInContainer(
      config.containerName,
      ["psql", "-U", config.username, "-d", "postgres", "-c", `CREATE DATABASE "${name}";`],
      [`PGPASSWORD=${config.password}`]
    );
    if (res.exitCode !== 0) {
      throw new RouteError(400, res.stderr.trim() || "Erro ao criar banco PostgreSQL.");
    }
    return { name, created: true };
  }

  if (config.engine === "mysql" || config.engine === "mariadb") {
    const cli = config.engine === "mariadb" ? "mariadb" : "mysql";
    const res = await execInContainer(config.containerName, [
      cli,
      "-u",
      "root",
      `-p${config.password}`,
      "-e",
      `CREATE DATABASE \`${name}\`; GRANT ALL PRIVILEGES ON \`${name}\`.* TO '${config.username}'@'%'; FLUSH PRIVILEGES;`,
    ]);
    if (res.exitCode !== 0) {
      throw new RouteError(400, res.stderr.trim() || "Erro ao criar banco MySQL/MariaDB.");
    }
    return { name, created: true };
  }

  if (config.engine === "mongodb") {
    const res = await execInContainer(config.containerName, [
      "mongosh",
      "--quiet",
      "-u",
      config.username,
      "-p",
      config.password,
      "--authenticationDatabase",
      "admin",
      name,
      "--eval",
      "db.createCollection('_init'); 'ok';",
    ]);
    if (res.exitCode !== 0) {
      throw new RouteError(400, res.stderr.trim() || "Erro ao criar banco MongoDB.");
    }
    return { name, created: true };
  }

  throw new RouteError(400, "Redis utiliza bancos fixos de db0 a db15.");
}

export function parseRedisDbIndex(dbName: string): number {
  const match = /^db(\d+)$/i.exec(dbName.trim());
  const idx = match ? Number(match[1]) : Number(dbName);
  if (!Number.isInteger(idx) || idx < 0 || idx > 15) {
    throw new RouteError(400, "Banco Redis inválido (use db0 até db15).");
  }
  return idx;
}

export async function listDatabaseTables(
  rawWorkspaceId: string,
  rawEngine: string,
  rawDatabase: string
): Promise<string[]> {
  const config = await getRunningServiceConfig(rawWorkspaceId, rawEngine);

  if (config.engine === "redis") {
    const dbIdx = parseRedisDbIndex(rawDatabase);
    const res = await execInContainer(config.containerName, [
      "redis-cli",
      "-a",
      config.password,
      "--no-auth-warning",
      "-n",
      String(dbIdx),
      "KEYS",
      "*",
    ]);
    if (res.exitCode !== 0) {
      throw new RouteError(500, res.stderr.trim() || "Erro ao listar chaves Redis.");
    }
    return res.stdout
      .split("\n")
      .map((k) => k.trim())
      .filter(Boolean)
      .sort()
      .slice(0, 200);
  }

  const database = assertSafeIdentifier(rawDatabase, "Nome do banco");

  if (config.engine === "postgres") {
    const res = await execInContainer(
      config.containerName,
      [
        "psql",
        "-U",
        config.username,
        "-d",
        database,
        "-t",
        "-A",
        "-c",
        "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name;",
      ],
      [`PGPASSWORD=${config.password}`]
    );
    if (res.exitCode !== 0) {
      throw new RouteError(500, res.stderr.trim() || "Erro ao listar tabelas PostgreSQL.");
    }
    return res.stdout
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
  }

  if (config.engine === "mysql" || config.engine === "mariadb") {
    const cli = config.engine === "mariadb" ? "mariadb" : "mysql";
    const res = await execInContainer(config.containerName, [
      cli,
      "-u",
      "root",
      `-p${config.password}`,
      "-D",
      database,
      "-N",
      "-B",
      "-e",
      "SHOW TABLES;",
    ]);
    if (res.exitCode !== 0) {
      throw new RouteError(500, res.stderr.trim() || "Erro ao listar tabelas MySQL/MariaDB.");
    }
    return res.stdout
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
  }

  if (config.engine === "mongodb") {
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
      "JSON.stringify(db.getCollectionNames().sort())",
    ]);
    if (res.exitCode !== 0) {
      throw new RouteError(500, res.stderr.trim() || "Erro ao listar collections MongoDB.");
    }
    const parsed = JSON.parse(res.stdout.trim() || "[]");
    return Array.isArray(parsed) ? parsed.map(String) : [];
  }

  return [];
}

function coerceFilterScalar(raw: string, meta?: TableColumnMeta): unknown {
  const trimmed = raw.trim();
  if (meta?.inputKind === "number") {
    const n = Number(trimmed);
    if (trimmed !== "" && Number.isFinite(n)) return n;
  }
  if (meta?.inputKind === "boolean") {
    const low = trimmed.toLowerCase();
    if (low === "true" || low === "1" || low === "t") return true;
    if (low === "false" || low === "0" || low === "f") return false;
  }
  return trimmed;
}

function parseFilterList(raw: string, meta?: TableColumnMeta): unknown[] {
  return (raw || "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .map((s) => coerceFilterScalar(s, meta));
}

function splitBetweenPair(value?: string, valueTo?: string): [string, string] | null {
  const a = (value || "").trim();
  const b = (valueTo || "").trim();
  if (a && b) return [a, b];
  if (a && !b) {
    // Suporta formato "10 - 50" ou "2025-01-01 .. 2025-12-31"
    const parts = a.split(/\s+(?:-|\.\.)\s+/);
    if (parts.length === 2 && parts[0].trim() && parts[1].trim()) {
      return [parts[0].trim(), parts[1].trim()];
    }
  }
  return null;
}

function buildSqlWhereClause(
  engine: "postgres" | "mysql" | "mariadb",
  filters: TableBrowseFilter[] | undefined,
  metaByName: Map<string, TableColumnMeta>
): string {
  if (!Array.isArray(filters) || filters.length === 0) return "";
  const isPg = engine === "postgres";
  const lit = isPg ? sqlLiteral : mysqlLiteral;
  const quoteCol = (c: string) => (isPg ? `"${c}"` : `\`${c}\``);
  const clauses: string[] = [];

  for (const f of filters) {
    if (!f || !f.column || !f.operator) continue;
    const colName = assertSafeIdentifier(f.column, "Coluna de filtro");
    const colRef = quoteCol(colName);
    const textRef = isPg ? `${colRef}::text` : `CAST(${colRef} AS CHAR)`;
    const meta = metaByName.get(colName);
    const val = f.value ?? "";

    switch (f.operator) {
      case "is_null":
        clauses.push(`${colRef} IS NULL`);
        break;
      case "is_not_null":
        clauses.push(`${colRef} IS NOT NULL`);
        break;
      case "eq":
        clauses.push(`${colRef} = ${lit(coerceFilterScalar(val, meta))}`);
        break;
      case "neq":
        clauses.push(`${colRef} <> ${lit(coerceFilterScalar(val, meta))}`);
        break;
      case "gt":
        clauses.push(`${colRef} > ${lit(coerceFilterScalar(val, meta))}`);
        break;
      case "gte":
        clauses.push(`${colRef} >= ${lit(coerceFilterScalar(val, meta))}`);
        break;
      case "lt":
        clauses.push(`${colRef} < ${lit(coerceFilterScalar(val, meta))}`);
        break;
      case "lte":
        clauses.push(`${colRef} <= ${lit(coerceFilterScalar(val, meta))}`);
        break;
      case "contains":
        clauses.push(
          isPg
            ? `${textRef} ILIKE ${lit(`%${val}%`)}`
            : `${textRef} LIKE ${lit(`%${val}%`)}`
        );
        break;
      case "not_contains":
        clauses.push(
          isPg
            ? `${textRef} NOT ILIKE ${lit(`%${val}%`)}`
            : `${textRef} NOT LIKE ${lit(`%${val}%`)}`
        );
        break;
      case "starts_with":
        clauses.push(
          isPg
            ? `${textRef} ILIKE ${lit(`${val}%`)}`
            : `${textRef} LIKE ${lit(`${val}%`)}`
        );
        break;
      case "ends_with":
        clauses.push(
          isPg
            ? `${textRef} ILIKE ${lit(`%${val}`)}`
            : `${textRef} LIKE ${lit(`%${val}`)}`
        );
        break;
      case "in":
      case "not_in": {
        const items = parseFilterList(val, meta);
        if (items.length === 0) continue;
        const listSql = items.map((v) => lit(v)).join(", ");
        clauses.push(`${colRef} ${f.operator === "not_in" ? "NOT IN" : "IN"} (${listSql})`);
        break;
      }
      case "between": {
        const pair = splitBetweenPair(f.value, f.valueTo);
        if (!pair) {
          throw new RouteError(
            400,
            `Informe os dois limites para o filtro BETWEEN na coluna "${colName}".`
          );
        }
        clauses.push(
          `${colRef} BETWEEN ${lit(coerceFilterScalar(pair[0], meta))} AND ${lit(coerceFilterScalar(pair[1], meta))}`
        );
        break;
      }
    }
  }

  return clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
}

function buildMongoQueryObject(
  filters: TableBrowseFilter[] | undefined,
  metaByName: Map<string, TableColumnMeta>
): Record<string, unknown> {
  if (!Array.isArray(filters) || filters.length === 0) return {};
  const andList: Record<string, unknown>[] = [];

  for (const f of filters) {
    if (!f || !f.column || !f.operator) continue;
    const col = assertSafeIdentifier(f.column, "Campo de filtro");
    const meta = metaByName.get(col);
    const val = f.value ?? "";
    const scalar = coerceFilterScalar(val, meta);

    switch (f.operator) {
      case "is_null":
        andList.push({ [col]: null });
        break;
      case "is_not_null":
        andList.push({ [col]: { $ne: null } });
        break;
      case "eq":
        andList.push({ [col]: scalar });
        break;
      case "neq":
        andList.push({ [col]: { $ne: scalar } });
        break;
      case "gt":
        andList.push({ [col]: { $gt: scalar } });
        break;
      case "gte":
        andList.push({ [col]: { $gte: scalar } });
        break;
      case "lt":
        andList.push({ [col]: { $lt: scalar } });
        break;
      case "lte":
        andList.push({ [col]: { $lte: scalar } });
        break;
      case "contains":
        andList.push({ [col]: { $regex: val, $options: "i" } });
        break;
      case "not_contains":
        andList.push({ [col]: { $not: { $regex: val, $options: "i" } } });
        break;
      case "starts_with":
        andList.push({ [col]: { $regex: `^${val}`, $options: "i" } });
        break;
      case "ends_with":
        andList.push({ [col]: { $regex: `${val}$`, $options: "i" } });
        break;
      case "in": {
        const items = parseFilterList(val, meta);
        if (items.length > 0) andList.push({ [col]: { $in: items } });
        break;
      }
      case "not_in": {
        const items = parseFilterList(val, meta);
        if (items.length > 0) andList.push({ [col]: { $nin: items } });
        break;
      }
      case "between": {
        const pair = splitBetweenPair(f.value, f.valueTo);
        if (pair) {
          andList.push({
            [col]: {
              $gte: coerceFilterScalar(pair[0], meta),
              $lte: coerceFilterScalar(pair[1], meta),
            },
          });
        }
        break;
      }
    }
  }

  if (andList.length === 0) return {};
  if (andList.length === 1) return andList[0];
  return { $and: andList };
}

export async function browseDatabaseTable(
  rawWorkspaceId: string,
  rawEngine: string,
  rawDatabase: string,
  rawTable: string,
  rawOptions: number | TableBrowseOptions = 50
): Promise<TableBrowseResult> {
  const options: TableBrowseOptions =
    typeof rawOptions === "number" ? { limit: rawOptions } : rawOptions || {};
  const config = await getRunningServiceConfig(rawWorkspaceId, rawEngine);
  const rawLimit = options.limit ?? 50;
  const limit = Math.min(200, Math.max(1, Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 50));

  if (config.engine === "redis") {
    const dbIdx = parseRedisDbIndex(rawDatabase);
    const key = (rawTable || "").trim();
    if (!key) {
      throw new RouteError(400, "Informe a chave Redis.");
    }

    const [typeRes, ttlRes] = await Promise.all([
      execInContainer(config.containerName, [
        "redis-cli",
        "-a",
        config.password,
        "--no-auth-warning",
        "-n",
        String(dbIdx),
        "TYPE",
        key,
      ]),
      execInContainer(config.containerName, [
        "redis-cli",
        "-a",
        config.password,
        "--no-auth-warning",
        "-n",
        String(dbIdx),
        "TTL",
        key,
      ]),
    ]);

    const keyType = typeRes.stdout.trim();
    let valStr = "";
    if (keyType === "string") {
      const r = await execInContainer(config.containerName, [
        "redis-cli",
        "-a",
        config.password,
        "--no-auth-warning",
        "-n",
        String(dbIdx),
        "GET",
        key,
      ]);
      valStr = r.stdout.replace(/\n$/, "");
    } else if (keyType === "hash") {
      const r = await execInContainer(config.containerName, [
        "redis-cli",
        "-a",
        config.password,
        "--no-auth-warning",
        "-n",
        String(dbIdx),
        "HGETALL",
        key,
      ]);
      valStr = r.stdout.trim();
    } else if (keyType === "list") {
      const r = await execInContainer(config.containerName, [
        "redis-cli",
        "-a",
        config.password,
        "--no-auth-warning",
        "-n",
        String(dbIdx),
        "LRANGE",
        key,
        "0",
        String(limit - 1),
      ]);
      valStr = r.stdout.trim();
    } else if (keyType === "set") {
      const r = await execInContainer(config.containerName, [
        "redis-cli",
        "-a",
        config.password,
        "--no-auth-warning",
        "-n",
        String(dbIdx),
        "SMEMBERS",
        key,
      ]);
      valStr = r.stdout.trim();
    }

    return {
      database: `db${dbIdx}`,
      table: key,
      columns: ["key", "type", "ttl", "value"],
      allColumns: ["key", "type", "ttl", "value"],
      columnMeta: [
        { name: "key", rawType: "string", inputKind: "string", nullable: false, defaultValue: null, isPrimaryKey: true, isUnique: true, isAutoIncrement: false },
        { name: "type", rawType: "string", inputKind: "string", nullable: false, defaultValue: null, isPrimaryKey: false, isUnique: false, isAutoIncrement: false },
        { name: "ttl", rawType: "integer", inputKind: "number", nullable: false, defaultValue: null, isPrimaryKey: false, isUnique: false, isAutoIncrement: false },
        { name: "value", rawType: "text", inputKind: "text", nullable: true, defaultValue: null, isPrimaryKey: false, isUnique: false, isAutoIncrement: false },
      ],
      primaryKey: "key",
      rows:
        keyType && keyType !== "none"
          ? [{ key, type: keyType, ttl: Number(ttlRes.stdout.trim()), value: valStr }]
          : [],
    };
  }

  const database = assertSafeIdentifier(rawDatabase, "Nome do banco");
  const table = assertSafeIdentifier(rawTable, "Nome da tabela/collection");
  const { inspectTableColumnsForConfig } = await import("./databaseManager");

  if (config.engine === "postgres") {
    const columnMeta = await inspectTableColumnsForConfig(config, database, table);
    const allColumns = columnMeta.map((c) => c.name);
    const metaByName = new Map(columnMeta.map((c) => [c.name, c]));
    const pkCol = columnMeta.find((c) => c.isPrimaryKey);
    const primaryKey = pkCol ? pkCol.name : allColumns[0] || null;

    const requestedCols =
      Array.isArray(options.columns) && options.columns.length > 0
        ? options.columns.filter((c) => metaByName.has(c))
        : allColumns;
    const selectedColumns = requestedCols.length > 0 ? requestedCols : allColumns;

    const selectSql =
      selectedColumns.length > 0
        ? selectedColumns.map((c) => `"${assertSafeIdentifier(c, "Coluna")}"`).join(", ")
        : "*";
    const whereSql = buildSqlWhereClause("postgres", options.filters, metaByName);
    const orderSql =
      options.orderBy && metaByName.has(options.orderBy)
        ? ` ORDER BY "${assertSafeIdentifier(options.orderBy, "Coluna de ordenação")}" ${
            options.orderDir === "desc" ? "DESC" : "ASC"
          }`
        : "";

    const rowRes = await execInContainer(
      config.containerName,
      [
        "psql",
        "-U",
        config.username,
        "-d",
        database,
        "-t",
        "-A",
        "-c",
        `SELECT COALESCE(json_agg(t), '[]'::json) FROM (SELECT ${selectSql} FROM "${table}"${whereSql}${orderSql} LIMIT ${limit}) t;`,
      ],
      [`PGPASSWORD=${config.password}`]
    );

    if (rowRes.exitCode !== 0) {
      throw new RouteError(400, rowRes.stderr.trim() || "Erro ao ler tabela PostgreSQL.");
    }

    const rows = JSON.parse(rowRes.stdout.trim() || "[]");

    return {
      database,
      table,
      columns: selectedColumns,
      allColumns,
      columnMeta,
      primaryKey,
      rows: Array.isArray(rows) ? rows : [],
    };
  }

  if (config.engine === "mysql" || config.engine === "mariadb") {
    const cli = config.engine === "mariadb" ? "mariadb" : "mysql";
    const columnMeta = await inspectTableColumnsForConfig(config, database, table);
    const allColumns = columnMeta.map((c) => c.name);
    const metaByName = new Map(columnMeta.map((c) => [c.name, c]));
    const pkCol = columnMeta.find((c) => c.isPrimaryKey);
    const primaryKey = pkCol ? pkCol.name : null;

    if (allColumns.length === 0) {
      return { database, table, columns: [], allColumns: [], columnMeta: [], primaryKey: null, rows: [] };
    }

    const requestedCols =
      Array.isArray(options.columns) && options.columns.length > 0
        ? options.columns.filter((c) => metaByName.has(c))
        : allColumns;
    const selectedColumns = requestedCols.length > 0 ? requestedCols : allColumns;

    const whereSql = buildSqlWhereClause(config.engine, options.filters, metaByName);
    const orderSql =
      options.orderBy && metaByName.has(options.orderBy)
        ? ` ORDER BY \`${assertSafeIdentifier(options.orderBy, "Coluna de ordenação")}\` ${
            options.orderDir === "desc" ? "DESC" : "ASC"
          }`
        : "";

    const jsonPairs = selectedColumns.map((c) => `${mysqlLiteral(c)}, \`${c}\``).join(", ");
    const rowRes = await execInContainer(config.containerName, [
      cli,
      "-u",
      "root",
      `-p${config.password}`,
      "-D",
      database,
      "-N",
      "-B",
      "-e",
      `SELECT JSON_OBJECT(${jsonPairs}) FROM \`${table}\`${whereSql}${orderSql} LIMIT ${limit};`,
    ]);

    if (rowRes.exitCode !== 0) {
      throw new RouteError(400, rowRes.stderr.trim() || "Erro ao consultar registros.");
    }

    const rows: Record<string, any>[] = [];
    for (const line of rowRes.stdout.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        rows.push(JSON.parse(trimmed));
      } catch {
        // Ignora linha não-JSON
      }
    }

    return {
      database,
      table,
      columns: selectedColumns,
      allColumns,
      columnMeta,
      primaryKey: primaryKey || allColumns[0] || null,
      rows,
    };
  }

  if (config.engine === "mongodb") {
    const queryObj = buildMongoQueryObject(options.filters, new Map());
    const projObj: Record<string, number> = {};
    if (Array.isArray(options.columns) && options.columns.length > 0) {
      for (const c of options.columns) {
        projObj[assertSafeIdentifier(c, "Campo")] = 1;
      }
    }
    const sortObj: Record<string, number> | null = options.orderBy
      ? { [assertSafeIdentifier(options.orderBy, "Campo de ordenação")]: options.orderDir === "desc" ? -1 : 1 }
      : null;

    let cursorExpr = `db.getCollection(${JSON.stringify(table)}).find(${JSON.stringify(queryObj)}${
      Object.keys(projObj).length > 0 ? `, ${JSON.stringify(projObj)}` : ""
    })`;
    if (sortObj) {
      cursorExpr += `.sort(${JSON.stringify(sortObj)})`;
    }
    const script = `JSON.stringify(${cursorExpr}.limit(${limit}).toArray())`;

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
      throw new RouteError(400, res.stderr.trim() || "Erro ao ler collection MongoDB.");
    }
    const rows: Record<string, any>[] = JSON.parse(res.stdout.trim() || "[]");
    const colSet = new Set<string>();
    for (const r of rows) {
      if (r && typeof r === "object") {
        for (const k of Object.keys(r)) colSet.add(k);
      }
    }
    const allColumns = Array.from(colSet);
    if (allColumns.includes("_id")) {
      allColumns.splice(allColumns.indexOf("_id"), 1);
      allColumns.unshift("_id");
    }
    const columnMeta = await inspectTableColumnsForConfig(config, database, table, rows);
    const selectedColumns =
      Array.isArray(options.columns) && options.columns.length > 0
        ? options.columns
        : allColumns.length > 0
          ? allColumns
          : ["_id"];

    return {
      database,
      table,
      columns: selectedColumns,
      allColumns: allColumns.length > 0 ? allColumns : ["_id"],
      columnMeta,
      primaryKey: "_id",
      rows,
    };
  }

  return { database, table, columns: [], allColumns: [], columnMeta: [], primaryKey: null, rows: [] };
}

export interface ExecuteDatabaseOperationInput {
  action: "query" | "explain_query" | "analyze_query" | "insert" | "update" | "delete";
  database: string;
  table?: string;
  query?: string;
  values?: Record<string, unknown>;
  where?: Record<string, unknown>;
}

function buildMongoFilterExpr(where: Record<string, unknown>): string {
  const entries = Object.entries(where);
  if (entries.length === 0) {
    throw new RouteError(400, "Condição de filtro (where) obrigatória para esta operação.");
  }
  const parts = entries.map(([k, v]) => {
    if (k === "_id" && typeof v === "string" && /^[0-9a-f]{24}$/i.test(v)) {
      return `${JSON.stringify(k)}: ObjectId(${JSON.stringify(v)})`;
    }
    return `${JSON.stringify(k)}: ${JSON.stringify(v)}`;
  });
  return `{ ${parts.join(", ")} }`;
}

export async function executeDatabaseOperation(
  rawWorkspaceId: string,
  rawEngine: string,
  input: ExecuteDatabaseOperationInput
): Promise<QueryExecutionResult> {
  const config = await getRunningServiceConfig(rawWorkspaceId, rawEngine);

  if (input.action === "explain_query" || input.action === "analyze_query") {
    const { runQueryExplanation } = await import("./databaseManager");
    return await runQueryExplanation(
      config,
      input.database,
      input.query || "",
      input.action === "analyze_query" ? "analyze" : "explain"
    );
  }

  // ========================
  // REDIS
  // ========================
  if (config.engine === "redis") {
    const dbIdx = parseRedisDbIndex(input.database || "db0");

    if (input.action === "insert" || input.action === "update") {
      const key = String(input.values?.key || input.table || "").trim();
      const value = String(input.values?.value ?? "");
      if (!key) throw new RouteError(400, "Informe a chave (key) para salvar no Redis.");
      const res = await execInContainer(config.containerName, [
        "redis-cli",
        "-a",
        config.password,
        "--no-auth-warning",
        "-n",
        String(dbIdx),
        "SET",
        key,
        value,
      ]);
      if (res.exitCode !== 0) throw new RouteError(400, res.stderr.trim() || "Erro no SET Redis.");
      return { ok: true, columns: [], rows: [], output: res.stdout.trim() || "OK" };
    }

    if (input.action === "delete") {
      const key = String(input.where?.key || input.table || "").trim();
      if (!key) throw new RouteError(400, "Informe a chave (key) para remover do Redis.");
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
      if (res.exitCode !== 0) throw new RouteError(400, res.stderr.trim() || "Erro no DEL Redis.");
      return { ok: true, columns: [], rows: [], output: `Removidas: ${res.stdout.trim()}` };
    }

    const rawCmd = (input.query || "").trim();
    if (!rawCmd) throw new RouteError(400, "Informe um comando Redis.");
    const tokens = rawCmd.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || [];
    const cleanedTokens = tokens.map((t) =>
      (t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))
        ? t.slice(1, -1)
        : t
    );
    const res = await execInContainer(config.containerName, [
      "redis-cli",
      "-a",
      config.password,
      "--no-auth-warning",
      "-n",
      String(dbIdx),
      ...cleanedTokens,
    ]);
    if (res.exitCode !== 0) {
      throw new RouteError(400, res.stderr.trim() || "Erro ao executar comando Redis.");
    }
    return { ok: true, columns: [], rows: [], output: res.stdout.trim() || "(vazio)" };
  }

  const database = assertSafeIdentifier(input.database, "Nome do banco");

  // ========================
  // POSTGRESQL
  // ========================
  if (config.engine === "postgres") {
    let sql = "";
    if (input.action === "query") {
      sql = (input.query || "").trim();
      if (!sql) throw new RouteError(400, "Informe a consulta SQL.");
    } else {
      const table = assertSafeIdentifier(input.table || "", "Nome da tabela");
      if (input.action === "insert") {
        const vals = input.values || {};
        const cols = Object.keys(vals);
        if (cols.length === 0) throw new RouteError(400, "Informe os campos para inserir.");
        const safeCols = cols.map((c) => `"${assertSafeIdentifier(c, "Coluna")}"`).join(", ");
        const safeVals = cols.map((c) => sqlLiteral(vals[c])).join(", ");
        sql = `INSERT INTO "${table}" (${safeCols}) VALUES (${safeVals});`;
      } else if (input.action === "update") {
        const vals = input.values || {};
        const where = input.where || {};
        const setCols = Object.keys(vals);
        const whereCols = Object.keys(where);
        if (setCols.length === 0) throw new RouteError(400, "Informe os campos para atualizar.");
        if (whereCols.length === 0) throw new RouteError(400, "Filtro WHERE obrigatório para UPDATE.");
        const setClause = setCols
          .map((c) => `"${assertSafeIdentifier(c, "Coluna")}" = ${sqlLiteral(vals[c])}`)
          .join(", ");
        const whereClause = whereCols
          .map((c) => {
            const col = `"${assertSafeIdentifier(c, "Coluna")}"`;
            return where[c] === null ? `${col} IS NULL` : `${col} = ${sqlLiteral(where[c])}`;
          })
          .join(" AND ");
        sql = `UPDATE "${table}" SET ${setClause} WHERE ${whereClause};`;
      } else if (input.action === "delete") {
        const where = input.where || {};
        const whereCols = Object.keys(where);
        if (whereCols.length === 0) throw new RouteError(400, "Filtro WHERE obrigatório para DELETE.");
        const whereClause = whereCols
          .map((c) => {
            const col = `"${assertSafeIdentifier(c, "Coluna")}"`;
            return where[c] === null ? `${col} IS NULL` : `${col} = ${sqlLiteral(where[c])}`;
          })
          .join(" AND ");
        sql = `DELETE FROM "${table}" WHERE ${whereClause};`;
      }
    }

    const res = await execInContainer(
      config.containerName,
      ["psql", "-U", config.username, "-d", database, "-v", "ON_ERROR_STOP=1", "-c", sql],
      [`PGPASSWORD=${config.password}`]
    );

    if (res.exitCode !== 0) {
      throw new RouteError(400, res.stderr.trim() || res.stdout.trim() || "Erro na consulta PostgreSQL.");
    }

    return {
      ok: true,
      columns: [],
      rows: [],
      output: (res.stdout || res.stderr || "OK").trim(),
    };
  }

  // ========================
  // MYSQL / MARIADB
  // ========================
  if (config.engine === "mysql" || config.engine === "mariadb") {
    const cli = config.engine === "mariadb" ? "mariadb" : "mysql";
    let sql = "";

    if (input.action === "query") {
      sql = (input.query || "").trim();
      if (!sql) throw new RouteError(400, "Informe a consulta SQL.");
    } else {
      const table = assertSafeIdentifier(input.table || "", "Nome da tabela");
      if (input.action === "insert") {
        const vals = input.values || {};
        const cols = Object.keys(vals);
        if (cols.length === 0) throw new RouteError(400, "Informe os campos para inserir.");
        const safeCols = cols.map((c) => `\`${assertSafeIdentifier(c, "Coluna")}\``).join(", ");
        const safeVals = cols.map((c) => mysqlLiteral(vals[c])).join(", ");
        sql = `INSERT INTO \`${table}\` (${safeCols}) VALUES (${safeVals});`;
      } else if (input.action === "update") {
        const vals = input.values || {};
        const where = input.where || {};
        const setCols = Object.keys(vals);
        const whereCols = Object.keys(where);
        if (setCols.length === 0) throw new RouteError(400, "Informe os campos para atualizar.");
        if (whereCols.length === 0) throw new RouteError(400, "Filtro WHERE obrigatório para UPDATE.");
        const setClause = setCols
          .map((c) => `\`${assertSafeIdentifier(c, "Coluna")}\` = ${mysqlLiteral(vals[c])}`)
          .join(", ");
        const whereClause = whereCols
          .map((c) => {
            const col = `\`${assertSafeIdentifier(c, "Coluna")}\``;
            return where[c] === null ? `${col} IS NULL` : `${col} = ${mysqlLiteral(where[c])}`;
          })
          .join(" AND ");
        sql = `UPDATE \`${table}\` SET ${setClause} WHERE ${whereClause};`;
      } else if (input.action === "delete") {
        const where = input.where || {};
        const whereCols = Object.keys(where);
        if (whereCols.length === 0) throw new RouteError(400, "Filtro WHERE obrigatório para DELETE.");
        const whereClause = whereCols
          .map((c) => {
            const col = `\`${assertSafeIdentifier(c, "Coluna")}\``;
            return where[c] === null ? `${col} IS NULL` : `${col} = ${mysqlLiteral(where[c])}`;
          })
          .join(" AND ");
        sql = `DELETE FROM \`${table}\` WHERE ${whereClause};`;
      }
    }

    const res = await execInContainer(config.containerName, [
      cli,
      "-u",
      "root",
      `-p${config.password}`,
      "-D",
      database,
      "-t",
      "-e",
      sql,
    ]);

    if (res.exitCode !== 0) {
      throw new RouteError(400, res.stderr.trim() || res.stdout.trim() || "Erro na consulta SQL.");
    }

    return {
      ok: true,
      columns: [],
      rows: [],
      output: (res.stdout || "OK").trim(),
    };
  }

  // ========================
  // MONGODB
  // ========================
  if (config.engine === "mongodb") {
    let script = "";

    if (input.action === "query") {
      script = (input.query || "").trim();
      if (!script) throw new RouteError(400, "Informe o comando MongoDB.");
    } else {
      const collection = assertSafeIdentifier(input.table || "", "Nome da collection");
      if (input.action === "insert") {
        const doc = input.values || {};
        script = `JSON.stringify(db.getCollection(${JSON.stringify(collection)}).insertOne(${JSON.stringify(doc)}))`;
      } else if (input.action === "update") {
        const filter = buildMongoFilterExpr(input.where || {});
        const updateValues: Record<string, unknown> = { ...(input.values || {}) };
        delete updateValues._id;
        script = `JSON.stringify(db.getCollection(${JSON.stringify(collection)}).updateOne(${filter}, { $set: ${JSON.stringify(updateValues)} }))`;
      } else if (input.action === "delete") {
        const filter = buildMongoFilterExpr(input.where || {});
        script = `JSON.stringify(db.getCollection(${JSON.stringify(collection)}).deleteOne(${filter}))`;
      }
    }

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
      throw new RouteError(400, res.stderr.trim() || res.stdout.trim() || "Erro na operação MongoDB.");
    }

    return {
      ok: true,
      columns: [],
      rows: [],
      output: (res.stdout || "OK").trim(),
    };
  }

  throw new RouteError(400, "Motor de banco de dados não suportado.");
}
