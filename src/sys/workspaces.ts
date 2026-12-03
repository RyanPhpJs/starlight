import { RouteError } from "@app/router";
import Docker from "dockerode";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { open, type RootDatabase } from "lmdb";
import { ROOT_DIR } from "./config";

export const DEFAULT_WORKSPACES_DIR = process.env.STARLIGHT_DATA_DIR
  ? path.join(process.env.STARLIGHT_DATA_DIR, "workspaces")
  : path.join(ROOT_DIR, "workspaces");
export const WORKSPACES_DB_PATH = path.join(ROOT_DIR, "db", "workspaces.lmdb");

export interface WorkspaceNetworkGroup {
  name: string;
  id: string;
  driver: string;
}

export interface WorkspaceRecord {
  id: string;
  name: string;
  description: string;
  path: string;
  networkGroup: WorkspaceNetworkGroup;
  createdAt: number;
  updatedAt: number;
}

export type WorkspaceServiceCategory = "database" | "app";
export type WorkspaceDatabaseEngine =
  | "postgres"
  | "mysql"
  | "mariadb"
  | "mongodb"
  | "redis";

export interface WorkspaceServiceItem {
  id: string;
  containerId: string;
  name: string;
  image: string;
  state: string;
  status: string;
  ipv4: string;
  ports: string[];
  category: WorkspaceServiceCategory;
  databaseEngine: WorkspaceDatabaseEngine | null;
}

export interface WorkspaceDetails extends WorkspaceRecord {
  directoryExists: boolean;
  networkActive: boolean;
  connectedContainers: { id: string; name: string; ipv4: string }[];
  services: WorkspaceServiceItem[];
}

export interface CreateWorkspaceInput {
  name: string;
  description?: string;
}

export interface UpdateWorkspaceInput {
  name?: string;
  description?: string;
}

const WORKSPACE_ID_REGEX = /^[0-9a-f]{32}$/i;

export function resolveDockerSocketPath(): string {
  const envSocket = process.env.DOCKER_SOCKET?.trim();
  if (envSocket) return envSocket;

  const dockerHost = process.env.DOCKER_HOST?.trim();
  if (dockerHost && dockerHost.startsWith("unix://")) {
    const parsed = dockerHost.slice("unix://".length).trim();
    if (parsed) return parsed;
  }

  const xdgDir = process.env.XDG_RUNTIME_DIR?.trim();
  if (xdgDir) {
    const rootlessSock = path.join(xdgDir, "docker.sock");
    if (fs.existsSync(rootlessSock)) return rootlessSock;
  }

  if (typeof process.getuid === "function") {
    const uidSock = `/run/user/${process.getuid()}/docker.sock`;
    if (fs.existsSync(uidSock)) return uidSock;
  }

  return "/var/run/docker.sock";
}

export const DOCKER_SOCKET_PATH = resolveDockerSocketPath();

export const docker = new Docker({
  socketPath: DOCKER_SOCKET_PATH,
});

/**
 * Conecta o container `traefik` à rede do workspace quando o Traefik roda em modo bridge
 * (ex.: Docker Rootless com `-p 80:80 -p 443:443`). Ignora silenciosamente se o Traefik
 * estiver em `--network host`, não existir ou já estiver conectado.
 */
export async function ensureTraefikConnectedToNetwork(networkName: string): Promise<void> {
  if (!networkName) return;
  try {
    const info = await docker.getContainer("traefik").inspect();
    if (info?.HostConfig?.NetworkMode === "host") return;
    const nets = info?.NetworkSettings?.Networks || {};
    if (Object.prototype.hasOwnProperty.call(nets, networkName)) return;
    await docker.getNetwork(networkName).connect({ Container: "traefik" });
  } catch {
    // Traefik ausente, em network host ou já conectado
  }
}

export function getWorkspacesBaseDir(): string {
  const configured = process.env.WORKSPACE_DIR?.trim();
  return configured && configured.length > 0 ? path.resolve(configured) : DEFAULT_WORKSPACES_DIR;
}

/**
 * Gera UUID v7 (RFC 9562) sem os caracteres "-".
 * Resultado: 32 caracteres hexadecimais ordenáveis por tempo.
 */
export function generateUuidV7Compact(): string {
  const bytes = crypto.randomBytes(16);
  const nowMs = BigInt(Date.now());

  bytes[0] = Number((nowMs >> 40n) & 0xffn);
  bytes[1] = Number((nowMs >> 32n) & 0xffn);
  bytes[2] = Number((nowMs >> 24n) & 0xffn);
  bytes[3] = Number((nowMs >> 16n) & 0xffn);
  bytes[4] = Number((nowMs >> 8n) & 0xffn);
  bytes[5] = Number(nowMs & 0xffn);

  // Version 7 (0111)
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  // Variant RFC 4122/9562 (10xx)
  bytes[8] = (bytes[8] & 0x3f) | 0x80;

  return bytes.toString("hex");
}

export function assertValidWorkspaceId(id: string): string {
  const normalized = (id || "").trim().toLowerCase();
  if (!WORKSPACE_ID_REGEX.test(normalized)) {
    throw new RouteError(400, "ID de workspace inválido.");
  }
  return normalized;
}

let dbInstance: RootDatabase<WorkspaceRecord, string> | null = null;

function getDb(): RootDatabase<WorkspaceRecord, string> {
  if (dbInstance) return dbInstance;

  fs.mkdirSync(path.dirname(WORKSPACES_DB_PATH), { recursive: true });
  dbInstance = open<WorkspaceRecord, string>({
    path: WORKSPACES_DB_PATH,
    compression: true,
  });
  return dbInstance;
}

async function createDockerNetwork(workspaceId: string, networkName: string): Promise<string> {
  try {
    const network = await docker.createNetwork({
      Name: networkName,
      Driver: "bridge",
      CheckDuplicate: true,
      Labels: {
        "starlight.managed": "true",
        "starlight.workspace": workspaceId,
      },
    });
    if (!network || !network.id) {
      throw new Error("Docker não retornou o ID da rede criada.");
    }
    await ensureTraefikConnectedToNetwork(networkName);
    return network.id;
  } catch (err: any) {
    const reason = err?.json?.message || err?.reason || err?.message || "erro desconhecido";
    throw new RouteError(
      500,
      `Falha ao criar network group Docker (${networkName}): ${reason}`
    );
  }
}

async function inspectDockerNetwork(
  networkNameOrId: string
): Promise<{ active: boolean; containers: { id: string; name: string; ipv4: string }[] }> {
  try {
    const info = await docker.getNetwork(networkNameOrId).inspect();
    const containersObj =
      info && typeof info.Containers === "object" && info.Containers ? info.Containers : {};
    const containers: { id: string; name: string; ipv4: string }[] = [];

    for (const [containerId, details] of Object.entries<any>(containersObj)) {
      const cName = typeof details?.Name === "string" ? details.Name : containerId.slice(0, 12);
      if (cName === "traefik") continue;
      containers.push({
        id: containerId.slice(0, 12),
        name: cName,
        ipv4: typeof details?.IPv4Address === "string" ? details.IPv4Address : "",
      });
    }

    return { active: true, containers };
  } catch {
    return { active: false, containers: [] };
  }
}

async function removeDockerNetwork(networkNameOrId: string): Promise<void> {
  // Desconecta o Traefik (se conectado em modo Rootless/bridge) antes de remover a rede
  await docker
    .getNetwork(networkNameOrId)
    .disconnect({ Container: "traefik", Force: true })
    .catch(() => {});

  try {
    await docker.getNetwork(networkNameOrId).remove();
  } catch (err: any) {
    const statusCode = err?.statusCode;
    const message = String(err?.json?.message || err?.message || "");
    if (statusCode === 404 || /no such network|not found/i.test(message)) {
      return;
    }
    if (statusCode === 403 || statusCode === 409 || /active endpoints/i.test(message)) {
      throw new RouteError(
        409,
        `Não é possível remover o workspace enquanto houver containers conectados à rede ${networkNameOrId}.`
      );
    }
    throw new RouteError(
      500,
      `Falha ao remover network group Docker (${networkNameOrId}): ${message || "erro desconhecido"}`
    );
  }
}

export function listWorkspaces(): WorkspaceRecord[] {
  const db = getDb();
  const items: WorkspaceRecord[] = [];
  for (const { value } of db.getRange()) {
    if (value && typeof value.id === "string") {
      items.push(value);
    }
  }
  items.sort((a, b) => b.createdAt - a.createdAt);
  return items;
}

export function getWorkspaceRecordFast(rawId: string): WorkspaceRecord {
  const id = assertValidWorkspaceId(rawId);
  const record = getDb().get(id);
  if (!record) {
    throw new RouteError(404, "Workspace não encontrado.");
  }
  return record;
}

export function getWorkspaceLspDir(rawId: string): string {
  const envLspDir = process.env.IDE_WORKSPACE_LSP_DIR?.trim();
  if (envLspDir) {
    return envLspDir;
  }
  const record = getWorkspaceRecordFast(rawId);
  return path.join(record.path, "lsp");
}

function detectDatabaseEngine(image: string): WorkspaceDatabaseEngine | null {
  const cleaned = (image || "").trim().toLowerCase();
  if (!cleaned) return null;

  let repoPart = cleaned;
  const lastColon = cleaned.lastIndexOf(":");
  const lastSlash = cleaned.lastIndexOf("/");
  if (lastColon > lastSlash) {
    repoPart = cleaned.slice(0, lastColon);
  }
  const segments = repoPart.split("/").filter(Boolean);
  const baseName = segments[segments.length - 1] || "";

  if (baseName === "postgres" || baseName === "postgresql" || baseName === "postgis") {
    return "postgres";
  }
  if (baseName === "mysql") return "mysql";
  if (baseName === "mariadb") return "mariadb";
  if (baseName === "mongo" || baseName === "mongodb") return "mongodb";
  if (baseName === "redis") return "redis";
  return null;
}

async function listWorkspaceServices(
  workspaceId: string,
  networkName: string
): Promise<WorkspaceServiceItem[]> {
  try {
    const containers = await docker.listContainers({ all: true });
    const services: WorkspaceServiceItem[] = [];

    for (const c of containers) {
      // Containers auxiliares (IDE, terminal, git-runner) e Traefik não são serviços do workspace
      const role = c.Labels?.["starlight.role"];
      if (role === "ide-terminal" || role === "ide-server" || role === "git-runner") continue;
      const rawName = Array.isArray(c.Names) && c.Names[0] ? c.Names[0] : c.Id.slice(0, 12);
      const cleanName = rawName.replace(/^\/+/, "");
      if (cleanName === "traefik") continue;

      const networks = c.NetworkSettings?.Networks || {};
      const networkEntry = networks[networkName];
      const hasWorkspaceLabel = c.Labels?.["starlight.workspace"] === workspaceId;

      if (!networkEntry && !hasWorkspaceLabel) continue;

      const image = typeof c.Image === "string" ? c.Image : "";
      const dbEngine = detectDatabaseEngine(image);
      const labelCategory = c.Labels?.["starlight.category"];
      const category: WorkspaceServiceCategory =
        labelCategory === "database" || dbEngine !== null ? "database" : "app";

      const ports: string[] = [];
      if (Array.isArray(c.Ports)) {
        for (const p of c.Ports) {
          if (p.PublicPort) {
            ports.push(`${p.PublicPort}->${p.PrivatePort}/${p.Type || "tcp"}`);
          } else if (p.PrivatePort) {
            ports.push(`${p.PrivatePort}/${p.Type || "tcp"}`);
          }
        }
      }

      const serviceId = c.Labels?.["starlight.service"] || c.Id.slice(0, 12);

      services.push({
        id: serviceId,
        containerId: c.Id.slice(0, 12),
        name: cleanName,
        image,
        state: typeof c.State === "string" ? c.State : "unknown",
        status: typeof c.Status === "string" ? c.Status : "",
        ipv4: typeof networkEntry?.IPAddress === "string" ? networkEntry.IPAddress : "",
        ports,
        category,
        databaseEngine: dbEngine,
      });
    }

    services.sort((a, b) => a.name.localeCompare(b.name));
    return services;
  } catch {
    return [];
  }
}

async function mergeSavedAppServices(
  workspaceId: string,
  dockerServices: WorkspaceServiceItem[]
): Promise<WorkspaceServiceItem[]> {
  try {
    const { listAppServiceRecordsForWorkspace } = await import("./appServices");
    const savedRecords = listAppServiceRecordsForWorkspace(workspaceId);
    const byId = new Map<string, WorkspaceServiceItem>();

    const runningCountByService = new Map<string, number>();
    for (const s of dockerServices) {
      if (s.state === "running") {
        runningCountByService.set(s.id, (runningCountByService.get(s.id) || 0) + 1);
      }
      const prev = byId.get(s.id);
      if (!prev || (prev.state !== "running" && s.state === "running")) {
        byId.set(s.id, s);
      }
    }

    for (const rec of savedRecords) {
      const existing = byId.get(rec.id);
      const totalReplicas =
        typeof rec.replicas === "number" && rec.replicas > 1 ? rec.replicas : 1;
      if (existing) {
        existing.name = rec.name;
        if (totalReplicas > 1) {
          const up = runningCountByService.get(rec.id) || 0;
          existing.status = `${up}/${totalReplicas} réplicas`;
        }
      } else {
        byId.set(rec.id, {
          id: rec.id,
          containerId: rec.id.slice(0, 12),
          name: rec.name,
          image: rec.image,
          state: "stopped",
          status: "Desligado",
          ipv4: "",
          ports: (Array.isArray(rec.exportedPorts) ? rec.exportedPorts : []).map((p) =>
            p.hostPort > 0
              ? `${p.hostIp}:${p.hostPort}->${p.containerPort}/${p.protocol}`
              : `${p.containerPort}/${p.protocol}`
          ),
          category: "app",
          databaseEngine: null,
        });
      }
    }

    return Array.from(byId.values()).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return dockerServices;
  }
}

export async function getWorkspaceById(rawId: string): Promise<WorkspaceDetails> {
  const id = assertValidWorkspaceId(rawId);
  const db = getDb();
  const record = db.get(id);
  if (!record) {
    throw new RouteError(404, "Workspace não encontrado.");
  }

  const directoryExists = fs.existsSync(record.path);
  const [networkInfo, dockerServices] = await Promise.all([
    inspectDockerNetwork(record.networkGroup.name),
    listWorkspaceServices(id, record.networkGroup.name),
  ]);
  const services = await mergeSavedAppServices(id, dockerServices);

  return {
    ...record,
    directoryExists,
    networkActive: networkInfo.active,
    connectedContainers: networkInfo.containers,
    services,
  };
}

export async function createWorkspace(input: CreateWorkspaceInput): Promise<WorkspaceRecord> {
  const name = input.name.trim();
  const description = (input.description || "").trim();

  if (name.length < 2 || name.length > 80) {
    throw new RouteError(400, "O nome do workspace deve ter entre 2 e 80 caracteres.");
  }

  const id = generateUuidV7Compact();
  const baseDir = getWorkspacesBaseDir();
  const workspaceDir = path.join(baseDir, id);
  const networkName = `ws_${id}`;

  // 1. Cria a pasta do workspace em ENV.WORKSPACE_DIR/<id> e a subpasta lsp/
  try {
    await fsp.mkdir(path.join(workspaceDir, "lsp"), { recursive: true });
  } catch (err: any) {
    throw new RouteError(
      500,
      `Não foi possível criar a pasta do workspace em ${workspaceDir}: ${err?.message || "erro"}`
    );
  }

  // 2. Cria o network group Docker compartilhado pelo workspace via dockerode
  let networkId: string;
  try {
    networkId = await createDockerNetwork(id, networkName);
  } catch (err) {
    await fsp.rm(workspaceDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }

  const now = Date.now();
  const record: WorkspaceRecord = {
    id,
    name,
    description,
    path: workspaceDir,
    networkGroup: {
      name: networkName,
      id: networkId,
      driver: "bridge",
    },
    createdAt: now,
    updatedAt: now,
  };

  // 3. Salva no banco LMDB (db/workspaces.lmdb)
  try {
    const db = getDb();
    await db.put(id, record);
  } catch (err: any) {
    await removeDockerNetwork(networkName).catch(() => {});
    await fsp.rm(workspaceDir, { recursive: true, force: true }).catch(() => {});
    throw new RouteError(
      500,
      `Falha ao salvar workspace no banco LMDB: ${err?.message || "erro"}`
    );
  }

  return record;
}

export async function updateWorkspace(
  rawId: string,
  input: UpdateWorkspaceInput
): Promise<WorkspaceRecord> {
  const id = assertValidWorkspaceId(rawId);
  const db = getDb();
  const existing = db.get(id);
  if (!existing) {
    throw new RouteError(404, "Workspace não encontrado.");
  }

  const nextName = input.name !== undefined ? input.name.trim() : existing.name;
  const nextDescription =
    input.description !== undefined ? input.description.trim() : existing.description;

  if (nextName.length < 2 || nextName.length > 80) {
    throw new RouteError(400, "O nome do workspace deve ter entre 2 e 80 caracteres.");
  }

  const updated: WorkspaceRecord = {
    ...existing,
    name: nextName,
    description: nextDescription,
    updatedAt: Date.now(),
  };

  await db.put(id, updated);
  return updated;
}

export async function deleteWorkspace(rawId: string): Promise<{ id: string; deleted: true }> {
  const id = assertValidWorkspaceId(rawId);
  const db = getDb();
  const existing = db.get(id);
  if (!existing) {
    throw new RouteError(404, "Workspace não encontrado.");
  }

  // Remove primeiro o network group Docker (falha com 409 se houver containers conectados)
  await removeDockerNetwork(existing.networkGroup.name);

  // Remove a pasta do workspace (validando que o caminho termina com o id)
  if (existing.path && path.basename(existing.path) === id) {
    await fsp.rm(existing.path, { recursive: true, force: true });
  }

  await db.remove(id);
  return { id, deleted: true };
}
