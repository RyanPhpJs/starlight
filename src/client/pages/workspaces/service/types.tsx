import React from "react";
import { api, isAbortError } from "../../../lib/api";
import { navigate } from "../../../lib/page";
import type { ApiEnvelope } from "../types";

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
  targetScheme?: "http" | "https";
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

export type WebhookEventType =
  | "service.start"
  | "service.stop"
  | "service.restart"
  | "service.update"
  | "service.git"
  | "service.cron"
  | "service.backup"
  | "service.test";

export interface DiscordWebhookConfig {
  title: string;
  description: string;
  imageUrl: string;
  color: string;
}

export interface AppServiceWebhook {
  id: string;
  name: string;
  urls: string[];
  enabled: boolean;
  events: WebhookEventType[];
  discordMode: boolean;
  discord: DiscordWebhookConfig;
  lastSentAt: number | null;
  lastStatus: "never" | "success" | "partial" | "error";
  lastResult: string;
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

export interface DetectedGpuDevice {
  id: string;
  kind: "nvidia" | "amd-dgpu" | "amd-igpu" | "intel-igpu" | "intel-dgpu" | "generic-drm";
  kindLabel: string;
  vendor: string;
  name: string;
  driver: string;
  pciSlot: string;
  devicePaths: string[];
  dockerMethod: "nvidia-runtime" | "dri-devices" | "rocm-devices";
  supported: boolean;
  notes?: string;
}

export interface HostHardwareInfo {
  cpuCores: number;
  totalMemoryMb: number;
  freeMemoryMb: number;
  gpus: DetectedGpuDevice[];
  hasGpu: boolean;
  nvidiaContainerToolkit: boolean;
  primaryGpuSummary: string;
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

export interface AppServiceDetails {
  id: string;
  workspaceId: string;
  workspaceName: string;
  networkName: string;
  name: string;
  slug: string;
  containerName: string;
  workDir: string;
  containerWorkDir: string;
  image: string;
  command: string;
  internalPort?: number;
  replicas?: number;
  runningReplicas?: number;
  replicaStatuses?: AppServiceReplicaStatus[];
  exportedPorts: AppServicePortMapping[];
  activePorts: AppServiceActivePort[];
  resources?: AppServiceResources;
  gpuAccess?: boolean;
  ideType?: ServiceIdeType;
  hostHardware?: HostHardwareInfo;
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
  exists: boolean;
  running: boolean;
  state: string;
  containerId: string | null;
  ipv4: string;
  hostPort: number | null;
  traefikConfigPath: string;
  configOutdated?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface GitStatusInfo {
  isRepo: boolean;
  branch: string;
  remoteUrl: string;
  savedRemoteUrl?: string;
  remoteMismatch?: boolean;
  tokenOnlyOnPush?: boolean;
  hasGlobalToken?: boolean;
  allowedTokenHost?: string;
  changes: { code: string; file: string }[];
  commits: { hash: string; message: string; date: string }[];
  branches: string[];
}

export interface ManagedImageOption {
  id: string;
  imageRef: string;
}

export type ModuleSlug =
  | "env"
  | "domains"
  | "network"
  | "resources"
  | "config"
  | "traefik"
  | "cron"
  | "files"
  | "certs"
  | "git"
  | "backups"
  | "webhooks";

export interface ModuleCardDef {
  slug: ModuleSlug;
  title: string;
  desc: string;
}

export var MODULE_CARDS: ModuleCardDef[] = [
  {
    slug: "env",
    title: "Variáveis de Ambiente",
    desc: "Configure chaves e segredos injetados no container",
  },
  {
    slug: "domains",
    title: "Domínios",
    desc: "Vincule domínios e portas via Traefik (host)",
  },
  {
    slug: "network",
    title: "Rede",
    desc: "Defina quais portas do container serão exportadas para o host",
  },
  {
    slug: "resources",
    title: "Recursos",
    desc: "Defina núcleos de CPU, memória RAM (máxima e reservada), swap e PIDs",
  },
  {
    slug: "config",
    title: "Configurações",
    desc: "Defina imagem Docker, workdir, comando inicial, réplicas e GPU",
  },
  {
    slug: "traefik",
    title: "Regras Traefik",
    desc: "Rate limit, IP allow list, headers e middlewares",
  },
  {
    slug: "cron",
    title: "Cron",
    desc: "Agende tarefas periódicas via INPUT, CMD ou URL",
  },
  {
    slug: "files",
    title: "Editor de Arquivos",
    desc: "Navegue e edite os arquivos do serviço",
  },
  {
    slug: "certs",
    title: "Certificados SSL",
    desc: "Crie certificados Autoassinados ou Let's Encrypt",
  },
  {
    slug: "git",
    title: "Gerenciador Git",
    desc: "Clone, fetch, pull, commit, push e branches",
  },
  {
    slug: "backups",
    title: "Backups",
    desc: "Exporte arquivos (.tar.gz), salve em provedores globais e restaure",
  },
  {
    slug: "webhooks",
    title: "Webhook",
    desc: "Envie notificações para múltiplas URLs e Discord com embed personalizado",
  },
];

export function ModuleIcon(props: { slug: ModuleSlug }) {
  var svgProps = {
    xmlns: "http://www.w3.org/2000/svg",
    viewBox: "0 0 24 24",
    width: 20,
    height: 20,
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 2,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    className: "app-module-svg",
  };

  var iconEl: React.ReactNode = null;

  if (props.slug === "env") {
    // Key / Env icon
    iconEl = (
      <svg {...svgProps}>
        <circle cx="7.5" cy="15.5" r="4.5" />
        <path d="M21 2l-9.6 9.6" />
        <path d="M15.5 7.5l3 3" />
        <path d="M18 5l2.5 2.5" />
      </svg>
    );
  } else if (props.slug === "domains") {
    // Globe icon
    iconEl = (
      <svg {...svgProps}>
        <circle cx="12" cy="12" r="10" />
        <line x1="2" y1="12" x2="22" y2="12" />
        <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
      </svg>
    );
  } else if (props.slug === "network") {
    // Network / Port forwarding icon
    iconEl = (
      <svg {...svgProps}>
        <rect x="2" y="3" width="20" height="6" rx="1.5" />
        <rect x="2" y="15" width="20" height="6" rx="1.5" />
        <line x1="6" y1="6" x2="6.01" y2="6" />
        <line x1="6" y1="18" x2="6.01" y2="18" />
        <line x1="12" y1="9" x2="12" y2="15" />
        <polyline points="9 12 12 15 15 12" />
      </svg>
    );
  } else if (props.slug === "resources") {
    // CPU / Hardware resources icon
    iconEl = (
      <svg {...svgProps}>
        <rect x="4" y="4" width="16" height="16" rx="2" ry="2" />
        <rect x="9" y="9" width="6" height="6" />
        <line x1="9" y1="1" x2="9" y2="4" />
        <line x1="15" y1="1" x2="15" y2="4" />
        <line x1="9" y1="20" x2="9" y2="23" />
        <line x1="15" y1="20" x2="15" y2="23" />
        <line x1="20" y1="9" x2="23" y2="9" />
        <line x1="20" y1="14" x2="23" y2="14" />
        <line x1="1" y1="9" x2="4" y2="9" />
        <line x1="1" y1="14" x2="4" y2="14" />
      </svg>
    );
  } else if (props.slug === "config") {
    // Gear / Settings icon
    iconEl = (
      <svg {...svgProps}>
        <circle cx="12" cy="12" r="3" />
        <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
      </svg>
    );
  } else if (props.slug === "traefik") {
    // Shield / Traffic filter icon
    iconEl = (
      <svg {...svgProps}>
        <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
        <polyline points="9 12 11 14 15 10" />
      </svg>
    );
  } else if (props.slug === "cron") {
    // Clock / Cron icon
    iconEl = (
      <svg {...svgProps}>
        <circle cx="12" cy="12" r="10" />
        <polyline points="12 6 12 12 16 14" />
      </svg>
    );
  } else if (props.slug === "files") {
    // Folder icon
    iconEl = (
      <svg {...svgProps}>
        <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
      </svg>
    );
  } else if (props.slug === "certs") {
    // Padlock / SSL icon
    iconEl = (
      <svg {...svgProps}>
        <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
        <path d="M7 11V7a5 5 0 0 1 10 0v4" />
      </svg>
    );
  } else if (props.slug === "git") {
    // Git branch icon
    iconEl = (
      <svg {...svgProps}>
        <line x1="6" y1="3" x2="6" y2="15" />
        <circle cx="18" cy="6" r="3" />
        <circle cx="6" cy="18" r="3" />
        <path d="M18 9a9 9 0 0 1-9 9" />
      </svg>
    );
  } else if (props.slug === "backups") {
    // Archive / Backup box icon
    iconEl = (
      <svg {...svgProps}>
        <polyline points="21 8 21 21 3 21 3 8" />
        <rect x="1" y="3" width="22" height="5" />
        <line x1="10" y1="12" x2="14" y2="12" />
      </svg>
    );
  } else if (props.slug === "webhooks") {
    // Webhook / Bell notification icon
    iconEl = (
      <svg {...svgProps}>
        <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
        <path d="M13.73 21a2 2 0 0 1-3.46 0" />
      </svg>
    );
  }

  return (
    <span className={"app-module-icon app-icon-" + props.slug}>{iconEl}</span>
  );
}

export async function fetchServiceForModule(
  workspaceId: string,
  serviceId: string
): Promise<{ service: AppServiceDetails | null; error: string | null }> {
  try {
    var res = await api.get<ApiEnvelope<AppServiceDetails>>(
      "/workspaces/" + workspaceId + "/services/" + serviceId
    );
    return { service: res && res.data ? res.data : null, error: null };
  } catch (err: any) {
    if (isAbortError(err)) return { service: null, error: null };
    return {
      service: null,
      error: err && err.message ? err.message : "Erro ao carregar serviço.",
    };
  }
}

interface ServiceModuleHeaderProps {
  workspaceId: string;
  serviceId: string;
  serviceName: string;
  moduleTitle: string;
  moduleSubtitle: string;
  activeSlug: ModuleSlug;
}

export function ServiceModuleHeader(props: ServiceModuleHeaderProps) {
  var baseUrl =
    "/workspaces/" + props.workspaceId + "/services/" + props.serviceId;

  return (
    <div>
      <div className="section-header clearfix">
        <div className="section-header-left">
          <h1 className="section-title">
            {props.serviceName} — {props.moduleTitle}
          </h1>
          <p className="section-desc">{props.moduleSubtitle}</p>
        </div>
        <div className="section-header-right">
          <a
            href={baseUrl}
            className="btn btn-secondary"
            onClick={function (e) {
              e.preventDefault();
              navigate(baseUrl);
            }}
          >
            ← Voltar ao Console
          </a>
        </div>
      </div>

      <div className="dbm-breadcrumb">
        <a
          href={"/workspaces/" + props.workspaceId}
          className="dbm-crumb-link"
          onClick={function (e) {
            e.preventDefault();
            navigate("/workspaces/" + props.workspaceId);
          }}
        >
          Workspace
        </a>
        <span className="dbm-crumb-sep">›</span>
        <a
          href={baseUrl}
          className="dbm-crumb-link"
          onClick={function (e) {
            e.preventDefault();
            navigate(baseUrl);
          }}
        >
          {props.serviceName}
        </a>
        <span className="dbm-crumb-sep">›</span>
        <strong>{props.moduleTitle}</strong>
      </div>
    </div>
  );
}
