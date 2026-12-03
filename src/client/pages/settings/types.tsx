import React from "react";
import { navigate } from "../../lib/page";

export type BackupProviderType = "local" | "s3" | "webdav" | "sftp";

export interface BackupProviderPublic {
  id: string;
  name: string;
  type: BackupProviderType;
  isDefault: boolean;
  localDir?: string;
  s3Endpoint?: string;
  s3Region?: string;
  s3Bucket?: string;
  s3Prefix?: string;
  s3AccessKeyId?: string;
  hasS3Secret?: boolean;
  s3ForcePathStyle?: boolean;
  webdavUrl?: string;
  webdavUsername?: string;
  hasWebdavPassword?: boolean;
  webdavBasePath?: string;
  sftpHost?: string;
  sftpPort?: number;
  sftpUsername?: string;
  hasSftpPassword?: boolean;
  sftpRemoteDir?: string;
  sftpHostKey?: string;
  createdAt: number;
  updatedAt: number;
}

export interface GlobalGitSettingsPublic {
  userName: string;
  userEmail: string;
  hasAccessToken: boolean;
  accessTokenPreview: string;
  allowedHost: string;
  updatedAt: number;
}

export interface BackupRecordItem {
  id: string;
  kind: "app" | "database";
  workspaceId: string;
  serviceId?: string;
  serviceName?: string;
  engine?: string;
  database?: string;
  providerId: string;
  providerName: string;
  providerType: BackupProviderType;
  fileName: string;
  remoteKey: string;
  sizeBytes: number;
  note: string;
  createdAt: number;
}

export type SettingsModuleSlug = "backups" | "git" | "account";

export interface SettingsModuleDef {
  slug: SettingsModuleSlug;
  path: string;
  title: string;
  desc: string;
}

export var SETTINGS_MODULES: SettingsModuleDef[] = [
  {
    slug: "backups",
    path: "/settings/backups",
    title: "Provedores de Backup",
    desc: "Configure destinos globais de armazenamento",
  },
  {
    slug: "git",
    path: "/settings/git",
    title: "Configurações do Git",
    desc: "Defina configurações relacionadas ao GIT",
  },
  {
    slug: "account",
    path: "/settings/account",
    title: "Conta & Segurança",
    desc: "Altere dados do painel Starlight",
  },
];

export function formatBackupBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
  if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(2) + " MB";
  return (bytes / (1024 * 1024 * 1024)).toFixed(2) + " GB";
}

export function formatBackupDate(ts: number): string {
  if (!ts) return "—";
  try {
    return new Date(ts).toLocaleString("pt-BR");
  } catch {
    return String(ts);
  }
}

export function providerTypeLabel(type: BackupProviderType): string {
  if (type === "local") return "Local";
  if (type === "s3") return "S3 / R2 / MinIO";
  if (type === "webdav") return "WebDAV";
  if (type === "sftp") return "SFTP";
  return type;
}

export function providerDestinationSummary(p: BackupProviderPublic): string {
  if (p.type === "local") return p.localDir || "Armazenamento local";
  if (p.type === "s3") {
    return (
      "s3://" +
      (p.s3Bucket || "") +
      (p.s3Prefix ? "/" + p.s3Prefix : "") +
      " (" +
      (p.s3Region || "us-east-1") +
      ")"
    );
  }
  if (p.type === "webdav") {
    return (p.webdavUrl || "") + (p.webdavBasePath ? "/" + p.webdavBasePath : "");
  }
  if (p.type === "sftp") {
    return (
      (p.sftpUsername || "user") +
      "@" +
      (p.sftpHost || "") +
      ":" +
      String(p.sftpPort || 22) +
      (p.sftpRemoteDir || "/backups")
    );
  }
  return "—";
}

export function SettingsModuleIcon(props: { slug: SettingsModuleSlug }) {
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
  if (props.slug === "backups") {
    iconEl = (
      <svg {...svgProps}>
        <ellipse cx="12" cy="5" rx="9" ry="3" />
        <path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3" />
        <path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5" />
      </svg>
    );
  } else if (props.slug === "git") {
    iconEl = (
      <svg {...svgProps}>
        <line x1="6" y1="3" x2="6" y2="15" />
        <circle cx="18" cy="6" r="3" />
        <circle cx="6" cy="18" r="3" />
        <path d="M18 9a9 9 0 0 1-9 9" />
      </svg>
    );
  } else if (props.slug === "account") {
    iconEl = (
      <svg {...svgProps}>
        <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
        <circle cx="12" cy="7" r="4" />
      </svg>
    );
  }

  return (
    <span className={"app-module-icon settings-icon-" + props.slug}>{iconEl}</span>
  );
}

export function SettingsModuleHeader(props: {
  title: string;
  subtitle: string;
}) {
  return (
    <div>
      <div className="section-header clearfix">
        <div className="section-header-left">
          <h1 className="section-title">{props.title}</h1>
          <p className="section-desc">{props.subtitle}</p>
        </div>
        <div className="section-header-right">
          <a
            href="/settings"
            className="btn btn-secondary"
            onClick={function (e) {
              e.preventDefault();
              navigate("/settings");
            }}
          >
            ← Voltar às Configurações
          </a>
        </div>
      </div>

      <div className="dbm-breadcrumb">
        <a
          href="/settings"
          className="dbm-crumb-link"
          onClick={function (e) {
            e.preventDefault();
            navigate("/settings");
          }}
        >
          Configurações Globais
        </a>
        <span className="dbm-crumb-sep">›</span>
        <strong>{props.title}</strong>
      </div>
    </div>
  );
}
