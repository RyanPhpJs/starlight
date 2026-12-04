import { RouteError } from "@app/router";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { promisify } from "node:util";
import { open, type RootDatabase } from "lmdb";
import { ROOT_DIR } from "./config";
import {
  normalizeComparableRemoteUrl,
  runIsolatedGit,
  runIsolatedGitStatusBatch,
  runStagedGitClone,
  runStagedGitFetch,
  runStagedGitPull,
  runStagedGitPush,
  validateSafeGitRemoteUrl,
} from "./gitRunner";
import { getGlobalGitSettingsRaw } from "./globalSettings";
import {
  buildDockerGpuHostConfig,
  detectHostHardware,
  type HostHardwareInfo,
} from "./hostResources";
import { getShutdownAbortSignal, registerShutdownHook } from "./processManager";
import {
  ensureTraefikCloudflarePluginEnabled,
  ensureTraefikHttpTlsProviderEnabled,
  TRAEFIK_CF_PLUGIN_NAME,
} from "./traefikPlugin";
import {
  assertValidWorkspaceId,
  docker,
  ensureTraefikConnectedToNetwork,
  generateUuidV7Compact,
  getWorkspaceById,
  getWorkspaceRecordFast,
} from "./workspaces";
import {
  deliverWebhookToUrls,
  normalizeDiscordWebhookConfig,
  normalizeWebhookEvents,
  normalizeWebhookUrls,
  type AppServiceWebhook,
  type DiscordWebhookConfig,
  type WebhookDeliverySummary,
  type WebhookEventType,
} from "./webhooks";

export type {
  AppServiceWebhook,
  DiscordWebhookConfig,
  WebhookDeliverySummary,
  WebhookEventType,
};

const execFileAsync = promisify(execFile);

export const SERVICES_DB_PATH = path.join(ROOT_DIR, "db", "services.lmdb");
export const TRAEFIK_DYNAMIC_DIR = path.join(ROOT_DIR, "conf", "traefik", "dynamic");
export const DEFAULT_CONTAINER_WORKDIR = "/home/container";

export interface AppServiceEnvVar {
  key: string;
  value: string;
}

export interface AppServiceDomain {
  id: string;
  host: string;
  pathPrefix: string;
  https: boolean;
  certResolver: "" | "letsencrypt" | "custom";
  certificateId: string;
  targetPort: number;
  targetScheme: "http" | "https";
}

export type TraefikRuleType =
  | "rateLimit"
  | "ipAllowList"
  | "headers"
  | "stripPrefix"
  | "redirectScheme"
  | "basicAuth";

export interface TraefikMiddlewareRule {
  id: string;
  name: string;
  type: TraefikRuleType;
  enabled: boolean;
  config: Record<string, any>;
}

export interface AppServiceCertificate {
  id: string;
  domain: string;
  type: "self-signed" | "letsencrypt";
  certPath: string;
  keyPath: string;
  status: "active" | "pending" | "error";
  createdAt: number;
  expiresAt: number | null;
  note?: string;
}

export type CronJobType = "INPUT" | "CMD" | "URL";

export interface AppServiceCronJob {
  id: string;
  name: string;
  schedule: string;
  type: CronJobType;
  payload: string;
  httpMethod?: "GET" | "POST" | "PUT" | "DELETE";
  enabled: boolean;
  lastRunAt: number | null;
  lastStatus: "never" | "success" | "error";
  lastOutput: string;
  createdAt: number;
  updatedAt: number;
}

export interface AppServicePortMapping {
  id: string;
  containerPort: number;
  hostPort: number;
  hostIp: "0.0.0.0" | "127.0.0.1";
  protocol: "tcp" | "udp";
}

export interface AppServiceActivePort {
  containerPort: number;
  protocol: "tcp" | "udp";
  hostIp: string;
  hostPort: number;
}

export interface AppServiceResources {
  cpuLimit: number | null;
  cpuReservation: number | null;
  memoryLimitMb: number | null;
  memoryReservationMb: number | null;
  memorySwapMb: number | null;
  pidsLimit: number | null;
  shmSizeMb: number | null;
}

export interface AppServiceReplicaStatus {
  replicaId: number;
  containerName: string;
  containerId: string | null;
  exists: boolean;
  running: boolean;
  state: string;
  ipv4: string;
}

export type ServiceIdeType = "starlight" | "theia";

export function normalizeServiceIdeType(raw?: string | null): ServiceIdeType {
  return raw === "theia" ? "theia" : "starlight";
}

export interface AppServiceRecord {
  id: string;
  workspaceId: string;
  name: string;
  slug: string;
  containerName: string;
  workDir: string;
  containerWorkDir: string;
  image: string;
  command: string;
  internalPort?: number;
  replicas?: number;
  exportedPorts?: AppServicePortMapping[];
  resources?: AppServiceResources;
  gpuAccess?: boolean;
  ideType?: ServiceIdeType;
  env: AppServiceEnvVar[];
  domains: AppServiceDomain[];
  traefikRules: TraefikMiddlewareRule[];
  certificates: AppServiceCertificate[];
  cronJobs?: AppServiceCronJob[];
  webhooks?: AppServiceWebhook[];
  git: {
    remoteUrl: string;
    branch: string;
    tokenOnlyOnPush?: boolean;
  };
  createdAt: number;
  updatedAt: number;
}

export interface AppServiceDetails extends AppServiceRecord {
  replicas: number;
  runningReplicas: number;
  replicaStatuses: AppServiceReplicaStatus[];
  exportedPorts: AppServicePortMapping[];
  activePorts: AppServiceActivePort[];
  resources: AppServiceResources;
  gpuAccess: boolean;
  ideType: ServiceIdeType;
  hostHardware?: HostHardwareInfo;
  workspaceName: string;
  networkName: string;
  exists: boolean;
  running: boolean;
  state: string;
  containerId: string | null;
  ipv4: string;
  hostPort: number | null;
  traefikConfigPath: string;
  configOutdated: boolean;
}

export interface CreateAppServiceInput {
  name: string;
  image: string;
  command?: string;
  internalPort?: number;
  containerWorkDir?: string;
}

export interface UpdateAppServiceInput {
  name?: string;
  slug?: string;
  image?: string;
  command?: string;
  internalPort?: number;
  containerWorkDir?: string;
  replicas?: number;
  resources?: Partial<AppServiceResources>;
  gpuAccess?: boolean;
  ideType?: ServiceIdeType;
  exportedPorts?: Array<{
    id?: string;
    containerPort: number;
    hostPort?: number;
    hostIp?: "0.0.0.0" | "127.0.0.1";
    protocol?: "tcp" | "udp";
  }>;
  env?: AppServiceEnvVar[];
  domains?: AppServiceDomain[];
  traefikRules?: TraefikMiddlewareRule[];
  git?: {
    remoteUrl?: string;
    branch?: string;
  };
}

export interface GitStatusInfo {
  isRepo: boolean;
  branch: string;
  remoteUrl: string;
  savedRemoteUrl: string;
  remoteMismatch: boolean;
  tokenOnlyOnPush: boolean;
  hasGlobalToken: boolean;
  allowedTokenHost: string;
  changes: { code: string; file: string }[];
  commits: { hash: string; message: string; date: string }[];
  branches: string[];
}

const SERVICE_ID_REGEX = /^[0-9a-f]{32}$/i;

let dbInstance: RootDatabase<AppServiceRecord, string> | null = null;

function getDb(): RootDatabase<AppServiceRecord, string> {
  if (dbInstance) return dbInstance;
  fs.mkdirSync(path.dirname(SERVICES_DB_PATH), { recursive: true });
  dbInstance = open<AppServiceRecord, string>({
    path: SERVICES_DB_PATH,
    compression: true,
  });
  return dbInstance;
}

export function assertValidServiceId(rawId: string): string {
  const normalized = (rawId || "").trim().toLowerCase();
  if (!SERVICE_ID_REGEX.test(normalized)) {
    throw new RouteError(400, "ID de serviço inválido.");
  }
  return normalized;
}

function serviceDbKey(workspaceId: string, serviceId: string): string {
  return `${workspaceId}:${serviceId}`;
}

function slugifyName(name: string): string {
  const slug = name
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug || "app";
}

function splitShellCommand(cmd: string): string[] | undefined {
  const trimmed = (cmd || "").trim();
  if (!trimmed) return undefined;
  return ["sh", "-c", trimmed];
}

export function normalizeContainerWorkDir(rawDir?: string): string {
  const trimmed = (rawDir || "").trim();
  if (!trimmed) return DEFAULT_CONTAINER_WORKDIR;
  if (!trimmed.startsWith("/")) {
    throw new RouteError(
      400,
      "O workdir do container deve ser um caminho absoluto começando com '/' (ex.: /home/container)."
    );
  }
  const normalized = path.posix.normalize(trimmed).replace(/\/+$/, "") || "/";
  if (normalized === "/" || normalized.includes("\0")) {
    throw new RouteError(
      400,
      "O workdir do container não pode ser a raiz '/' (ex.: /home/container)."
    );
  }
  return normalized;
}

function traefikFilePath(serviceId: string): string {
  return path.join(TRAEFIK_DYNAMIC_DIR, `service_${serviceId}.yml`);
}

function normalizeExportedPorts(
  rawPorts:
    | Array<{
        id?: string;
        containerPort: number;
        hostPort?: number;
        hostIp?: "0.0.0.0" | "127.0.0.1";
        protocol?: "tcp" | "udp";
      }>
    | undefined
    | null,
  strict: boolean = false
): AppServicePortMapping[] {
  if (!Array.isArray(rawPorts)) return [];
  const normalized: AppServicePortMapping[] = [];
  const seenFixedHostPortProto = new Set<string>();
  const seenExact = new Set<string>();

  for (const item of rawPorts) {
    const containerPort = Number(item?.containerPort);
    const rawHostPort =
      item?.hostPort === undefined || item?.hostPort === null
        ? 0
        : Number(item.hostPort);
    const hostIp: "0.0.0.0" | "127.0.0.1" =
      item?.hostIp === "127.0.0.1" ? "127.0.0.1" : "0.0.0.0";
    const protocol: "tcp" | "udp" = item?.protocol === "udp" ? "udp" : "tcp";

    if (!Number.isInteger(containerPort) || containerPort < 1 || containerPort > 65535) {
      if (strict) {
        throw new RouteError(400, "Porta do container inválida (use um valor entre 1 e 65535).");
      }
      continue;
    }

    if (!Number.isInteger(rawHostPort) || rawHostPort < 0 || rawHostPort > 65535) {
      if (strict) {
        throw new RouteError(
          400,
          "Porta no host inválida (use 0 para automática ou um valor entre 1 e 65535)."
        );
      }
      continue;
    }

    if (rawHostPort > 0) {
      const hostProtoKey = `${rawHostPort}/${protocol}`;
      if (seenFixedHostPortProto.has(hostProtoKey)) {
        if (strict) {
          throw new RouteError(
            400,
            `A porta ${rawHostPort}/${protocol.toUpperCase()} no host foi configurada mais de uma vez.`
          );
        }
        continue;
      }
      seenFixedHostPortProto.add(hostProtoKey);
    }

    const exactKey = `${hostIp}:${rawHostPort}->${containerPort}/${protocol}`;
    if (seenExact.has(exactKey)) {
      if (strict) {
        throw new RouteError(
          400,
          `Mapeamento duplicado para a porta ${containerPort}/${protocol.toUpperCase()}.`
        );
      }
      continue;
    }
    seenExact.add(exactKey);

    normalized.push({
      id: typeof item?.id === "string" && item.id.trim() ? item.id.trim() : generateUuidV7Compact(),
      containerPort,
      hostPort: rawHostPort,
      hostIp,
      protocol,
    });
  }

  return normalized;
}

const DEFAULT_RESOURCES: AppServiceResources = {
  cpuLimit: null,
  cpuReservation: null,
  memoryLimitMb: null,
  memoryReservationMb: null,
  memorySwapMb: null,
  pidsLimit: null,
  shmSizeMb: null,
};

function parseNullableNumber(
  raw: unknown,
  label: string,
  min: number,
  max: number,
  integerOnly: boolean,
  strict: boolean
): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max || (integerOnly && !Number.isInteger(n))) {
    if (strict) {
      throw new RouteError(
        400,
        `${label} inválido (use um valor entre ${min} e ${max}${integerOnly ? ", inteiro" : ""}).`
      );
    }
    return null;
  }
  return integerOnly ? Math.round(n) : Math.round(n * 100) / 100;
}

function normalizeAppServiceResources(
  raw: Partial<AppServiceResources> | undefined | null,
  strict: boolean = false
): AppServiceResources {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_RESOURCES };
  }

  const cpuLimit = parseNullableNumber(raw.cpuLimit, "Limite máximo de CPU", 0.05, 256, false, strict);
  const cpuReservation = parseNullableNumber(
    raw.cpuReservation,
    "Reserva de CPU",
    0.05,
    256,
    false,
    strict
  );
  const memoryLimitMb = parseNullableNumber(
    raw.memoryLimitMb,
    "Memória máxima (MB)",
    16,
    1048576,
    true,
    strict
  );
  const memoryReservationMb = parseNullableNumber(
    raw.memoryReservationMb,
    "Memória reservada (MB)",
    16,
    1048576,
    true,
    strict
  );
  const memorySwapMb = parseNullableNumber(
    raw.memorySwapMb,
    "Swap adicional (MB)",
    0,
    1048576,
    true,
    strict
  );
  const pidsLimit = parseNullableNumber(
    raw.pidsLimit,
    "Limite de processos (PIDs)",
    16,
    1000000,
    true,
    strict
  );
  const shmSizeMb = parseNullableNumber(
    raw.shmSizeMb,
    "Tamanho de /dev/shm (MB)",
    16,
    65536,
    true,
    strict
  );

  if (cpuLimit !== null && cpuReservation !== null && cpuReservation > cpuLimit) {
    if (strict) {
      throw new RouteError(
        400,
        "A reserva de CPU não pode ser maior que o limite máximo de CPU."
      );
    }
  }

  if (
    memoryLimitMb !== null &&
    memoryReservationMb !== null &&
    memoryReservationMb > memoryLimitMb
  ) {
    if (strict) {
      throw new RouteError(
        400,
        "A memória reservada não pode ser maior que a memória máxima."
      );
    }
  }

  return {
    cpuLimit,
    cpuReservation,
    memoryLimitMb,
    memoryReservationMb,
    memorySwapMb,
    pidsLimit,
    shmSizeMb,
  };
}

const MAX_REPLICAS = 32;

function normalizeReplicas(raw: unknown, strict: boolean = false): number {
  if (raw === undefined || raw === null || raw === "") return 1;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_REPLICAS) {
    if (strict) {
      throw new RouteError(
        400,
        `Quantidade de réplicas inválida (use um inteiro entre 1 e ${MAX_REPLICAS}).`
      );
    }
    return 1;
  }
  return n;
}

function replicaContainerName(
  baseContainerName: string,
  replicas: number,
  replicaId: number
): string {
  if (replicas <= 1) return baseContainerName;
  return `${baseContainerName}_${replicaId}`;
}

function computeContainerConfigHash(record: AppServiceRecord): string {
  const exportedPorts = normalizeExportedPorts(record.exportedPorts, false)
    .map((p) => ({
      containerPort: p.containerPort,
      hostPort: p.hostPort,
      hostIp: p.hostIp,
      protocol: p.protocol,
    }))
    .sort((a, b) =>
      `${a.protocol}:${a.containerPort}:${a.hostIp}:${a.hostPort}`.localeCompare(
        `${b.protocol}:${b.containerPort}:${b.hostIp}:${b.hostPort}`
      )
    );

  const payload = {
    image: record.image,
    command: record.command,
    workDir: record.workDir,
    containerWorkDir: normalizeContainerWorkDir(record.containerWorkDir),
    replicas: normalizeReplicas(record.replicas, false),
    exportedPorts,
    resources: normalizeAppServiceResources(record.resources, false),
    gpuAccess: Boolean(record.gpuAccess),
    init: true,
    slug: record.slug,
    env: record.env,
    domains: record.domains,
    traefikRules: record.traefikRules,
  };
  return crypto
    .createHash("sha256")
    .update(JSON.stringify(payload))
    .digest("hex")
    .slice(0, 16);
}

function isContainerConfigOutdated(inspectInfo: any | null, record: AppServiceRecord): boolean {
  if (!inspectInfo) return false;
  const currentHash = inspectInfo?.Config?.Labels?.["starlight.config.hash"];
  return currentHash !== computeContainerConfigHash(record);
}

function buildTraefikLabels(
  record: AppServiceRecord,
  networkName: string,
  replicaId: number = 1,
  totalReplicas: number = 1
): Record<string, string> {
  const labels: Record<string, string> = {
    "starlight.managed": "true",
    "starlight.workspace": record.workspaceId,
    "starlight.category": "app",
    "starlight.service": record.id,
    "starlight.service.name": record.name,
    "starlight.config.hash": computeContainerConfigHash(record),
    "starlight.replica.id": String(replicaId),
    "starlight.replica.total": String(totalReplicas),
  };

  if (record.domains.length === 0) {
    labels["traefik.enable"] = "false";
    return labels;
  }

  labels["traefik.enable"] = "true";
  if (networkName) {
    labels["traefik.docker.network"] = networkName;
  }

  const activeMiddlewareNames: string[] = [];
  let hasEnabledCloudflareRule = false;

  for (const rule of record.traefikRules) {
    if (!rule.enabled) continue;
    const mwKey = `sl_${record.id.slice(0, 8)}_${slugifyName(rule.name || rule.id)}`;
    activeMiddlewareNames.push(mwKey);

    if (rule.type === "rateLimit") {
      labels[`traefik.http.middlewares.${mwKey}.ratelimit.average`] = String(
        Number(rule.config.average) || 100
      );
      labels[`traefik.http.middlewares.${mwKey}.ratelimit.burst`] = String(
        Number(rule.config.burst) || 50
      );
      if (rule.config.period) {
        labels[`traefik.http.middlewares.${mwKey}.ratelimit.period`] = String(
          rule.config.period
        );
      }
    } else if (rule.type === "ipAllowList") {
      const rangeList = Array.isArray(rule.config.sourceRange)
        ? rule.config.sourceRange.map((s: any) => String(s || "").trim()).filter(Boolean)
        : String(rule.config.sourceRange || "")
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);

      const cfEnabled = Boolean(rule.config.cloudflare);
      if (cfEnabled) {
        hasEnabledCloudflareRule = true;
      }

      const prefix = `traefik.http.middlewares.${mwKey}.plugin.${TRAEFIK_CF_PLUGIN_NAME}`;
      labels[`${prefix}.cloudflareEnabled`] = cfEnabled ? "true" : "false";
      labels[`${prefix}.sourceRange`] = cfEnabled
        ? rangeList.join(",")
        : rangeList.length > 0
          ? rangeList.join(",")
          : "127.0.0.1/32";

      if (cfEnabled) {
        labels[`${prefix}.cloudflareApiUrl`] = String(
          rule.config.cloudflareApiUrl || "https://api.cloudflare.com/client/v4/ips"
        );
        const refreshSec = Number(rule.config.refreshIntervalSeconds);
        labels[`${prefix}.refreshIntervalSeconds`] = String(
          Number.isFinite(refreshSec) && refreshSec >= 60 ? Math.floor(refreshSec) : 3600
        );
      }

      const rejectCode = Number(rule.config.rejectStatusCode);
      labels[`${prefix}.rejectStatusCode`] = String(
        Number.isFinite(rejectCode) && rejectCode >= 400 && rejectCode <= 599
          ? Math.floor(rejectCode)
          : 403
      );

      if (rule.config.extraTrustedProxies) {
        const extra = Array.isArray(rule.config.extraTrustedProxies)
          ? rule.config.extraTrustedProxies
              .map((s: any) => String(s || "").trim())
              .filter(Boolean)
              .join(",")
          : String(rule.config.extraTrustedProxies).trim();
        if (extra) {
          labels[`${prefix}.extraTrustedProxies`] = extra;
        }
      }
    } else if (rule.type === "stripPrefix" && rule.config.prefix) {
      labels[`traefik.http.middlewares.${mwKey}.stripprefix.prefixes`] = String(
        rule.config.prefix
      );
    } else if (rule.type === "redirectScheme") {
      labels[`traefik.http.middlewares.${mwKey}.redirectscheme.scheme`] = String(
        rule.config.scheme || "https"
      );
      labels[`traefik.http.middlewares.${mwKey}.redirectscheme.permanent`] = String(
        rule.config.permanent !== false
      );
    } else if (rule.type === "headers" && rule.config.customResponseHeaders) {
      const hdrs = rule.config.customResponseHeaders as Record<string, string>;
      for (const [hk, hv] of Object.entries(hdrs)) {
        if (hk) {
          labels[
            `traefik.http.middlewares.${mwKey}.headers.customresponseheaders.${hk}`
          ] = String(hv);
        }
      }
    } else if (rule.type === "basicAuth" && rule.config.users) {
      labels[`traefik.http.middlewares.${mwKey}.basicauth.users`] = String(
        rule.config.users
      );
    }
  }

  // Quando a opção Cloudflare NÃO está ativada neste serviço, remove headers CF-Connecting-IP,
  // True-Client-IP e CF-Pseudo-IPv4 antes de encaminhar ao container, impedindo spoofing de IP.
  if (!hasEnabledCloudflareRule) {
    const stripCfMwKey = `sl_${record.id.slice(0, 8)}_strip_cf`;
    labels[
      `traefik.http.middlewares.${stripCfMwKey}.headers.customrequestheaders.CF-Connecting-IP`
    ] = "";
    labels[
      `traefik.http.middlewares.${stripCfMwKey}.headers.customrequestheaders.True-Client-IP`
    ] = "";
    labels[
      `traefik.http.middlewares.${stripCfMwKey}.headers.customrequestheaders.CF-Pseudo-IPv4`
    ] = "";
    activeMiddlewareNames.unshift(stripCfMwKey);
  }

  const baseServiceKey = `sl_svc_${record.id.slice(0, 10)}`;
  const distinctTargets = new Set(
    record.domains.map(
      (d) => `${d.targetScheme === "https" ? "https" : "http"}:${d.targetPort || 3000}`
    )
  );
  const useSingleSharedService = distinctTargets.size <= 1;

  record.domains.forEach((dom, index) => {
    const routerKey = `sl_${record.id.slice(0, 10)}_${index}`;
    const targetPort = dom.targetPort || 3000;
    const targetScheme: "http" | "https" = dom.targetScheme === "https" ? "https" : "http";
    const serviceKey = useSingleSharedService
      ? baseServiceKey
      : `${baseServiceKey}_${targetScheme}_${targetPort}`;
    const hostRule = `Host(\`${dom.host}\`)`;
    const fullRule = dom.pathPrefix
      ? `${hostRule} && PathPrefix(\`${dom.pathPrefix}\`)`
      : hostRule;

    labels[`traefik.http.routers.${routerKey}.rule`] = fullRule;
    labels[`traefik.http.routers.${routerKey}.entrypoints`] = dom.https
      ? "websecure"
      : "web";
    labels[`traefik.http.routers.${routerKey}.service`] = serviceKey;
    labels[`traefik.http.services.${serviceKey}.loadbalancer.server.port`] =
      String(targetPort);
    labels[`traefik.http.services.${serviceKey}.loadbalancer.server.scheme`] = targetScheme;

    if (dom.https) {
      labels[`traefik.http.routers.${routerKey}.tls`] = "true";
      labels[`traefik.http.routers.${routerKey}.tls.domains[0].main`] = dom.host;
      if (dom.certResolver === "letsencrypt") {
        labels[`traefik.http.routers.${routerKey}.tls.certresolver`] = "letsencrypt";
      }
    }

    if (activeMiddlewareNames.length > 0) {
      labels[`traefik.http.routers.${routerKey}.middlewares`] =
        activeMiddlewareNames.join(",");
    }
  });

  return labels;
}

/**
 * Lê um arquivo PEM dentro de `data/certs` com O_NOFOLLOW + verificação em `/proc/self/fd`
 * (sem nunca seguir symlinks para fora da pasta privada de certificados do painel).
 */
async function readSafeCertPemFile(filePath: string, realCertsRoot: string): Promise<string | null> {
  if (!filePath) return null;
  let fh: fsp.FileHandle | null = null;
  try {
    fh = await fsp.open(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const realOpened = await fsp.realpath(`/proc/self/fd/${fh.fd}`);
    if (!realOpened.startsWith(realCertsRoot + path.sep)) {
      return null;
    }
    const st = await fh.stat();
    if (!st.isFile() || st.size === 0 || st.size > 256 * 1024) {
      return null;
    }
    return await fh.readFile("utf8");
  } catch {
    return null;
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

/**
 * Monta o payload JSON de certificados TLS autoassinados para o HTTP Provider interno
 * do Traefik (`/_internal/traefik/tls`), carregando os PEMs inline em memória sem gravar
 * arquivos dinâmicos YAML em disco.
 */
export async function buildTraefikDynamicTlsPayload(): Promise<{
  tls?: { certificates: Array<{ certFile: string; keyFile: string }> };
}> {
  const certsRootDir = path.join(ROOT_DIR, "data", "certs");
  if (!fs.existsSync(certsRootDir)) {
    return {};
  }

  let realCertsRoot: string;
  try {
    realCertsRoot = await fsp.realpath(certsRootDir);
  } catch {
    return {};
  }

  const db = getDb();
  const certificates: Array<{ certFile: string; keyFile: string }> = [];

  for (const { value } of db.getRange({})) {
    if (!value || !Array.isArray(value.certificates)) continue;
    for (const cert of value.certificates) {
      if (cert.type !== "self-signed" || cert.status !== "active") continue;
      if (!cert.certPath || !cert.keyPath) continue;
      const [certPem, keyPem] = await Promise.all([
        readSafeCertPemFile(cert.certPath, realCertsRoot),
        readSafeCertPemFile(cert.keyPath, realCertsRoot),
      ]);
      if (certPem && keyPem) {
        certificates.push({ certFile: certPem, keyFile: keyPem });
      }
    }
  }

  if (certificates.length === 0) {
    return {};
  }
  return { tls: { certificates } };
}

/**
 * Remove eventual arquivo YAML dinâmico legado do serviço, pois o roteamento
 * Traefik utiliza exclusivamente labels Docker (e certificados via HTTP Provider interno).
 */
async function removeLegacyTraefikYaml(serviceId: string): Promise<void> {
  await fsp.rm(traefikFilePath(serviceId), { force: true }).catch(() => {});
}

async function ensureImageAvailable(imageRef: string): Promise<void> {
  try {
    await docker.getImage(imageRef).inspect();
    return;
  } catch {
    // Faz pull automático se a imagem não existir localmente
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

async function inspectContainerOptional(containerName: string): Promise<any | null> {
  try {
    return await docker.getContainer(containerName).inspect();
  } catch {
    return null;
  }
}

function extractActivePorts(inspectInfo: any): AppServiceActivePort[] {
  const rawPorts = inspectInfo?.NetworkSettings?.Ports;
  if (!rawPorts || typeof rawPorts !== "object") return [];

  const active: AppServiceActivePort[] = [];
  for (const [portKey, bindings] of Object.entries(rawPorts)) {
    if (!Array.isArray(bindings) || bindings.length === 0) continue;
    const match = /^(\d+)\/(tcp|udp)$/i.exec(portKey);
    if (!match) continue;
    const containerPort = Number(match[1]);
    const protocol: "tcp" | "udp" = match[2].toLowerCase() === "udp" ? "udp" : "tcp";

    for (const b of bindings as Array<{ HostIp?: string; HostPort?: string }>) {
      const hostPort = Number(b?.HostPort);
      if (!Number.isInteger(hostPort) || hostPort < 1) continue;
      const hostIp = typeof b?.HostIp === "string" && b.HostIp.trim() ? b.HostIp.trim() : "0.0.0.0";
      // Docker retorna tanto 0.0.0.0 quanto :: quando exposto em 0.0.0.0; mantemos apenas entradas IPv4/únicas
      if (hostIp === "::") continue;
      active.push({
        containerPort,
        protocol,
        hostIp,
        hostPort,
      });
    }
  }

  return active;
}

export function listAppServiceRecordsForWorkspace(workspaceId: string): AppServiceRecord[] {
  const db = getDb();
  const prefix = `${workspaceId}:`;
  const items: AppServiceRecord[] = [];
  for (const { key, value } of db.getRange({ start: prefix, end: `${prefix}\uffff` })) {
    if (typeof key === "string" && key.startsWith(prefix) && value) {
      items.push(value);
    }
  }
  items.sort((a, b) => b.createdAt - a.createdAt);
  return items;
}

async function listExistingServiceContainerNames(record: AppServiceRecord): Promise<string[]> {
  const names = new Set<string>();
  try {
    const listed = await docker.listContainers({
      all: true,
      filters: {
        label: [`starlight.service=${record.id}`, "starlight.category=app"],
      },
    });
    for (const c of listed) {
      const raw = Array.isArray(c.Names) && c.Names[0] ? c.Names[0] : "";
      const clean = raw.replace(/^\/+/, "").trim();
      if (clean) names.add(clean);
    }
  } catch {
    // fallback abaixo
  }

  // Fallback para garantir detecção de container base e possíveis réplicas numeradas
  const replicas = normalizeReplicas(record.replicas, false);
  const candidates = new Set<string>([record.containerName]);
  for (let i = 1; i <= replicas; i++) {
    candidates.add(replicaContainerName(record.containerName, replicas, i));
  }
  for (const cand of candidates) {
    if (!names.has(cand)) {
      const info = await inspectContainerOptional(cand);
      if (info) names.add(cand);
    }
  }

  return Array.from(names);
}

interface InspectedServiceReplicas {
  replicas: number;
  runningReplicas: number;
  replicaStatuses: AppServiceReplicaStatus[];
  exists: boolean;
  running: boolean;
  state: string;
  containerId: string | null;
  ipv4: string;
  activePorts: AppServiceActivePort[];
  allRunningIps: string[];
  configOutdated: boolean;
  hasStaleContainers: boolean;
  existingContainerNames: string[];
}

async function inspectServiceReplicas(
  record: AppServiceRecord,
  networkName: string
): Promise<InspectedServiceReplicas> {
  const replicas = normalizeReplicas(record.replicas, false);
  const expectedNames: string[] = [];
  for (let i = 1; i <= replicas; i++) {
    expectedNames.push(replicaContainerName(record.containerName, replicas, i));
  }
  const expectedSet = new Set(expectedNames);

  const [existingContainerNames, inspectedList] = await Promise.all([
    listExistingServiceContainerNames(record),
    Promise.all(expectedNames.map((name) => inspectContainerOptional(name))),
  ]);

  const replicaStatuses: AppServiceReplicaStatus[] = [];
  const activePorts: AppServiceActivePort[] = [];
  const seenPorts = new Set<string>();
  const allRunningIps: string[] = [];
  let runningReplicas = 0;
  let existingExpectedCount = 0;
  let anyHashOutdated = false;
  let firstContainerId: string | null = null;
  let firstState = "";

  for (let i = 0; i < replicas; i++) {
    const replicaId = i + 1;
    const cName = expectedNames[i];
    const info = inspectedList[i];
    const exists = Boolean(info);
    const running = Boolean(info?.State?.Running);
    const state = info?.State?.Status || (exists ? "stopped" : "not_created");
    const netEntry = info?.NetworkSettings?.Networks?.[networkName];
    const ipv4 = typeof netEntry?.IPAddress === "string" ? netEntry.IPAddress : "";
    const containerId = info?.Id ? String(info.Id).slice(0, 12) : null;

    if (exists) {
      existingExpectedCount++;
      if (!firstContainerId && containerId) firstContainerId = containerId;
      if (!firstState) firstState = state;
      if (isContainerConfigOutdated(info, record)) {
        anyHashOutdated = true;
      }
      for (const ap of extractActivePorts(info)) {
        const pk = `${ap.hostIp}:${ap.hostPort}->${ap.containerPort}/${ap.protocol}`;
        if (!seenPorts.has(pk)) {
          seenPorts.add(pk);
          activePorts.push(ap);
        }
      }
    }
    if (running) {
      runningReplicas++;
      if (ipv4) allRunningIps.push(ipv4);
    }

    replicaStatuses.push({
      replicaId,
      containerName: cName,
      containerId,
      exists,
      running,
      state,
      ipv4,
    });
  }

  const hasStaleContainers = existingContainerNames.some((n) => !expectedSet.has(n));
  const exists = existingContainerNames.length > 0;
  const running = runningReplicas > 0;

  // Se existe ao menos um container mas falta alguma réplica ou sobra container antigo ou o hash mudou -> desatualizado
  const configOutdated =
    exists &&
    (anyHashOutdated || hasStaleContainers || existingExpectedCount !== replicas);

  const state =
    runningReplicas > 0
      ? replicas > 1 && runningReplicas < replicas
        ? `partial (${runningReplicas}/${replicas})`
        : "running"
      : exists
        ? firstState || "stopped"
        : "not_created";

  return {
    replicas,
    runningReplicas,
    replicaStatuses,
    exists,
    running,
    state,
    containerId: firstContainerId,
    ipv4: allRunningIps[0] || replicaStatuses.find((r) => r.ipv4)?.ipv4 || "",
    activePorts,
    allRunningIps,
    configOutdated,
    hasStaleContainers,
    existingContainerNames,
  };
}

async function resolvePrimaryContainerName(record: AppServiceRecord): Promise<string> {
  const replicas = normalizeReplicas(record.replicas, false);
  const firstReplicaName = replicaContainerName(record.containerName, replicas, 1);
  if (await inspectContainerOptional(firstReplicaName)) {
    return firstReplicaName;
  }
  if (firstReplicaName !== record.containerName && (await inspectContainerOptional(record.containerName))) {
    return record.containerName;
  }
  return firstReplicaName;
}

export async function listAppServices(rawWorkspaceId: string): Promise<AppServiceDetails[]> {
  const workspace = await getWorkspaceById(rawWorkspaceId);
  const records = listAppServiceRecordsForWorkspace(workspace.id);

  const results: AppServiceDetails[] = [];
  for (const rec of records) {
    const inspected = await inspectServiceReplicas(rec, workspace.networkGroup.name);
    const exportedPorts = normalizeExportedPorts(rec.exportedPorts, false);
    const hostPort = inspected.activePorts[0]?.hostPort ?? null;

    results.push({
      ...rec,
      containerWorkDir: rec.containerWorkDir || DEFAULT_CONTAINER_WORKDIR,
      replicas: inspected.replicas,
      runningReplicas: inspected.runningReplicas,
      replicaStatuses: inspected.replicaStatuses,
      exportedPorts,
      activePorts: inspected.activePorts,
      resources: normalizeAppServiceResources(rec.resources, false),
      gpuAccess: Boolean(rec.gpuAccess),
      ideType: normalizeServiceIdeType(rec.ideType),
      cronJobs: Array.isArray(rec.cronJobs) ? rec.cronJobs : [],
      webhooks: Array.isArray(rec.webhooks) ? rec.webhooks : [],
      workspaceName: workspace.name,
      networkName: workspace.networkGroup.name,
      exists: inspected.exists,
      running: inspected.running,
      state: inspected.state,
      containerId: inspected.containerId,
      ipv4: inspected.ipv4,
      hostPort,
      traefikConfigPath: traefikFilePath(rec.id),
      configOutdated: inspected.configOutdated,
    });
  }
  return results;
}

export interface AppServiceFastMeta {
  id: string;
  workspaceId: string;
  name: string;
  slug: string;
  workDir: string;
  containerWorkDir: string;
}

const serviceWorkspaceIndex = new Map<string, string>();

function toFastMeta(record: AppServiceRecord): AppServiceFastMeta {
  serviceWorkspaceIndex.set(record.id, record.workspaceId);
  return {
    id: record.id,
    workspaceId: record.workspaceId,
    name: record.name,
    slug: record.slug,
    workDir: record.workDir,
    containerWorkDir: record.containerWorkDir || DEFAULT_CONTAINER_WORKDIR,
  };
}

/**
 * Leitura ultrarrápida (<0.1ms) direto do LMDB sem chamadas à API Docker.
 * Ideal para operações de arquivos e LSP na IDE.
 */
let cachedInjectedIdeSpec: AppServiceContainerSpec | null | undefined = undefined;

function getInjectedIdeServiceSpec(): AppServiceContainerSpec | null {
  if (cachedInjectedIdeSpec !== undefined) {
    return cachedInjectedIdeSpec;
  }
  const raw = process.env.IDE_SERVICE_SPEC_JSON?.trim();
  if (!raw) {
    cachedInjectedIdeSpec = null;
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as AppServiceContainerSpec;
    if (parsed && parsed.id && parsed.workspaceId && parsed.workDir) {
      cachedInjectedIdeSpec = parsed;
      return parsed;
    }
  } catch {
    // ignore
  }
  cachedInjectedIdeSpec = null;
  return null;
}

export function getAppServiceFastMeta(
  rawWorkspaceId: string,
  rawServiceId: string
): AppServiceFastMeta {
  const workspaceId = (rawWorkspaceId || "").trim().toLowerCase();
  const serviceId = assertValidServiceId(rawServiceId);
  if (!workspaceId) {
    throw new RouteError(400, "ID de workspace inválido.");
  }
  const injected = getInjectedIdeServiceSpec();
  if (injected) {
    if (injected.id !== serviceId || injected.workspaceId.toLowerCase() !== workspaceId) {
      throw new RouteError(403, "Serviço fora do escopo deste container IDE.");
    }
    return {
      id: injected.id,
      workspaceId: injected.workspaceId,
      name: injected.name,
      slug: injected.slug,
      workDir: injected.workDir,
      containerWorkDir: injected.containerWorkDir || DEFAULT_CONTAINER_WORKDIR,
    };
  }
  const record = getDb().get(serviceDbKey(workspaceId, serviceId));
  if (!record) {
    throw new RouteError(404, "Serviço não encontrado neste workspace.");
  }
  return toFastMeta(record);
}

/**
 * Resolve metadados do serviço apenas pelo serviceId sem chamadas Docker.
 * Usa índice em memória (serviceId -> workspaceId) validado no LMDB.
 */
export function findAppServiceFastMetaByServiceId(
  rawServiceId: string
): AppServiceFastMeta {
  const serviceId = assertValidServiceId(rawServiceId);
  const injected = getInjectedIdeServiceSpec();
  if (injected) {
    if (injected.id !== serviceId) {
      throw new RouteError(403, "Serviço fora do escopo deste container IDE.");
    }
    return {
      id: injected.id,
      workspaceId: injected.workspaceId,
      name: injected.name,
      slug: injected.slug,
      workDir: injected.workDir,
      containerWorkDir: injected.containerWorkDir || DEFAULT_CONTAINER_WORKDIR,
    };
  }
  const db = getDb();

  const cachedWsId = serviceWorkspaceIndex.get(serviceId);
  if (cachedWsId) {
    const direct = db.get(serviceDbKey(cachedWsId, serviceId));
    if (direct && direct.id === serviceId) {
      return toFastMeta(direct);
    }
    serviceWorkspaceIndex.delete(serviceId);
  }

  for (const { value } of db.getRange()) {
    if (value && value.id === serviceId) {
      return toFastMeta(value);
    }
  }

  throw new RouteError(404, "Serviço não encontrado.");
}

export interface AppServiceContainerSpec {
  id: string;
  workspaceId: string;
  workspacePath: string;
  name: string;
  slug: string;
  image: string;
  workDir: string;
  containerWorkDir: string;
  env: AppServiceEnvVar[];
  networkName: string;
  ideType: ServiceIdeType;
}

export function getAppServiceContainerSpecByServiceId(
  rawServiceId: string
): AppServiceContainerSpec {
  const serviceId = assertValidServiceId(rawServiceId);
  const injected = getInjectedIdeServiceSpec();
  if (injected) {
    if (injected.id !== serviceId) {
      throw new RouteError(403, "Serviço fora do escopo deste container IDE.");
    }
    return {
      ...injected,
      ideType: normalizeServiceIdeType(injected.ideType),
    };
  }
  const meta = findAppServiceFastMetaByServiceId(serviceId);
  const record = getDb().get(serviceDbKey(meta.workspaceId, meta.id));
  if (!record) {
    throw new RouteError(404, "Serviço não encontrado.");
  }
  const ws = getWorkspaceRecordFast(record.workspaceId);
  return {
    id: record.id,
    workspaceId: record.workspaceId,
    workspacePath: ws.path,
    name: record.name,
    slug: record.slug,
    image: record.image,
    workDir: record.workDir,
    containerWorkDir: record.containerWorkDir || DEFAULT_CONTAINER_WORKDIR,
    env: Array.isArray(record.env) ? record.env : [],
    networkName: ws.networkGroup.name,
    ideType: normalizeServiceIdeType(record.ideType),
  };
}

export async function findAppServiceByServiceId(
  rawServiceId: string
): Promise<AppServiceDetails> {
  const meta = findAppServiceFastMetaByServiceId(rawServiceId);
  return await getAppServiceById(meta.workspaceId, meta.id);
}

export async function getAppServiceById(
  rawWorkspaceId: string,
  rawServiceId: string
): Promise<AppServiceDetails> {
  const workspace = await getWorkspaceById(rawWorkspaceId);
  const serviceId = assertValidServiceId(rawServiceId);
  const record = getDb().get(serviceDbKey(workspace.id, serviceId));

  if (!record) {
    throw new RouteError(404, "Serviço não encontrado neste workspace.");
  }

  const [inspected, hostHardware] = await Promise.all([
    inspectServiceReplicas(record, workspace.networkGroup.name),
    detectHostHardware(false),
  ]);
  const exportedPorts = normalizeExportedPorts(record.exportedPorts, false);
  const hostPort = inspected.activePorts[0]?.hostPort ?? null;

  return {
    ...record,
    containerWorkDir: record.containerWorkDir || DEFAULT_CONTAINER_WORKDIR,
    replicas: inspected.replicas,
    runningReplicas: inspected.runningReplicas,
    replicaStatuses: inspected.replicaStatuses,
    exportedPorts,
    activePorts: inspected.activePorts,
    resources: normalizeAppServiceResources(record.resources, false),
    gpuAccess: Boolean(record.gpuAccess),
    ideType: normalizeServiceIdeType(record.ideType),
    webhooks: Array.isArray(record.webhooks) ? record.webhooks : [],
    hostHardware,
    cronJobs: Array.isArray(record.cronJobs) ? record.cronJobs : [],
    workspaceName: workspace.name,
    networkName: workspace.networkGroup.name,
    exists: inspected.exists,
    running: inspected.running,
    state: inspected.state,
    containerId: inspected.containerId,
    ipv4: inspected.ipv4,
    hostPort,
    traefikConfigPath: traefikFilePath(record.id),
    configOutdated: inspected.configOutdated,
  };
}

export async function createAppService(
  rawWorkspaceId: string,
  input: CreateAppServiceInput
): Promise<AppServiceDetails> {
  const workspace = await getWorkspaceById(rawWorkspaceId);
  const name = (input.name || "").trim();
  const image = (input.image || "").trim();
  const command = (input.command || "").trim();

  if (name.length < 2 || name.length > 80) {
    throw new RouteError(400, "O nome do serviço deve ter entre 2 e 80 caracteres.");
  }
  if (!image) {
    throw new RouteError(400, "Informe a imagem Docker para o serviço.");
  }

  const id = generateUuidV7Compact();
  const slug = slugifyName(name);
  const containerName = `starlight_${workspace.id}_app_${id}`;
  const workDir = path.join(workspace.path, "services", id);
  const containerWorkDir = normalizeContainerWorkDir(input.containerWorkDir);

  await fsp.mkdir(workDir, { recursive: true });

  const now = Date.now();
  const record: AppServiceRecord = {
    id,
    workspaceId: workspace.id,
    name,
    slug,
    containerName,
    workDir,
    containerWorkDir,
    image,
    command,
    replicas: 1,
    exportedPorts: [],
    resources: { ...DEFAULT_RESOURCES },
    gpuAccess: false,
    env: [],
    domains: [],
    traefikRules: [],
    certificates: [],
    cronJobs: [],
    git: {
      remoteUrl: "",
      branch: "main",
    },
    createdAt: now,
    updatedAt: now,
  };

  await getDb().put(serviceDbKey(workspace.id, id), record);
  return await getAppServiceById(workspace.id, id);
}

export async function updateAppService(
  rawWorkspaceId: string,
  rawServiceId: string,
  input: UpdateAppServiceInput
): Promise<AppServiceDetails> {
  const workspace = await getWorkspaceById(rawWorkspaceId);
  const serviceId = assertValidServiceId(rawServiceId);
  const db = getDb();
  const key = serviceDbKey(workspace.id, serviceId);
  const existing = db.get(key);

  if (!existing) {
    throw new RouteError(404, "Serviço não encontrado neste workspace.");
  }

  const nextName = input.name !== undefined ? input.name.trim() : existing.name;
  if (nextName.length < 2 || nextName.length > 80) {
    throw new RouteError(400, "O nome do serviço deve ter entre 2 e 80 caracteres.");
  }

  const nextImage = input.image !== undefined ? input.image.trim() : existing.image;
  if (!nextImage) {
    throw new RouteError(400, "A imagem Docker não pode ficar vazia.");
  }

  const nextContainerWorkDir =
    input.containerWorkDir !== undefined
      ? normalizeContainerWorkDir(input.containerWorkDir)
      : existing.containerWorkDir || DEFAULT_CONTAINER_WORKDIR;

  const nextExportedPorts =
    input.exportedPorts !== undefined
      ? normalizeExportedPorts(input.exportedPorts, true)
      : normalizeExportedPorts(existing.exportedPorts, false);

  const nextReplicas =
    input.replicas !== undefined
      ? normalizeReplicas(input.replicas, true)
      : normalizeReplicas(existing.replicas, false);

  const nextResources =
    input.resources !== undefined
      ? normalizeAppServiceResources(
          {
            ...normalizeAppServiceResources(existing.resources, false),
            ...input.resources,
          },
          true
        )
      : normalizeAppServiceResources(existing.resources, false);

  const nextGpuAccess =
    input.gpuAccess !== undefined ? Boolean(input.gpuAccess) : Boolean(existing.gpuAccess);

  const prevIdeType = normalizeServiceIdeType(existing.ideType);
  const nextIdeType =
    input.ideType !== undefined ? normalizeServiceIdeType(input.ideType) : prevIdeType;

  const updated: AppServiceRecord = {
    ...existing,
    name: nextName,
    slug: input.slug !== undefined ? slugifyName(input.slug) : existing.slug,
    containerWorkDir: nextContainerWorkDir,
    image: nextImage,
    command: input.command !== undefined ? input.command.trim() : existing.command,
    replicas: nextReplicas,
    exportedPorts: nextExportedPorts,
    resources: nextResources,
    gpuAccess: nextGpuAccess,
    ideType: nextIdeType,
    env: Array.isArray(input.env)
      ? input.env
          .map((e) => ({
            key: String(e.key || "").trim(),
            value: String(e.value ?? ""),
          }))
          .filter((e) => e.key.length > 0)
      : existing.env,
    domains: Array.isArray(input.domains)
      ? input.domains
          .map((d) => ({
            id: d.id || generateUuidV7Compact(),
            host: String(d.host || "").trim().toLowerCase(),
            pathPrefix: String(d.pathPrefix || "").trim(),
            https: Boolean(d.https),
            certResolver:
              d.certResolver === "letsencrypt" || d.certResolver === "custom"
                ? d.certResolver
                : ("" as const),
            certificateId: String(d.certificateId || ""),
            targetPort:
              Number.isInteger(Number(d.targetPort)) && Number(d.targetPort) > 0
                ? Number(d.targetPort)
                : 3000,
            targetScheme: d.targetScheme === "https" ? ("https" as const) : ("http" as const),
          }))
          .filter((d) => d.host.length > 0)
      : existing.domains,
    traefikRules: Array.isArray(input.traefikRules)
      ? input.traefikRules.map((r) => ({
          id: r.id || generateUuidV7Compact(),
          name: String(r.name || "regra").trim(),
          type: r.type,
          enabled: r.enabled !== false,
          config: r.config && typeof r.config === "object" ? r.config : {},
        }))
      : existing.traefikRules,
    git: input.git
      ? {
          remoteUrl:
            input.git.remoteUrl !== undefined
              ? input.git.remoteUrl.trim()
              : existing.git.remoteUrl,
          branch:
            input.git.branch !== undefined && input.git.branch.trim()
              ? input.git.branch.trim()
              : existing.git.branch,
        }
      : existing.git,
    updatedAt: Date.now(),
  };

  await db.put(key, updated);
  await removeLegacyTraefikYaml(updated.id);

  if (prevIdeType !== nextIdeType) {
    const oldIdeAppName = `starlight_${existing.workspaceId}_ide_app_${existing.id}`;
    await docker.getContainer(oldIdeAppName).remove({ force: true }).catch(() => {});
  }

  void dispatchAppServiceWebhooks(
    workspace.id,
    serviceId,
    "service.update",
    `Configurações do serviço "${updated.name}" atualizadas.`
  );

  return await getAppServiceById(workspace.id, serviceId);
}

async function createAndStartAppContainers(
  record: AppServiceRecord,
  networkName: string
): Promise<void> {
  await fsp.mkdir(record.workDir, { recursive: true });
  await ensureImageAvailable(record.image);

  const usesIpAllowListPlugin = record.traefikRules.some(
    (r) => r.enabled && r.type === "ipAllowList"
  );
  if (usesIpAllowListPlugin) {
    await ensureTraefikCloudflarePluginEnabled().catch(() => {});
  }

  if (record.domains.length > 0 && networkName) {
    await ensureTraefikConnectedToNetwork(networkName);
  }

  const replicas = normalizeReplicas(record.replicas, false);
  const baseEnvList = record.env
    .filter((e) => e.key !== "STARLIGHT_REPLICA_TOTAL" && e.key !== "STARLIGHT_REPLICA_ID")
    .map((e) => `${e.key}=${e.value}`);
  const cmd = splitShellCommand(record.command);
  const containerWorkDir = normalizeContainerWorkDir(record.containerWorkDir);
  const exportedPorts = normalizeExportedPorts(record.exportedPorts, false);
  const resources = normalizeAppServiceResources(record.resources, false);
  const gpuHostConfig = await buildDockerGpuHostConfig(Boolean(record.gpuAccess));

  const createdContainers: any[] = [];

  try {
    for (let replicaId = 1; replicaId <= replicas; replicaId++) {
      const cName = replicaContainerName(record.containerName, replicas, replicaId);
      const labels = buildTraefikLabels(record, networkName, replicaId, replicas);
      const envList = [
        ...baseEnvList,
        `STARLIGHT_REPLICA_TOTAL=${replicas}`,
        `STARLIGHT_REPLICA_ID=${replicaId}`,
      ];

      const exposedPorts: Record<string, Record<string, never>> = {};
      const portBindings: Record<string, Array<{ HostIp: string; HostPort: string }>> = {};

      for (const mapping of exportedPorts) {
        // Quando há múltiplas réplicas, portas fixas no host só podem ser vinculadas na réplica 1
        // (portas automáticas/efêmeras com hostPort === 0 podem ser atribuídas a cada réplica).
        if (replicas > 1 && mapping.hostPort > 0 && replicaId > 1) {
          continue;
        }
        const portKey = `${mapping.containerPort}/${mapping.protocol}`;
        exposedPorts[portKey] = {};
        if (!portBindings[portKey]) {
          portBindings[portKey] = [];
        }
        portBindings[portKey].push({
          HostIp: mapping.hostIp,
          HostPort: mapping.hostPort > 0 ? String(mapping.hostPort) : "",
        });
      }

      const hasExposedPorts = Object.keys(exposedPorts).length > 0;
      const hostConfig: Record<string, any> = {
        Init: true,
        Binds: [`${record.workDir}:${containerWorkDir}`],
        ...(hasExposedPorts ? { PortBindings: portBindings } : {}),
        RestartPolicy: { Name: "unless-stopped" },
      };

      if (resources.cpuLimit !== null) {
        hostConfig.NanoCpus = Math.round(resources.cpuLimit * 1_000_000_000);
      }
      if (resources.cpuReservation !== null) {
        hostConfig.CpuShares = Math.max(
          2,
          Math.min(262144, Math.round(resources.cpuReservation * 1024))
        );
      }
      if (resources.memoryLimitMb !== null) {
        hostConfig.Memory = resources.memoryLimitMb * 1024 * 1024;
        if (resources.memorySwapMb !== null) {
          hostConfig.MemorySwap =
            (resources.memoryLimitMb + resources.memorySwapMb) * 1024 * 1024;
        }
      }
      if (resources.memoryReservationMb !== null) {
        hostConfig.MemoryReservation = resources.memoryReservationMb * 1024 * 1024;
      }
      if (resources.pidsLimit !== null) {
        hostConfig.PidsLimit = resources.pidsLimit;
      }
      if (resources.shmSizeMb !== null) {
        hostConfig.ShmSize = resources.shmSizeMb * 1024 * 1024;
      }
      if (gpuHostConfig.Devices && gpuHostConfig.Devices.length > 0) {
        hostConfig.Devices = gpuHostConfig.Devices;
      }
      if (gpuHostConfig.GroupAdd && gpuHostConfig.GroupAdd.length > 0) {
        hostConfig.GroupAdd = gpuHostConfig.GroupAdd;
      }
      if (gpuHostConfig.DeviceRequests && gpuHostConfig.DeviceRequests.length > 0) {
        hostConfig.DeviceRequests = gpuHostConfig.DeviceRequests;
      }

      const aliases =
        replicas > 1 ? [record.slug, `${record.slug}-${replicaId}`] : [record.slug];

      let container: any;
      try {
        container = await docker.createContainer({
          name: cName,
          Image: record.image,
          Cmd: cmd,
          WorkingDir: containerWorkDir,
          Env: envList,
          Labels: labels,
          OpenStdin: true,
          StdinOnce: false,
          AttachStdin: true,
          AttachStdout: true,
          AttachStderr: true,
          Tty: true,
          ...(hasExposedPorts ? { ExposedPorts: exposedPorts } : {}),
          HostConfig: hostConfig,
          NetworkingConfig: {
            EndpointsConfig: {
              [networkName]: {
                Aliases: aliases,
              },
            },
          },
        });
      } catch (err: any) {
        throw new RouteError(
          500,
          `Falha ao criar container (${cName}): ${err?.json?.message || err?.message || "erro"}`
        );
      }

      createdContainers.push(container);

      try {
        await container.start();
      } catch (err: any) {
        throw new RouteError(
          500,
          `Falha ao iniciar container (${cName}) (verifique se alguma porta exportada já está em uso no host): ${
            err?.json?.message || err?.message || "erro"
          }`
        );
      }
    }
  } catch (err) {
    for (const c of createdContainers) {
      await c.remove({ force: true }).catch(() => {});
    }
    throw err;
  }

  await removeLegacyTraefikYaml(record.id);
}

export async function toggleAppService(
  rawWorkspaceId: string,
  rawServiceId: string,
  enabled: boolean,
  recreate: boolean = false
): Promise<AppServiceDetails> {
  const workspace = await getWorkspaceById(rawWorkspaceId);
  const serviceId = assertValidServiceId(rawServiceId);
  const record = getDb().get(serviceDbKey(workspace.id, serviceId));

  if (!record) {
    throw new RouteError(404, "Serviço não encontrado neste workspace.");
  }

  const inspected = await inspectServiceReplicas(record, workspace.networkGroup.name);

  if (!enabled) {
    await Promise.all(
      inspected.existingContainerNames.map(async (cName) => {
        const info = await inspectContainerOptional(cName);
        if (info && info.State?.Running) {
          if (info.Id) markContainerManualStop(info.Id);
          try {
            await docker.getContainer(cName).stop({ t: 10 });
          } catch (err: any) {
            if (err?.statusCode !== 304) {
              throw new RouteError(
                500,
                `Falha ao parar serviço (${cName}): ${err?.json?.message || err?.message || "erro"}`
              );
            }
          }
        }
      })
    );
    return await getAppServiceById(workspace.id, serviceId);
  }

  const allExpectedExist = inspected.replicaStatuses.every((r) => r.exists);
  const needsRecreate = Boolean(
    recreate ||
      inspected.configOutdated ||
      inspected.hasStaleContainers ||
      !allExpectedExist
  );

  if (needsRecreate) {
    if (recreate) {
      markServiceRecreating(serviceId);
    }
    await Promise.all(
      inspected.existingContainerNames.map(async (cName) => {
        try {
          const info = await inspectContainerOptional(cName);
          if (info?.Id) markContainerSuppressedDie(info.Id);
          await docker.getContainer(cName).remove({ force: true });
        } catch (err: any) {
          if (err?.statusCode !== 404) {
            throw new RouteError(
              500,
              `Falha ao recriar container (${cName}): ${err?.json?.message || err?.message || "erro"}`
            );
          }
        }
      })
    );
    await createAndStartAppContainers(record, workspace.networkGroup.name);
    return await getAppServiceById(workspace.id, serviceId);
  }

  // Todas as réplicas esperadas existem e estão com o hash atualizado: inicia em paralelo
  await Promise.all(
    inspected.replicaStatuses.map(async (r) => {
      if (!r.running) {
        try {
          await docker.getContainer(r.containerName).start();
        } catch (err: any) {
          if (err?.statusCode !== 304) {
            throw new RouteError(
              500,
              `Falha ao iniciar réplica #${r.replicaId}: ${err?.json?.message || err?.message || "erro"}`
            );
          }
        }
      }
    })
  );

  await removeLegacyTraefikYaml(record.id);
  return await getAppServiceById(workspace.id, serviceId);
}

export async function deleteAppService(
  rawWorkspaceId: string,
  rawServiceId: string
): Promise<{ id: string; deleted: true }> {
  const workspace = await getWorkspaceById(rawWorkspaceId);
  const serviceId = assertValidServiceId(rawServiceId);
  const db = getDb();
  const key = serviceDbKey(workspace.id, serviceId);
  const record = db.get(key);

  if (!record) {
    throw new RouteError(404, "Serviço não encontrado neste workspace.");
  }

  const existingNames = await listExistingServiceContainerNames(record);
  for (const cName of existingNames) {
    try {
      const info = await inspectContainerOptional(cName);
      if (info?.Id) markContainerSuppressedDie(info.Id);
      await docker.getContainer(cName).remove({ force: true });
    } catch (err: any) {
      if (err?.statusCode !== 404) {
        throw new RouteError(
          500,
          `Falha ao remover container do serviço (${cName}): ${err?.json?.message || err?.message || "erro"}`
        );
      }
    }
  }

  // Remove também os containers auxiliares da IDE (runtime shell + servidor IDE), se existirem
  const ideContainer = `starlight_${workspace.id}_ide_${serviceId}`;
  const ideServerContainer = `starlight_${workspace.id}_ide_app_${serviceId}`;
  await Promise.all([
    docker.getContainer(ideContainer).remove({ force: true }).catch(() => {}),
    docker.getContainer(ideServerContainer).remove({ force: true }).catch(() => {}),
  ]);

  const serviceCertsDir = path.join(ROOT_DIR, "data", "certs", workspace.id, serviceId);
  await fsp.rm(serviceCertsDir, { recursive: true, force: true }).catch(() => {});

  await fsp.rm(traefikFilePath(record.id), { force: true }).catch(() => {});

  if (record.workDir && path.basename(record.workDir) === serviceId) {
    await fsp.rm(record.workDir, { recursive: true, force: true }).catch(() => {});
  }

  await db.remove(key);
  return { id: serviceId, deleted: true };
}

// =============================
// LOGS & STDIN (dockerode)
// =============================

const REPLICA_LOG_ANSI_COLORS = [
  "\x1b[36m", // cyan
  "\x1b[32m", // green
  "\x1b[33m", // yellow
  "\x1b[35m", // magenta
  "\x1b[34m", // blue
  "\x1b[91m", // bright red
  "\x1b[96m", // bright cyan
  "\x1b[92m", // bright green
];

function formatReplicaLogPrefix(replicaId: number): string {
  const color = REPLICA_LOG_ANSI_COLORS[(replicaId - 1) % REPLICA_LOG_ANSI_COLORS.length];
  return `${color}[replica-${replicaId}]\x1b[0m `;
}

async function resolveReplicaLogTargets(
  record: AppServiceRecord
): Promise<Array<{ replicaId: number; containerName: string }>> {
  const replicas = normalizeReplicas(record.replicas, false);
  const targets: Array<{ replicaId: number; containerName: string }> = [];

  for (let replicaId = 1; replicaId <= replicas; replicaId++) {
    const cName = replicaContainerName(record.containerName, replicas, replicaId);
    const info = await inspectContainerOptional(cName);
    if (info) {
      targets.push({ replicaId, containerName: cName });
    }
  }

  // Fallback para container legado caso ainda não tenha sido recriado após mudar réplicas
  if (targets.length === 0) {
    const legacyInfo = await inspectContainerOptional(record.containerName);
    if (legacyInfo) {
      targets.push({ replicaId: 1, containerName: record.containerName });
    }
  }

  return targets;
}

export async function getAppServiceLogs(
  rawWorkspaceId: string,
  rawServiceId: string,
  tail: number = 250
): Promise<string> {
  const workspaceId = assertValidWorkspaceId(rawWorkspaceId);
  const serviceId = assertValidServiceId(rawServiceId);
  const record = getDb().get(serviceDbKey(workspaceId, serviceId));
  if (!record) throw new RouteError(404, "Serviço não encontrado.");

  const targets = await resolveReplicaLogTargets(record);
  if (targets.length === 0) return "";

  const clampedTail = Math.min(1000, Math.max(10, tail));

  if (targets.length === 1 && normalizeReplicas(record.replicas, false) <= 1) {
    const buffer = (await docker.getContainer(targets[0].containerName).logs({
      stdout: true,
      stderr: true,
      tail: clampedTail,
      follow: false,
    })) as unknown as Buffer;

    return Buffer.isBuffer(buffer) ? buffer.toString("utf8") : String(buffer || "");
  }

  // Múltiplas réplicas: busca logs de todas em paralelo com timestamp para ordenar cronologicamente
  const perReplicaTail = Math.max(20, Math.ceil(clampedTail / targets.length));
  const entries: Array<{ ts: string; seq: number; line: string }> = [];
  let seq = 0;

  await Promise.all(
    targets.map(async (target) => {
      try {
        const buffer = (await docker.getContainer(target.containerName).logs({
          stdout: true,
          stderr: true,
          timestamps: true,
          tail: perReplicaTail,
          follow: false,
        })) as unknown as Buffer;
        const text = Buffer.isBuffer(buffer) ? buffer.toString("utf8") : String(buffer || "");
        const prefix = formatReplicaLogPrefix(target.replicaId);
        const lines = text.split(/\r?\n/);
        for (const rawLine of lines) {
          if (!rawLine) continue;
          const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\s(.*)$/.exec(rawLine);
          if (match) {
            entries.push({ ts: match[1], seq: seq++, line: `${prefix}${match[2]}` });
          } else {
            entries.push({ ts: "", seq: seq++, line: `${prefix}${rawLine}` });
          }
        }
      } catch {
        // ignora réplica indisponível
      }
    })
  );

  entries.sort((a, b) => {
    if (a.ts && b.ts && a.ts !== b.ts) return a.ts < b.ts ? -1 : 1;
    return a.seq - b.seq;
  });

  const sliced = entries.slice(-clampedTail);
  return sliced.length > 0 ? sliced.map((e) => e.line).join("\r\n") + "\r\n" : "";
}

export async function openAppServiceLogStream(
  rawWorkspaceId: string,
  rawServiceId: string,
  tail: number = 200
): Promise<NodeJS.ReadableStream | null> {
  const workspaceId = assertValidWorkspaceId(rawWorkspaceId);
  const serviceId = assertValidServiceId(rawServiceId);
  const record = getDb().get(serviceDbKey(workspaceId, serviceId));
  if (!record) throw new RouteError(404, "Serviço não encontrado.");

  const targets = await resolveReplicaLogTargets(record);
  if (targets.length === 0) return null;

  const clampedTail = Math.min(1000, Math.max(10, tail));

  if (targets.length === 1 && normalizeReplicas(record.replicas, false) <= 1) {
    const stream = await docker.getContainer(targets[0].containerName).logs({
      stdout: true,
      stderr: true,
      tail: clampedTail,
      follow: true,
    });

    return stream as unknown as NodeJS.ReadableStream;
  }

  // Multiplexa o stream de logs de TODAS as réplicas em um único stream SSE
  const output = new PassThrough();
  const underlyingStreams: NodeJS.ReadableStream[] = [];
  const flushTimers = new Set<NodeJS.Timeout>();
  let closed = false;
  let activeStreams = 0;

  const cleanupAll = () => {
    if (closed) return;
    closed = true;
    for (const t of flushTimers) clearTimeout(t);
    flushTimers.clear();
    for (const s of underlyingStreams) {
      try {
        (s as any).destroy?.();
      } catch {
        // ignore
      }
    }
    underlyingStreams.length = 0;
  };

  output.on("close", cleanupAll);
  output.on("error", cleanupAll);

  const perReplicaTail = Math.max(20, Math.ceil(clampedTail / targets.length));

  await Promise.all(
    targets.map(async (target) => {
      try {
        const s = (await docker.getContainer(target.containerName).logs({
          stdout: true,
          stderr: true,
          tail: perReplicaTail,
          follow: true,
        })) as unknown as NodeJS.ReadableStream;

        if (closed) {
          (s as any).destroy?.();
          return;
        }

        underlyingStreams.push(s);
        activeStreams++;

        const prefix = formatReplicaLogPrefix(target.replicaId);
        let pending = "";
        let pendingTimer: NodeJS.Timeout | null = null;

        const flushPending = () => {
          if (pendingTimer) {
            clearTimeout(pendingTimer);
            flushTimers.delete(pendingTimer);
            pendingTimer = null;
          }
          if (!closed && pending.length > 0) {
            output.write(`${prefix}${pending}\r\n`);
            pending = "";
          }
        };

        s.on("data", (chunk: Buffer | string) => {
          if (closed) return;
          const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
          if (!text) return;

          if (pendingTimer) {
            clearTimeout(pendingTimer);
            flushTimers.delete(pendingTimer);
            pendingTimer = null;
          }

          pending += text;
          const parts = pending.split(/\r?\n/);
          pending = parts.pop() || "";

          for (const line of parts) {
            if (!closed) {
              output.write(`${prefix}${line}\r\n`);
            }
          }

          if (pending.length > 0 && !closed) {
            pendingTimer = setTimeout(flushPending, 40);
            flushTimers.add(pendingTimer);
          }
        });

        const handleEnd = () => {
          flushPending();
          activeStreams--;
          if (activeStreams <= 0 && !closed) {
            output.end();
          }
        };

        s.on("end", handleEnd);
        s.on("error", handleEnd);
      } catch {
        // ignora réplica que falhou ao abrir logs
      }
    })
  );

  if (activeStreams === 0) {
    cleanupAll();
    return null;
  }

  return output;
}

export async function sendAppServiceStdin(
  rawWorkspaceId: string,
  rawServiceId: string,
  line: string
): Promise<{ sent: true }> {
  const workspaceId = assertValidWorkspaceId(rawWorkspaceId);
  const serviceId = assertValidServiceId(rawServiceId);
  const record = getDb().get(serviceDbKey(workspaceId, serviceId));
  if (!record) throw new RouteError(404, "Serviço não encontrado.");

  const primaryContainer = await resolvePrimaryContainerName(record);
  const info = await inspectContainerOptional(primaryContainer);
  if (!info || !info.State?.Running) {
    throw new RouteError(400, "O serviço precisa estar ligado para enviar entrada via stdin.");
  }

  const container = docker.getContainer(primaryContainer);
  const stream = await container.attach({
    stream: true,
    stdin: true,
    stdout: false,
    stderr: false,
    hijack: true,
  });

  await new Promise<void>((resolve, reject) => {
    stream.write(line + "\n", (err?: Error | null) => {
      if (err) {
        reject(err);
      } else {
        setTimeout(() => {
          try {
            stream.end();
          } catch {
            // ignore
          }
          resolve();
        }, 30);
      }
    });
  });

  return { sent: true };
}

// =============================
// GERENCIADOR DE CERTIFICADOS
// =============================

export async function createAppServiceCertificate(
  rawWorkspaceId: string,
  rawServiceId: string,
  input: { domain: string; type: "self-signed" | "letsencrypt"; days?: number }
): Promise<AppServiceCertificate> {
  const workspace = await getWorkspaceById(rawWorkspaceId);
  const serviceId = assertValidServiceId(rawServiceId);
  const db = getDb();
  const key = serviceDbKey(workspace.id, serviceId);
  const record = db.get(key);
  if (!record) throw new RouteError(404, "Serviço não encontrado.");

  const domain = (input.domain || "").trim().toLowerCase();
  if (!domain || !/^[a-z0-9.*-]{1,253}$/.test(domain)) {
    throw new RouteError(400, "Domínio inválido para geração de certificado.");
  }

  const certId = generateUuidV7Compact();
  // Armazena certificados em pasta privada do painel (FORA do workDir montado no container do usuário)
  // impedindo exploração via symlink malicioso em workDir/.certs.
  const certsRootDir = path.join(ROOT_DIR, "data", "certs");
  const serviceCertsDir = path.join(certsRootDir, workspace.id, serviceId);
  const certDir = path.join(serviceCertsDir, certId);
  const now = Date.now();
  let cert: AppServiceCertificate;

  if (input.type === "self-signed") {
    const days = Math.min(3650, Math.max(1, Number(input.days) || 365));
    await fsp.mkdir(certsRootDir, { recursive: true, mode: 0o700 });
    await fsp.mkdir(serviceCertsDir, { recursive: true, mode: 0o700 });
    await fsp.mkdir(certDir, { recursive: false, mode: 0o700 });

    const realCertsRoot = await fsp.realpath(certsRootDir);
    const realCertDir = await fsp.realpath(certDir);
    const certDirStat = await fsp.lstat(certDir);
    if (
      certDirStat.isSymbolicLink() ||
      !realCertDir.startsWith(realCertsRoot + path.sep)
    ) {
      throw new RouteError(403, "Diretório de certificado inválido (symlink não permitido).");
    }

    const keyPath = path.join(realCertDir, "key.pem");
    const certPath = path.join(realCertDir, "cert.pem");

    try {
      await execFileAsync(
        "openssl",
        [
          "req",
          "-x509",
          "-newkey",
          "rsa:2048",
          "-nodes",
          "-sha256",
          "-days",
          String(days),
          "-keyout",
          keyPath,
          "-out",
          certPath,
          "-subj",
          `/CN=${domain}`,
          "-addext",
          `subjectAltName=DNS:${domain}`,
        ],
        { timeout: 15000, signal: getShutdownAbortSignal() }
      );
      await fsp.chmod(keyPath, 0o600).catch(() => {});
    } catch (err: any) {
      await fsp.rm(certDir, { recursive: true, force: true }).catch(() => {});
      throw new RouteError(
        500,
        `Falha ao gerar certificado autoassinado: ${err?.stderr || err?.message || "erro"}`
      );
    }

    cert = {
      id: certId,
      domain,
      type: "self-signed",
      certPath,
      keyPath,
      status: "active",
      createdAt: now,
      expiresAt: now + days * 86400 * 1000,
      note: `Autoassinado (${days} dias) — servido ao Traefik via HTTP Provider interno (sem arquivos dinâmicos).`,
    };
  } else {
    // Let's Encrypt via Traefik ACME certResolver ("letsencrypt")
    cert = {
      id: certId,
      domain,
      type: "letsencrypt",
      certPath: "",
      keyPath: "",
      status: "active",
      createdAt: now,
      expiresAt: now + 90 * 86400 * 1000,
      note: "Configurado para emissão/renovação automática via Traefik ACME (certResolver: letsencrypt).",
    };
  }

  const nextDomains = record.domains.map((d) =>
    d.host === domain
      ? {
          ...d,
          https: true,
          certResolver:
            input.type === "letsencrypt" ? ("letsencrypt" as const) : ("custom" as const),
          certificateId: cert.id,
        }
      : d
  );

  const updated: AppServiceRecord = {
    ...record,
    domains: nextDomains,
    certificates: [cert, ...record.certificates],
    updatedAt: now,
  };

  await db.put(key, updated);
  await removeLegacyTraefikYaml(updated.id);

  if (input.type === "self-signed") {
    await ensureTraefikHttpTlsProviderEnabled().catch(() => {});
  }

  return cert;
}

export async function deleteAppServiceCertificate(
  rawWorkspaceId: string,
  rawServiceId: string,
  certId: string
): Promise<{ id: string; deleted: true }> {
  const workspace = await getWorkspaceById(rawWorkspaceId);
  const serviceId = assertValidServiceId(rawServiceId);
  const db = getDb();
  const key = serviceDbKey(workspace.id, serviceId);
  const record = db.get(key);
  if (!record) throw new RouteError(404, "Serviço não encontrado.");

  const target = record.certificates.find((c) => c.id === certId);
  if (!target) throw new RouteError(404, "Certificado não encontrado.");

  if (target.certPath) {
    const certDir = path.dirname(target.certPath);
    if (path.basename(certDir) === target.id) {
      try {
        const certDirLstat = await fsp.lstat(certDir);
        if (!certDirLstat.isSymbolicLink() && certDirLstat.isDirectory()) {
          const realCertDir = await fsp.realpath(certDir);
          const certsRootDir = path.join(ROOT_DIR, "data", "certs");
          let allowed = false;

          if (fs.existsSync(certsRootDir)) {
            const realCertsRoot = await fsp.realpath(certsRootDir);
            if (realCertDir.startsWith(realCertsRoot + path.sep)) {
              allowed = true;
            }
          }

          // Compatibilidade segura com certificados legados em workDir/.certs (sem seguir symlinks)
          if (!allowed && fs.existsSync(record.workDir)) {
            const legacyCertsBase = path.join(record.workDir, ".certs");
            const legacyBaseStat = await fsp.lstat(legacyCertsBase).catch(() => null);
            if (legacyBaseStat && !legacyBaseStat.isSymbolicLink() && legacyBaseStat.isDirectory()) {
              const realLegacyBase = await fsp.realpath(legacyCertsBase);
              const realWorkDir = await fsp.realpath(record.workDir);
              if (
                realLegacyBase.startsWith(realWorkDir + path.sep) &&
                realCertDir.startsWith(realLegacyBase + path.sep)
              ) {
                allowed = true;
              }
            }
          }

          if (allowed) {
            await fsp.rm(realCertDir, { recursive: true, force: true }).catch(() => {});
          }
        }
      } catch {
        // diretório já removido ou inacessível
      }
    }
  }

  const updated: AppServiceRecord = {
    ...record,
    certificates: record.certificates.filter((c) => c.id !== certId),
    domains: record.domains.map((d) =>
      d.certificateId === certId ? { ...d, certificateId: "", certResolver: "" } : d
    ),
    updatedAt: Date.now(),
  };

  await db.put(key, updated);
  await removeLegacyTraefikYaml(updated.id);

  return { id: certId, deleted: true };
}

// =============================
// GERENCIADOR GIT (CONTAINER ISOLADO SEM PRIVILÉGIOS)
// =============================

function validateSafeGitBranch(rawBranch: string): string {
  const branch = (rawBranch || "").trim();
  if (!branch) return "";
  if (
    branch.startsWith("-") ||
    branch.includes("..") ||
    branch.includes("\0") ||
    /[\s~^:?*[\]\\]/.test(branch)
  ) {
    throw new RouteError(400, "Nome de branch Git inválido.");
  }
  return branch;
}

async function readActualOriginRemoteUrl(workDir: string): Promise<string> {
  try {
    const res = await runIsolatedGit({
      workDir,
      args: ["remote", "get-url", "origin"],
      allowNetwork: false,
      readOnly: true,
      timeoutMs: 15_000,
    });
    return res.stdout.trim();
  } catch {
    return "";
  }
}

export async function getAppServiceGitStatus(
  rawWorkspaceId: string,
  rawServiceId: string
): Promise<GitStatusInfo> {
  const workspaceId = assertValidWorkspaceId(rawWorkspaceId);
  const serviceId = assertValidServiceId(rawServiceId);
  const record = getDb().get(serviceDbKey(workspaceId, serviceId));
  if (!record) throw new RouteError(404, "Serviço não encontrado.");

  const globalGit = getGlobalGitSettingsRaw();
  const savedRemoteUrl = (record.git.remoteUrl || "").trim();
  const tokenOnlyOnPush = record.git.tokenOnlyOnPush !== false;

  await fsp.mkdir(record.workDir, { recursive: true });
  const isRepo = fs.existsSync(path.join(record.workDir, ".git"));

  if (!isRepo) {
    return {
      isRepo: false,
      branch: record.git.branch || "main",
      remoteUrl: savedRemoteUrl,
      savedRemoteUrl,
      remoteMismatch: false,
      tokenOnlyOnPush,
      hasGlobalToken: globalGit.accessToken.length > 0,
      allowedTokenHost: globalGit.allowedHost,
      changes: [],
      commits: [],
      branches: [],
    };
  }

  const snapshot = await runIsolatedGitStatusBatch(record.workDir);
  const branch = snapshot.branch || record.git.branch || "main";
  const remoteUrl = snapshot.remoteUrl || savedRemoteUrl;
  const remoteMismatch = Boolean(
    savedRemoteUrl &&
      snapshot.remoteUrl &&
      normalizeComparableRemoteUrl(savedRemoteUrl) !==
        normalizeComparableRemoteUrl(snapshot.remoteUrl)
  );

  return {
    isRepo: true,
    branch,
    remoteUrl,
    savedRemoteUrl,
    remoteMismatch,
    tokenOnlyOnPush,
    hasGlobalToken: globalGit.accessToken.length > 0,
    allowedTokenHost: globalGit.allowedHost,
    changes: snapshot.changes,
    commits: snapshot.commits,
    branches: snapshot.branches,
  };
}

export async function runAppServiceGitAction(
  rawWorkspaceId: string,
  rawServiceId: string,
  input: {
    action:
      | "init"
      | "clone"
      | "fetch"
      | "pull"
      | "push"
      | "commit"
      | "checkout"
      | "setRemote"
      | "setTokenPolicy";
    remoteUrl?: string;
    branch?: string;
    message?: string;
    tokenOnlyOnPush?: boolean;
    sendToken?: boolean;
  }
): Promise<{ output: string; status: GitStatusInfo }> {
  const workspaceId = assertValidWorkspaceId(rawWorkspaceId);
  const serviceId = assertValidServiceId(rawServiceId);
  const db = getDb();
  const key = serviceDbKey(workspaceId, serviceId);
  const record = db.get(key);
  if (!record) throw new RouteError(404, "Serviço não encontrado.");

  await fsp.mkdir(record.workDir, { recursive: true });
  const tokenOnlyOnPush = record.git.tokenOnlyOnPush !== false;
  let output = "";

  if (input.action === "setTokenPolicy") {
    const nextTokenOnlyOnPush = input.tokenOnlyOnPush !== false;
    await db.put(key, {
      ...record,
      git: {
        ...record.git,
        tokenOnlyOnPush: nextTokenOnlyOnPush,
      },
      updatedAt: Date.now(),
    });
    output = nextTokenOnlyOnPush
      ? "Política de token atualizada: enviar token apenas ao editar o repositório (Push). Clone, Fetch e Pull não enviam token."
      : "Política de token atualizada: enviar token também em Clone, Fetch e Pull (restrito ao host configurado).";
  } else if (input.action === "init") {
    const res = await runIsolatedGit({
      workDir: record.workDir,
      args: ["init"],
      allowNetwork: false,
    });
    output = (res.stdout + "\n" + res.stderr).trim();
    if (input.remoteUrl && input.remoteUrl.trim()) {
      const safeUrl = validateSafeGitRemoteUrl(input.remoteUrl);
      await runIsolatedGit({
        workDir: record.workDir,
        args: ["remote", "add", "origin", "--", safeUrl],
        allowNetwork: false,
      }).catch(async () => {
        await runIsolatedGit({
          workDir: record.workDir,
          args: ["remote", "set-url", "origin", "--", safeUrl],
          allowNetwork: false,
        });
      });
      await db.put(key, {
        ...record,
        git: { ...record.git, remoteUrl: safeUrl },
        updatedAt: Date.now(),
      });
    }
  } else if (input.action === "clone") {
    const url = validateSafeGitRemoteUrl(input.remoteUrl || "");
    const existingEntries = (await fsp.readdir(record.workDir)).filter((e) => e !== ".certs");
    if (existingEntries.length > 0) {
      throw new RouteError(
        400,
        "A pasta do serviço não está vazia. Use Init + Remote ou limpe os arquivos antes de clonar."
      );
    }

    const safeBranch = validateSafeGitBranch(input.branch || "");
    const shouldSendToken =
      typeof input.sendToken === "boolean" ? input.sendToken : !tokenOnlyOnPush;

    const res = await runStagedGitClone({
      workDir: record.workDir,
      remoteUrl: url,
      branch: safeBranch || undefined,
      sendToken: shouldSendToken,
    });
    output = (res.stdout + "\n" + res.stderr).trim() || "Repositório clonado.";
    await db.put(key, {
      ...record,
      git: {
        ...record.git,
        remoteUrl: url,
        branch: safeBranch || record.git.branch || "main",
      },
      updatedAt: Date.now(),
    });
  } else if (input.action === "setRemote") {
    const url = validateSafeGitRemoteUrl(input.remoteUrl || "");
    try {
      await runIsolatedGit({
        workDir: record.workDir,
        args: ["remote", "set-url", "origin", "--", url],
        allowNetwork: false,
      });
    } catch {
      await runIsolatedGit({
        workDir: record.workDir,
        args: ["remote", "add", "origin", "--", url],
        allowNetwork: false,
      });
    }
    await db.put(key, {
      ...record,
      git: { ...record.git, remoteUrl: url },
      updatedAt: Date.now(),
    });
    output = `Remote origin configurado para ${url}`;
  } else if (input.action === "fetch") {
    const actualOrigin = await readActualOriginRemoteUrl(record.workDir);
    if (!actualOrigin) {
      throw new RouteError(400, "Nenhum remote 'origin' configurado neste repositório.");
    }
    validateSafeGitRemoteUrl(actualOrigin);

    const shouldSendToken =
      typeof input.sendToken === "boolean" ? input.sendToken : !tokenOnlyOnPush;

    const res = await runStagedGitFetch({
      workDir: record.workDir,
      remoteUrl: actualOrigin,
      expectedSavedRemoteUrl: record.git.remoteUrl,
      sendToken: shouldSendToken,
    });
    output = (res.stdout + "\n" + res.stderr).trim() || "Fetch concluído.";
  } else if (input.action === "pull") {
    const actualOrigin = await readActualOriginRemoteUrl(record.workDir);
    if (!actualOrigin) {
      throw new RouteError(400, "Nenhum remote 'origin' configurado neste repositório.");
    }
    validateSafeGitRemoteUrl(actualOrigin);

    const shouldSendToken =
      typeof input.sendToken === "boolean" ? input.sendToken : !tokenOnlyOnPush;
    const safeBranch = validateSafeGitBranch(input.branch || "");

    const res = await runStagedGitPull({
      workDir: record.workDir,
      remoteUrl: actualOrigin,
      expectedSavedRemoteUrl: record.git.remoteUrl,
      branch: safeBranch || undefined,
      sendToken: shouldSendToken,
    });
    output = (res.stdout + "\n" + res.stderr).trim() || "Pull concluído.";
  } else if (input.action === "commit") {
    const msg = (input.message || "").trim();
    if (!msg) throw new RouteError(400, "Informe a mensagem do commit.");
    const globalGit = getGlobalGitSettingsRaw();
    const gitUser = globalGit.userName || "Starlight Panel";
    const gitEmail = globalGit.userEmail || "panel@starlight.local";
    await runIsolatedGit({
      workDir: record.workDir,
      args: ["add", "-A"],
      allowNetwork: false,
    });
    const res = await runIsolatedGit({
      workDir: record.workDir,
      args: [
        "-c",
        `user.name=${gitUser}`,
        "-c",
        `user.email=${gitEmail}`,
        "commit",
        "-m",
        msg,
      ],
      allowNetwork: false,
    });
    output = (res.stdout + "\n" + res.stderr).trim();
  } else if (input.action === "push") {
    const actualOrigin = await readActualOriginRemoteUrl(record.workDir);
    if (!actualOrigin) {
      throw new RouteError(400, "Nenhum remote 'origin' configurado neste repositório.");
    }
    validateSafeGitRemoteUrl(actualOrigin);

    const shouldSendToken = input.sendToken !== false;
    const safeBranch = validateSafeGitBranch(input.branch || "");

    const res = await runStagedGitPush({
      workDir: record.workDir,
      remoteUrl: actualOrigin,
      expectedSavedRemoteUrl: record.git.remoteUrl,
      branch: safeBranch || undefined,
      sendToken: shouldSendToken,
    });
    output = (res.stdout + "\n" + res.stderr).trim() || "Push concluído.";
  } else if (input.action === "checkout") {
    const safeBranch = validateSafeGitBranch(input.branch || "");
    if (!safeBranch) throw new RouteError(400, "Informe o nome da branch.");
    try {
      const res = await runIsolatedGit({
        workDir: record.workDir,
        args: ["checkout", "--no-recurse-submodules", safeBranch],
        allowNetwork: false,
      });
      output = (res.stdout + "\n" + res.stderr).trim();
    } catch {
      const res = await runIsolatedGit({
        workDir: record.workDir,
        args: ["checkout", "--no-recurse-submodules", "-b", safeBranch],
        allowNetwork: false,
      });
      output = (res.stdout + "\n" + res.stderr).trim();
    }
    await db.put(key, {
      ...record,
      git: { ...record.git, branch: safeBranch },
      updatedAt: Date.now(),
    });
  }

  const status = await getAppServiceGitStatus(workspaceId, serviceId);
  if (["clone", "pull", "push", "commit", "checkout"].includes(input.action)) {
    void dispatchAppServiceWebhooks(
      workspaceId,
      serviceId,
      "service.git",
      `Ação Git "${input.action}" concluída na branch ${status.branch}.`
    );
  }
  return { output, status };
}

// =============================
// MÓDULO CRON (INPUT | CMD | URL)
// =============================

function parseCronField(
  field: string,
  min: number,
  max: number,
  normalizeSevenToZero: boolean = false
): Set<number> {
  const result = new Set<number>();
  const parts = field.split(",");

  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) {
      throw new RouteError(400, `Expressão cron inválida: segmento vazio em "${field}".`);
    }

    const stepSplit = part.split("/");
    if (stepSplit.length > 2) {
      throw new RouteError(400, `Expressão cron inválida: "${part}".`);
    }

    const rangeExpr = stepSplit[0];
    const step = stepSplit[1] !== undefined ? Number(stepSplit[1]) : 1;
    if (!Number.isInteger(step) || step <= 0) {
      throw new RouteError(400, `Passo cron inválido em "${part}".`);
    }

    let start = min;
    let end = max;

    if (rangeExpr === "*") {
      start = min;
      end = max;
    } else if (rangeExpr.includes("-")) {
      const [rawStart, rawEnd] = rangeExpr.split("-");
      start = Number(rawStart);
      end = Number(rawEnd);
      if (
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < min ||
        end > max ||
        start > end
      ) {
        throw new RouteError(400, `Intervalo cron inválido: "${part}".`);
      }
    } else {
      const val = Number(rangeExpr);
      if (!Number.isInteger(val) || val < min || val > max) {
        throw new RouteError(400, `Valor cron fora do intervalo (${min}-${max}): "${part}".`);
      }
      start = val;
      end = stepSplit[1] !== undefined ? max : val;
    }

    for (let v = start; v <= end; v += step) {
      result.add(normalizeSevenToZero && v === 7 ? 0 : v);
    }
  }

  return result;
}

export function parseCronSchedule(rawSchedule: string): {
  normalized: string;
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
} {
  const normalized = (rawSchedule || "").trim().replace(/\s+/g, " ");
  const fields = normalized.split(" ");
  if (fields.length !== 5) {
    throw new RouteError(
      400,
      "Expressão cron deve ter exatamente 5 campos: minuto hora dia-mês mês dia-semana (ex.: */5 * * * *)."
    );
  }

  return {
    normalized,
    minutes: parseCronField(fields[0], 0, 59),
    hours: parseCronField(fields[1], 0, 23),
    daysOfMonth: parseCronField(fields[2], 1, 31),
    months: parseCronField(fields[3], 1, 12),
    daysOfWeek: parseCronField(fields[4], 0, 7, true),
  };
}

export function matchesCronSchedule(schedule: string, date: Date): boolean {
  try {
    const parsed = parseCronSchedule(schedule);
    return (
      parsed.minutes.has(date.getMinutes()) &&
      parsed.hours.has(date.getHours()) &&
      parsed.daysOfMonth.has(date.getDate()) &&
      parsed.months.has(date.getMonth() + 1) &&
      parsed.daysOfWeek.has(date.getDay())
    );
  } catch {
    return false;
  }
}

async function execCommandInAppContainer(
  containerName: string,
  command: string
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const info = await inspectContainerOptional(containerName);
  if (!info || !info.State?.Running) {
    throw new RouteError(
      400,
      "O container do serviço precisa estar ligado para executar um Cron CMD."
    );
  }

  const container = docker.getContainer(containerName);
  const exec = await container.exec({
    Cmd: ["sh", "-c", command],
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

  const inspected = await exec.inspect();
  return {
    stdout: Buffer.concat(stdoutChunks).toString("utf8"),
    stderr: Buffer.concat(stderrChunks).toString("utf8"),
    exitCode: typeof inspected.ExitCode === "number" ? inspected.ExitCode : 0,
  };
}

export function listAppServiceCronJobs(
  rawWorkspaceId: string,
  rawServiceId: string
): AppServiceCronJob[] {
  const workspaceId = assertValidWorkspaceId(rawWorkspaceId);
  const serviceId = assertValidServiceId(rawServiceId);
  const record = getDb().get(serviceDbKey(workspaceId, serviceId));
  if (!record) throw new RouteError(404, "Serviço não encontrado.");
  return Array.isArray(record.cronJobs) ? record.cronJobs : [];
}

export async function createAppServiceCronJob(
  rawWorkspaceId: string,
  rawServiceId: string,
  input: {
    name: string;
    schedule: string;
    type: CronJobType;
    payload: string;
    httpMethod?: "GET" | "POST" | "PUT" | "DELETE";
    enabled?: boolean;
  }
): Promise<AppServiceCronJob> {
  const workspaceId = assertValidWorkspaceId(rawWorkspaceId);
  const serviceId = assertValidServiceId(rawServiceId);
  const db = getDb();
  const key = serviceDbKey(workspaceId, serviceId);
  const record = db.get(key);
  if (!record) throw new RouteError(404, "Serviço não encontrado.");

  const name = (input.name || "").trim();
  if (name.length < 1 || name.length > 80) {
    throw new RouteError(400, "Informe um nome válido para o cron (1–80 caracteres).");
  }

  const { normalized: schedule } = parseCronSchedule(input.schedule);
  const payload = (input.payload || "").trim();
  if (!payload) {
    throw new RouteError(400, "Informe o conteúdo/comando/URL a ser executado pelo cron.");
  }

  if (input.type === "URL" && !/^https?:\/\//i.test(payload)) {
    throw new RouteError(400, "Para cron do tipo URL, informe uma URL iniciando com http:// ou https://.");
  }

  const now = Date.now();
  const job: AppServiceCronJob = {
    id: generateUuidV7Compact(),
    name,
    schedule,
    type: input.type,
    payload,
    httpMethod: input.type === "URL" ? input.httpMethod || "GET" : undefined,
    enabled: input.enabled !== false,
    lastRunAt: null,
    lastStatus: "never",
    lastOutput: "",
    createdAt: now,
    updatedAt: now,
  };

  const existingJobs = Array.isArray(record.cronJobs) ? record.cronJobs : [];
  await db.put(key, {
    ...record,
    cronJobs: [job, ...existingJobs],
    updatedAt: now,
  });

  return job;
}

export async function updateAppServiceCronJob(
  rawWorkspaceId: string,
  rawServiceId: string,
  input: {
    jobId: string;
    name?: string;
    schedule?: string;
    type?: CronJobType;
    payload?: string;
    httpMethod?: "GET" | "POST" | "PUT" | "DELETE";
    enabled?: boolean;
  }
): Promise<AppServiceCronJob> {
  const workspaceId = assertValidWorkspaceId(rawWorkspaceId);
  const serviceId = assertValidServiceId(rawServiceId);
  const db = getDb();
  const key = serviceDbKey(workspaceId, serviceId);
  const record = db.get(key);
  if (!record) throw new RouteError(404, "Serviço não encontrado.");

  const existingJobs = Array.isArray(record.cronJobs) ? record.cronJobs : [];
  const target = existingJobs.find((j) => j.id === input.jobId);
  if (!target) throw new RouteError(404, "Cron job não encontrado.");

  const nextType = input.type ?? target.type;
  const nextSchedule =
    input.schedule !== undefined
      ? parseCronSchedule(input.schedule).normalized
      : target.schedule;
  const nextPayload =
    input.payload !== undefined ? input.payload.trim() : target.payload;
  const nextName = input.name !== undefined ? input.name.trim() : target.name;

  if (!nextName) throw new RouteError(400, "Nome do cron não pode ficar vazio.");
  if (!nextPayload) throw new RouteError(400, "Conteúdo do cron não pode ficar vazio.");
  if (nextType === "URL" && !/^https?:\/\//i.test(nextPayload)) {
    throw new RouteError(400, "Para cron do tipo URL, informe http:// ou https://.");
  }

  const now = Date.now();
  const updatedJob: AppServiceCronJob = {
    ...target,
    name: nextName,
    schedule: nextSchedule,
    type: nextType,
    payload: nextPayload,
    httpMethod:
      nextType === "URL" ? input.httpMethod ?? target.httpMethod ?? "GET" : undefined,
    enabled: input.enabled !== undefined ? Boolean(input.enabled) : target.enabled,
    updatedAt: now,
  };

  await db.put(key, {
    ...record,
    cronJobs: existingJobs.map((j) => (j.id === target.id ? updatedJob : j)),
    updatedAt: now,
  });

  return updatedJob;
}

export async function deleteAppServiceCronJob(
  rawWorkspaceId: string,
  rawServiceId: string,
  jobId: string
): Promise<{ id: string; deleted: true }> {
  const workspaceId = assertValidWorkspaceId(rawWorkspaceId);
  const serviceId = assertValidServiceId(rawServiceId);
  const db = getDb();
  const key = serviceDbKey(workspaceId, serviceId);
  const record = db.get(key);
  if (!record) throw new RouteError(404, "Serviço não encontrado.");

  const existingJobs = Array.isArray(record.cronJobs) ? record.cronJobs : [];
  if (!existingJobs.some((j) => j.id === jobId)) {
    throw new RouteError(404, "Cron job não encontrado.");
  }

  await db.put(key, {
    ...record,
    cronJobs: existingJobs.filter((j) => j.id !== jobId),
    updatedAt: Date.now(),
  });

  return { id: jobId, deleted: true };
}

export async function runAppServiceCronJob(
  rawWorkspaceId: string,
  rawServiceId: string,
  jobId: string
): Promise<AppServiceCronJob> {
  const workspaceId = assertValidWorkspaceId(rawWorkspaceId);
  const serviceId = assertValidServiceId(rawServiceId);
  const db = getDb();
  const key = serviceDbKey(workspaceId, serviceId);
  const record = db.get(key);
  if (!record) throw new RouteError(404, "Serviço não encontrado.");

  const existingJobs = Array.isArray(record.cronJobs) ? record.cronJobs : [];
  const job = existingJobs.find((j) => j.id === jobId);
  if (!job) throw new RouteError(404, "Cron job não encontrado.");

  let status: "success" | "error" = "success";
  let output = "";

  try {
    if (job.type === "INPUT") {
      await sendAppServiceStdin(workspaceId, serviceId, job.payload);
      output = `Enviado para stdin: ${job.payload}`;
    } else if (job.type === "CMD") {
      const primaryContainer = await resolvePrimaryContainerName(record);
      const execRes = await execCommandInAppContainer(primaryContainer, job.payload);
      const combined = [execRes.stdout, execRes.stderr]
        .filter((s) => s.trim().length > 0)
        .join("\n")
        .trim();
      output = combined || `(exit code ${execRes.exitCode})`;
      if (execRes.exitCode !== 0) {
        status = "error";
      }
    } else if (job.type === "URL") {
      const method = job.httpMethod || "GET";
      const res = await fetch(job.payload, {
        method,
        signal: AbortSignal.timeout(15000),
      });
      const text = (await res.text().catch(() => "")).slice(0, 1500);
      output = `HTTP ${res.status} ${res.statusText}${text ? `\n${text}` : ""}`;
      if (!res.ok) {
        status = "error";
      }
    }
  } catch (err: any) {
    status = "error";
    output = err?.message || "Erro desconhecido ao executar cron.";
  }

  const now = Date.now();
  const latestRecord = db.get(key) || record;
  const latestJobs = Array.isArray(latestRecord.cronJobs) ? latestRecord.cronJobs : [];
  const updatedJob: AppServiceCronJob = {
    ...job,
    lastRunAt: now,
    lastStatus: status,
    lastOutput: output.slice(0, 4000),
    updatedAt: now,
  };

  await db.put(key, {
    ...latestRecord,
    cronJobs: latestJobs.map((j) => (j.id === job.id ? updatedJob : j)),
    updatedAt: now,
  });

  void dispatchAppServiceWebhooks(
    workspaceId,
    serviceId,
    "service.cron",
    `Cron "${job.name}" finalizado (${status}): ${output.slice(0, 240)}`
  );

  return updatedJob;
}

// =============================
// MÓDULO WEBHOOK (MÚLTIPLAS URLS + DISCORD EMBED)
// =============================

export function listAppServiceWebhooks(
  rawWorkspaceId: string,
  rawServiceId: string
): AppServiceWebhook[] {
  const workspaceId = assertValidWorkspaceId(rawWorkspaceId);
  const serviceId = assertValidServiceId(rawServiceId);
  const record = getDb().get(serviceDbKey(workspaceId, serviceId));
  if (!record) throw new RouteError(404, "Serviço não encontrado.");
  return Array.isArray(record.webhooks) ? record.webhooks : [];
}

export async function createAppServiceWebhook(
  rawWorkspaceId: string,
  rawServiceId: string,
  input: {
    name: string;
    urls: string[];
    enabled?: boolean;
    events?: string[];
    discordMode?: boolean;
    discord?: Partial<DiscordWebhookConfig>;
  }
): Promise<AppServiceWebhook> {
  const workspaceId = assertValidWorkspaceId(rawWorkspaceId);
  const serviceId = assertValidServiceId(rawServiceId);
  const db = getDb();
  const key = serviceDbKey(workspaceId, serviceId);
  const record = db.get(key);
  if (!record) throw new RouteError(404, "Serviço não encontrado.");

  const name = (input.name || "").trim();
  if (name.length < 1 || name.length > 80) {
    throw new RouteError(400, "Informe um nome válido para o webhook (1–80 caracteres).");
  }

  const urls = normalizeWebhookUrls(input.urls);
  const events = normalizeWebhookEvents(input.events);
  const discordMode = Boolean(input.discordMode);
  const discord = normalizeDiscordWebhookConfig(input.discord);

  const now = Date.now();
  const webhook: AppServiceWebhook = {
    id: generateUuidV7Compact(),
    name,
    urls,
    enabled: input.enabled !== false,
    events,
    discordMode,
    discord,
    lastSentAt: null,
    lastStatus: "never",
    lastResult: "",
    createdAt: now,
    updatedAt: now,
  };

  const existing = Array.isArray(record.webhooks) ? record.webhooks : [];
  await db.put(key, {
    ...record,
    webhooks: [webhook, ...existing],
    updatedAt: now,
  });

  return webhook;
}

export async function updateAppServiceWebhook(
  rawWorkspaceId: string,
  rawServiceId: string,
  input: {
    webhookId: string;
    name?: string;
    urls?: string[];
    enabled?: boolean;
    events?: string[];
    discordMode?: boolean;
    discord?: Partial<DiscordWebhookConfig>;
  }
): Promise<AppServiceWebhook> {
  const workspaceId = assertValidWorkspaceId(rawWorkspaceId);
  const serviceId = assertValidServiceId(rawServiceId);
  const db = getDb();
  const key = serviceDbKey(workspaceId, serviceId);
  const record = db.get(key);
  if (!record) throw new RouteError(404, "Serviço não encontrado.");

  const webhooks = Array.isArray(record.webhooks) ? record.webhooks : [];
  const target = webhooks.find((w) => w.id === input.webhookId);
  if (!target) throw new RouteError(404, "Webhook não encontrado.");

  const nextName = input.name !== undefined ? input.name.trim() : target.name;
  if (nextName.length < 1 || nextName.length > 80) {
    throw new RouteError(400, "Informe um nome válido para o webhook (1–80 caracteres).");
  }

  const nextUrls =
    input.urls !== undefined ? normalizeWebhookUrls(input.urls) : target.urls;
  const nextEvents =
    input.events !== undefined ? normalizeWebhookEvents(input.events) : target.events;
  const nextDiscordMode =
    input.discordMode !== undefined ? Boolean(input.discordMode) : target.discordMode;
  const nextDiscord =
    input.discord !== undefined
      ? normalizeDiscordWebhookConfig(input.discord, target.discord)
      : target.discord;

  const now = Date.now();
  const updated: AppServiceWebhook = {
    ...target,
    name: nextName,
    urls: nextUrls,
    enabled: input.enabled !== undefined ? Boolean(input.enabled) : target.enabled,
    events: nextEvents,
    discordMode: nextDiscordMode,
    discord: nextDiscord,
    updatedAt: now,
  };

  await db.put(key, {
    ...record,
    webhooks: webhooks.map((w) => (w.id === target.id ? updated : w)),
    updatedAt: now,
  });

  return updated;
}

export async function deleteAppServiceWebhook(
  rawWorkspaceId: string,
  rawServiceId: string,
  webhookId: string
): Promise<{ id: string; deleted: true }> {
  const workspaceId = assertValidWorkspaceId(rawWorkspaceId);
  const serviceId = assertValidServiceId(rawServiceId);
  const db = getDb();
  const key = serviceDbKey(workspaceId, serviceId);
  const record = db.get(key);
  if (!record) throw new RouteError(404, "Serviço não encontrado.");

  const webhooks = Array.isArray(record.webhooks) ? record.webhooks : [];
  if (!webhooks.some((w) => w.id === webhookId)) {
    throw new RouteError(404, "Webhook não encontrado.");
  }

  await db.put(key, {
    ...record,
    webhooks: webhooks.filter((w) => w.id !== webhookId),
    updatedAt: Date.now(),
  });

  return { id: webhookId, deleted: true };
}

export async function testAppServiceWebhook(
  rawWorkspaceId: string,
  rawServiceId: string,
  webhookId: string,
  customDetails?: string
): Promise<{ webhook: AppServiceWebhook; delivery: WebhookDeliverySummary }> {
  const workspaceId = assertValidWorkspaceId(rawWorkspaceId);
  const serviceId = assertValidServiceId(rawServiceId);
  const db = getDb();
  const key = serviceDbKey(workspaceId, serviceId);
  const record = db.get(key);
  if (!record) throw new RouteError(404, "Serviço não encontrado.");

  const webhooks = Array.isArray(record.webhooks) ? record.webhooks : [];
  const target = webhooks.find((w) => w.id === webhookId);
  if (!target) throw new RouteError(404, "Webhook não encontrado.");

  const ws = getWorkspaceRecordFast(workspaceId);
  const delivery = await deliverWebhookToUrls(target, {
    event: "service.test",
    workspaceId: ws.id,
    workspaceName: ws.name,
    serviceId: record.id,
    serviceName: record.name,
    serviceSlug: record.slug,
    serviceImage: record.image,
    details:
      (customDetails || "").trim() ||
      `Notificação manual enviada pelo módulo Webhook do serviço "${record.name}".`,
  });

  const now = Date.now();
  const latestRecord = db.get(key) || record;
  const latestWebhooks = Array.isArray(latestRecord.webhooks) ? latestRecord.webhooks : [];
  const updated: AppServiceWebhook = {
    ...target,
    lastSentAt: now,
    lastStatus: delivery.overallStatus,
    lastResult: delivery.summary,
    updatedAt: now,
  };

  await db.put(key, {
    ...latestRecord,
    webhooks: latestWebhooks.map((w) => (w.id === target.id ? updated : w)),
    updatedAt: now,
  });

  return { webhook: updated, delivery };
}

export async function dispatchAppServiceWebhooks(
  rawWorkspaceId: string,
  rawServiceId: string,
  event: WebhookEventType,
  details?: string,
  options?: { fallbackEvent?: WebhookEventType }
): Promise<void> {
  try {
    const workspaceId = assertValidWorkspaceId(rawWorkspaceId);
    const serviceId = assertValidServiceId(rawServiceId);
    const db = getDb();
    const key = serviceDbKey(workspaceId, serviceId);
    const record = db.get(key);
    if (!record) return;

    const webhooks = Array.isArray(record.webhooks) ? record.webhooks : [];
    const fallbackEvent = options?.fallbackEvent;
    const matchedEntries: Array<{ webhook: AppServiceWebhook; effectiveEvent: WebhookEventType }> = [];

    for (const w of webhooks) {
      if (!w.enabled || !Array.isArray(w.events)) continue;
      if (w.events.includes(event)) {
        matchedEntries.push({ webhook: w, effectiveEvent: event });
      } else if (fallbackEvent && w.events.includes(fallbackEvent)) {
        matchedEntries.push({ webhook: w, effectiveEvent: fallbackEvent });
      }
    }
    if (matchedEntries.length === 0) return;

    const ws = getWorkspaceRecordFast(workspaceId);
    const resultsById = new Map<string, { status: "success" | "partial" | "error"; summary: string; ts: number }>();

    await Promise.all(
      matchedEntries.map(async ({ webhook: wh, effectiveEvent }) => {
        try {
          const delivery = await deliverWebhookToUrls(wh, {
            event: effectiveEvent,
            workspaceId: ws.id,
            workspaceName: ws.name,
            serviceId: record.id,
            serviceName: record.name,
            serviceSlug: record.slug,
            serviceImage: record.image,
            details: details || "",
          });
          resultsById.set(wh.id, {
            status: delivery.overallStatus,
            summary: delivery.summary,
            ts: Date.now(),
          });
        } catch (err: any) {
          resultsById.set(wh.id, {
            status: "error",
            summary: err?.message || "Erro ao disparar webhook",
            ts: Date.now(),
          });
        }
      })
    );

    const latestRecord = db.get(key);
    if (!latestRecord || !Array.isArray(latestRecord.webhooks)) return;
    const now = Date.now();
    await db.put(key, {
      ...latestRecord,
      webhooks: latestRecord.webhooks.map((w) => {
        const res = resultsById.get(w.id);
        if (!res) return w;
        return {
          ...w,
          lastSentAt: res.ts,
          lastStatus: res.status,
          lastResult: res.summary,
          updatedAt: res.ts,
        };
      }),
      updatedAt: now,
    });
  } catch (err) {
    console.error("[webhook] Erro ao despachar notificações:", err);
  }
}

// ===========================================================
// WATCHER EM TEMPO REAL NO SOCKET DOCKER (start / die / oom)
// Notifica webhooks inclusive em crashes e reinícios automáticos
// ===========================================================

const manualStopContainers = new Map<string, number>();
const suppressedDieContainers = new Map<string, number>();
const recreatingServiceIds = new Map<string, number>();
const oomContainers = new Map<string, number>();
const lastDieByContainer = new Map<string, { ts: number; exitCode: string; oom: boolean }>();

function pruneExpiringMap<T>(map: Map<string, T>, getTs: (v: T) => number, maxAgeMs: number): void {
  const cutoff = Date.now() - maxAgeMs;
  for (const [k, v] of map.entries()) {
    if (getTs(v) < cutoff) map.delete(k);
  }
}

function markContainerManualStop(containerId: string): void {
  pruneExpiringMap(manualStopContainers, (v) => v, 30_000);
  manualStopContainers.set(containerId, Date.now());
}

function markContainerSuppressedDie(containerId: string): void {
  pruneExpiringMap(suppressedDieContainers, (v) => v, 30_000);
  suppressedDieContainers.set(containerId, Date.now());
}

function markServiceRecreating(serviceId: string): void {
  pruneExpiringMap(recreatingServiceIds, (v) => v, 30_000);
  recreatingServiceIds.set(serviceId, Date.now());
}

function handleDockerContainerEvent(ev: any): void {
  if (!ev || ev.Type !== "container") return;
  const action = String(ev.Action || "");
  if (action !== "start" && action !== "die" && action !== "oom") return;

  const actor = ev.Actor || {};
  const attrs = actor.Attributes || {};
  const containerId = String(actor.ID || ev.id || "");
  const workspaceId = String(attrs["starlight.workspace"] || "");
  const serviceId = String(attrs["starlight.service"] || "");
  const category = String(attrs["starlight.category"] || "");
  if (category !== "app" || !workspaceId || !serviceId) return;

  const containerName = String(attrs.name || containerId.slice(0, 12));
  const replicaId = attrs["starlight.replica.id"] ? ` (réplica #${attrs["starlight.replica.id"]})` : "";

  if (action === "oom") {
    pruneExpiringMap(oomContainers, (v) => v, 60_000);
    if (containerId) oomContainers.set(containerId, Date.now());
    return;
  }

  if (action === "die") {
    if (containerId && suppressedDieContainers.has(containerId)) {
      suppressedDieContainers.delete(containerId);
      return;
    }

    const wasManualStop = Boolean(containerId && manualStopContainers.has(containerId));
    if (containerId) manualStopContainers.delete(containerId);

    const wasOom = Boolean(containerId && oomContainers.has(containerId));
    if (containerId) oomContainers.delete(containerId);

    const exitCode = String(attrs.exitCode ?? "0");
    if (containerId) {
      pruneExpiringMap(lastDieByContainer, (v) => v.ts, 120_000);
      lastDieByContainer.set(containerId, {
        ts: Date.now(),
        exitCode,
        oom: wasOom,
      });
    }

    let details: string;
    if (wasOom) {
      details = `Container "${containerName}"${replicaId} encerrado por falta de memória (OOMKilled, exitCode=${exitCode}).`;
    } else if (wasManualStop) {
      details = `Container "${containerName}"${replicaId} parado pelo painel (exitCode=${exitCode}).`;
    } else if (exitCode !== "0") {
      details = `Container "${containerName}"${replicaId} parou inesperadamente com erro (exitCode=${exitCode}).`;
    } else {
      details = `Container "${containerName}"${replicaId} parado (exitCode=0).`;
    }

    void dispatchAppServiceWebhooks(workspaceId, serviceId, "service.stop", details);
    return;
  }

  if (action === "start") {
    const isRecreate =
      recreatingServiceIds.has(serviceId) &&
      Date.now() - (recreatingServiceIds.get(serviceId) || 0) < 30_000;
    if (isRecreate) {
      recreatingServiceIds.delete(serviceId);
      void dispatchAppServiceWebhooks(
        workspaceId,
        serviceId,
        "service.restart",
        `Container "${containerName}"${replicaId} recriado e reiniciado.`,
        { fallbackEvent: "service.start" }
      );
      return;
    }

    const prevDie = containerId ? lastDieByContainer.get(containerId) : undefined;
    const isAutoCrashRestart = Boolean(
      prevDie &&
        Date.now() - prevDie.ts < 60_000 &&
        (prevDie.oom || prevDie.exitCode !== "0")
    );
    if (containerId && prevDie) {
      lastDieByContainer.delete(containerId);
    }

    if (isAutoCrashRestart && prevDie) {
      const reason = prevDie.oom
        ? `OOMKilled (exitCode=${prevDie.exitCode})`
        : `erro (exitCode=${prevDie.exitCode})`;
      void dispatchAppServiceWebhooks(
        workspaceId,
        serviceId,
        "service.restart",
        `Container "${containerName}"${replicaId} reiniciou automaticamente após ${reason}.`,
        { fallbackEvent: "service.start" }
      );
      return;
    }

    void dispatchAppServiceWebhooks(
      workspaceId,
      serviceId,
      "service.start",
      `Container "${containerName}"${replicaId} iniciado.`
    );
  }
}

let dockerEventsActive = false;
let dockerEventsStream: NodeJS.ReadableStream | null = null;
let dockerEventsReconnectTimer: NodeJS.Timeout | null = null;
let dockerEventsReconnectDelayMs = 1000;

async function connectDockerEventWatcherLoop(): Promise<void> {
  if (!dockerEventsActive || getShutdownAbortSignal().aborted) return;

  try {
    const stream = (await docker.getEvents({
      filters: {
        type: ["container"],
        event: ["start", "die", "oom"],
        label: ["starlight.category=app"],
      },
    })) as NodeJS.ReadableStream;

    if (!dockerEventsActive) {
      try {
        (stream as any).destroy?.();
      } catch {
        // ignore
      }
      return;
    }

    dockerEventsStream = stream;
    dockerEventsReconnectDelayMs = 1000;
    let buffer = "";

    const scheduleReconnect = () => {
      if (dockerEventsStream === stream) {
        dockerEventsStream = null;
      }
      if (!dockerEventsActive || getShutdownAbortSignal().aborted) return;
      if (dockerEventsReconnectTimer) return;
      const delay = dockerEventsReconnectDelayMs;
      dockerEventsReconnectDelayMs = Math.min(10_000, dockerEventsReconnectDelayMs * 2);
      dockerEventsReconnectTimer = setTimeout(() => {
        dockerEventsReconnectTimer = null;
        void connectDockerEventWatcherLoop();
      }, delay);
      dockerEventsReconnectTimer.unref();
    };

    stream.on("data", (chunk: Buffer | string) => {
      buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      let nl = buffer.indexOf("\n");
      while (nl !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line) {
          try {
            handleDockerContainerEvent(JSON.parse(line));
          } catch {
            // ignora linha malformada
          }
        }
        nl = buffer.indexOf("\n");
      }
    });

    stream.on("end", scheduleReconnect);
    stream.on("close", scheduleReconnect);
    stream.on("error", scheduleReconnect);
  } catch (err) {
    if (!dockerEventsActive || getShutdownAbortSignal().aborted) return;
    if (!dockerEventsReconnectTimer) {
      const delay = dockerEventsReconnectDelayMs;
      dockerEventsReconnectDelayMs = Math.min(10_000, dockerEventsReconnectDelayMs * 2);
      dockerEventsReconnectTimer = setTimeout(() => {
        dockerEventsReconnectTimer = null;
        void connectDockerEventWatcherLoop();
      }, delay);
      dockerEventsReconnectTimer.unref();
    }
  }
}

export function startAppServicesDockerEventWatcher(): void {
  if (dockerEventsActive) return;
  dockerEventsActive = true;
  dockerEventsReconnectDelayMs = 1000;
  registerShutdownHook(stopAppServicesDockerEventWatcher);
  void connectDockerEventWatcherLoop();
}

export function stopAppServicesDockerEventWatcher(): void {
  dockerEventsActive = false;
  if (dockerEventsReconnectTimer) {
    clearTimeout(dockerEventsReconnectTimer);
    dockerEventsReconnectTimer = null;
  }
  if (dockerEventsStream) {
    try {
      (dockerEventsStream as any).destroy?.();
    } catch {
      // ignore
    }
    dockerEventsStream = null;
  }
}

let cronSchedulerTimer: NodeJS.Timeout | null = null;
let lastSchedulerMinute = -1;

export function startAppServicesCronScheduler(): void {
  if (cronSchedulerTimer) return;

  const tick = () => {
    const now = new Date();
    const currentMinute = Math.floor(now.getTime() / 60000);
    if (currentMinute === lastSchedulerMinute) return;
    lastSchedulerMinute = currentMinute;

    try {
      const db = getDb();
      for (const { value } of db.getRange()) {
        if (!value || !Array.isArray(value.cronJobs) || value.cronJobs.length === 0) {
          continue;
        }
        for (const job of value.cronJobs) {
          if (!job.enabled) continue;
          if (matchesCronSchedule(job.schedule, now)) {
            void runAppServiceCronJob(value.workspaceId, value.id, job.id).catch((err) => {
              console.error(`[cron] Erro ao executar job ${job.id}:`, err);
            });
          }
        }
      }
    } catch (err) {
      console.error("[cron] Erro no ciclo do agendador:", err);
    }
  };

  cronSchedulerTimer = setInterval(tick, 10000);
  cronSchedulerTimer.unref();
  registerShutdownHook(stopAppServicesCronScheduler);
}

export function stopAppServicesCronScheduler(): void {
  if (cronSchedulerTimer) {
    clearInterval(cronSchedulerTimer);
    cronSchedulerTimer = null;
  }
}
