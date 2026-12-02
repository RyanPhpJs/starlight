import React, { useState } from "react";
import { api, isAbortError } from "../../lib/api";
import { Page } from "../../lib/page";
import type { ApiEnvelope } from "../workspaces/types";
import {
  formatBackupDate,
  SettingsModuleHeader,
  type GlobalGitSettingsPublic,
} from "./types";

function GitSettingsView(props: {
  initialGit: GlobalGitSettingsPublic;
  initialError: string | null;
}) {
  const [gitInfo, setGitInfo] = useState<GlobalGitSettingsPublic>(props.initialGit);
  const [userName, setUserName] = useState(props.initialGit.userName || "");
  const [userEmail, setUserEmail] = useState(props.initialGit.userEmail || "");
  const [accessToken, setAccessToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(props.initialError);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);

  function handleSave(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setInfoMsg(null);

    api
      .put<ApiEnvelope<GlobalGitSettingsPublic>>("/settings/git", {
        userName: userName.trim(),
        userEmail: userEmail.trim(),
        accessToken: accessToken.trim() ? accessToken.trim() : undefined,
      })
      .then(function (res) {
        if (res && res.data) {
          setGitInfo(res.data);
          setUserName(res.data.userName || "");
          setUserEmail(res.data.userEmail || "");
          setAccessToken("");
        }
        setInfoMsg("Configurações globais do Git salvas com sucesso.");
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao salvar configurações do Git.");
      })
      .then(function () {
        setBusy(false);
      });
  }

  function handleClearToken() {
    setBusy(true);
    setError(null);
    setInfoMsg(null);
    api
      .put<ApiEnvelope<GlobalGitSettingsPublic>>("/settings/git", {
        clearAccessToken: true,
      })
      .then(function (res) {
        if (res && res.data) {
          setGitInfo(res.data);
          setAccessToken("");
        }
        setInfoMsg("Access Token removido.");
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao remover Access Token.");
      })
      .then(function () {
        setBusy(false);
      });
  }

  return (
    <div>
      <SettingsModuleHeader
        title="Configurações do Git"
        subtitle="Credenciais e identidade aplicadas automaticamente em clone, fetch, pull, commit e push nos serviços."
      />

      {error ? (
        <div className="alert-error" role="alert">
          {error}
        </div>
      ) : null}

      {infoMsg ? (
        <div className="alert-success" role="status">
          {infoMsg}
        </div>
      ) : null}

      <div className="panel-card">
        <div className="module-header clearfix">
          <div className="dbm-head-left">
            <h2 className="module-title">Identidade e Autenticação HTTPS</h2>
            <p className="module-desc">
              {gitInfo.updatedAt
                ? "Última atualização: " + formatBackupDate(gitInfo.updatedAt)
                : "Ainda não personalizado (usando identidade padrão Starlight Panel)."}
            </p>
          </div>
        </div>

        <form onSubmit={handleSave}>
          <div className="row clearfix">
            <div className="col-2">
              <div className="form-group">
                <label className="form-label">Nome de Usuário (git user.name)</label>
                <input
                  type="text"
                  className="form-input"
                  placeholder="Ex.: João Silva"
                  value={userName}
                  onChange={function (e) {
                    setUserName(e.target.value);
                  }}
                  disabled={busy}
                />
              </div>
            </div>
            <div className="col-2">
              <div className="form-group">
                <label className="form-label">E-mail (git user.email)</label>
                <input
                  type="email"
                  className="form-input"
                  placeholder="Ex.: joao@empresa.com"
                  value={userEmail}
                  onChange={function (e) {
                    setUserEmail(e.target.value);
                  }}
                  disabled={busy}
                />
              </div>
            </div>
          </div>

          <div className="form-group">
            <label className="form-label">
              Personal Access Token (PAT) — GitHub, GitLab, Gitea, Bitbucket
            </label>
            <input
              type="password"
              className="form-input"
              placeholder={
                gitInfo.hasAccessToken
                  ? "Token salvo (" +
                    gitInfo.accessTokenPreview +
                    ") — digite um novo valor para substituir"
                  : "ghp_... ou glpat-..."
              }
              value={accessToken}
              onChange={function (e) {
                setAccessToken(e.target.value);
              }}
              disabled={busy}
            />
            <p className="form-hint">
              O token é injetado de forma segura via cabeçalho <code>http.extraHeader</code>{" "}
              (sem gravar senhas em texto puro no <code>.git/config</code> dos repositórios).
            </p>
          </div>

          <div className="ws-actions-inline">
            <button type="submit" className="btn btn-primary" disabled={busy}>
              {busy ? "Salvando..." : "Salvar Configurações do Git"}
            </button>
            {gitInfo.hasAccessToken ? (
              <button
                type="button"
                className="btn btn-danger-outline"
                disabled={busy}
                onClick={handleClearToken}
              >
                Remover Access Token
              </button>
            ) : null}
          </div>
        </form>
      </div>
    </div>
  );
}

export default (
  <Page
    url="/settings/git"
    route={async () => {
      var initialGit: GlobalGitSettingsPublic = {
        userName: "",
        userEmail: "",
        hasAccessToken: false,
        accessTokenPreview: "",
        updatedAt: 0,
      };
      var error: string | null = null;

      try {
        var res = await api.get<ApiEnvelope<GlobalGitSettingsPublic>>("/settings/git");
        if (res && res.data) initialGit = res.data;
      } catch (err: any) {
        if (!isAbortError(err)) {
          error = err && err.message ? err.message : "Erro ao carregar configurações do Git.";
        }
      }

      return function GitSettingsPage() {
        return <GitSettingsView initialGit={initialGit} initialError={error} />;
      };
    }}
  />
);
