import React from "react";
import { api, isAbortError } from "../../lib/api";
import { navigate, Page } from "../../lib/page";
import type { ApiEnvelope } from "../workspaces/types";
import {
  SETTINGS_MODULES,
  SettingsModuleIcon,
  type BackupProviderPublic,
  type GlobalGitSettingsPublic,
} from "./types";

interface SettingsIndexViewProps {
  providers: BackupProviderPublic[];
  git: GlobalGitSettingsPublic | null;
  username: string;
}

function SettingsIndexView(props: SettingsIndexViewProps) {
  var defaultProvider =
    props.providers.find(function (p) {
      return p.isDefault;
    }) || props.providers[0];

  function getModuleSummary(slug: "backups" | "git" | "account"): string {
    if (slug === "backups") {
      if (!defaultProvider) return "Nenhum provedor configurado";
      return (
        props.providers.length +
        (props.providers.length === 1 ? " provedor" : " provedores") +
        " · Padrão: " +
        defaultProvider.name
      );
    }
    if (slug === "git") {
      if (!props.git) return "Não configurado";
      var parts: string[] = [];
      if (props.git.userName) parts.push(props.git.userName);
      if (props.git.hasAccessToken) parts.push("Token configurado");
      return parts.length > 0 ? parts.join(" · ") : "Usando identidade padrão";
    }
    return "Usuário atual: " + (props.username || "admin");
  }

  return (
    <div>
      <div className="section-header clearfix">
        <div className="section-header-left">
          <h1 className="section-title">Configurações Globais</h1>
          <p className="section-desc">
            Gerencie provedores globais de backup, credenciais do Git e a conta de acesso ao painel.
          </p>
        </div>
      </div>

      <div className="cpanel-section">
        <div className="cpanel-section-header clearfix">
          <div className="cpanel-section-title-wrap">
            <h2 className="cpanel-section-title">Módulos de Configuração</h2>
            <span className="cpanel-section-sub">
              Selecione um módulo para gerenciar configurações aplicadas globalmente no painel
            </span>
          </div>
          <span className="cpanel-section-count">
            {SETTINGS_MODULES.length} módulos
          </span>
        </div>

        <div className="cpanel-section-body">
          <div className="row clearfix">
            {SETTINGS_MODULES.map(function (mod) {
              return (
                <div className="ws-db-col" key={mod.slug}>
                  <a
                    href={mod.path}
                    className="ws-db-card"
                    onClick={function (e) {
                      e.preventDefault();
                      navigate(mod.path);
                    }}
                  >
                    <div className="ws-db-card-inner">
                      <div className="ws-db-logo-cell">
                        <SettingsModuleIcon slug={mod.slug} />
                      </div>
                      <div className="ws-db-info-cell">
                        <span className="ws-db-name">{mod.title}</span>
                        <span className="ws-db-meta">{mod.desc}</span>
                      </div>
                    </div>
                  </a>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

export default (
  <Page
    url="/settings"
    route={async () => {
      var providers: BackupProviderPublic[] = [];
      var git: GlobalGitSettingsPublic | null = null;
      var username = "admin";

      try {
        var results = await Promise.all([
          api.get<ApiEnvelope<{ providers: BackupProviderPublic[] }>>("/settings/backups"),
          api.get<ApiEnvelope<GlobalGitSettingsPublic>>("/settings/git"),
          api.get<ApiEnvelope<{ username: string }>>("/settings/account"),
        ]);
        if (results[0] && results[0].data && Array.isArray(results[0].data.providers)) {
          providers = results[0].data.providers;
        }
        if (results[1] && results[1].data) {
          git = results[1].data;
        }
        if (results[2] && results[2].data && results[2].data.username) {
          username = results[2].data.username;
        }
      } catch (err) {
        if (isAbortError(err)) {
          // ignore
        }
      }

      return function SettingsIndexPage() {
        return (
          <SettingsIndexView
            providers={providers}
            git={git}
            username={username}
          />
        );
      };
    }}
  />
);
