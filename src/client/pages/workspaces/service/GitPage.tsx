import React, { useState } from "react";
import { api, isAbortError } from "../../../lib/api";
import { navigate, Page } from "../../../lib/page";
import type { ApiEnvelope } from "../types";
import {
  fetchServiceForModule,
  ServiceModuleHeader,
  type AppServiceDetails,
  type GitStatusInfo,
} from "./types";

interface GitModuleViewProps {
  workspaceId: string;
  serviceId: string;
  initialService: AppServiceDetails | null;
  initialGit: GitStatusInfo | null;
  initialError: string | null;
}

function GitModuleView(props: GitModuleViewProps) {
  const [gitStatus, setGitStatus] = useState<GitStatusInfo | null>(props.initialGit);
  const [remoteUrl, setRemoteUrl] = useState(
    props.initialGit && props.initialGit.remoteUrl
      ? props.initialGit.remoteUrl
      : props.initialService
        ? props.initialService.git.remoteUrl
        : ""
  );
  const [branch, setBranch] = useState(
    props.initialGit && props.initialGit.branch
      ? props.initialGit.branch
      : props.initialService
        ? props.initialService.git.branch
        : "main"
  );
  const [commitMsg, setCommitMsg] = useState("");
  const [tokenOnlyOnPush, setTokenOnlyOnPush] = useState<boolean>(
    props.initialGit && typeof props.initialGit.tokenOnlyOnPush === "boolean"
      ? props.initialGit.tokenOnlyOnPush
      : props.initialService &&
          props.initialService.git &&
          typeof props.initialService.git.tokenOnlyOnPush === "boolean"
        ? props.initialService.git.tokenOnlyOnPush
        : true
  );
  const [output, setOutput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(props.initialError);

  if (!props.initialService) {
    return (
      <div className="alert-error" role="alert">
        {error || "Serviço não encontrado."}
      </div>
    );
  }

  var apiBase =
    "/workspaces/" + props.workspaceId + "/services/" + props.serviceId;

  function refreshStatus() {
    setBusy(true);
    setError(null);
    api
      .get<ApiEnvelope<GitStatusInfo>>(apiBase + "/git")
      .then(function (res) {
        if (res && res.data) {
          setGitStatus(res.data);
          if (res.data.remoteUrl) setRemoteUrl(res.data.remoteUrl);
          if (res.data.branch) setBranch(res.data.branch);
          if (typeof res.data.tokenOnlyOnPush === "boolean") {
            setTokenOnlyOnPush(res.data.tokenOnlyOnPush);
          }
        }
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao atualizar status Git.");
      })
      .then(function () {
        setBusy(false);
      });
  }

  function toggleTokenPolicy() {
    var nextOnlyOnPush = !tokenOnlyOnPush;
    setBusy(true);
    setError(null);
    api
      .post<ApiEnvelope<{ output: string; status: GitStatusInfo }>>(
        apiBase + "/git",
        {
          action: "setTokenPolicy",
          tokenOnlyOnPush: nextOnlyOnPush,
        }
      )
      .then(function (res) {
        setTokenOnlyOnPush(nextOnlyOnPush);
        if (res && res.data) {
          setOutput(res.data.output || "");
          if (res.data.status) {
            setGitStatus(res.data.status);
            if (typeof res.data.status.tokenOnlyOnPush === "boolean") {
              setTokenOnlyOnPush(res.data.status.tokenOnlyOnPush);
            }
          }
        }
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao atualizar política de token Git.");
      })
      .then(function () {
        setBusy(false);
      });
  }

  function runGit(
    action:
      | "init"
      | "clone"
      | "fetch"
      | "pull"
      | "push"
      | "commit"
      | "checkout"
      | "setRemote"
  ) {
    setBusy(true);
    setError(null);

    var sendTokenForAction =
      action === "push"
        ? true
        : action === "clone" || action === "fetch" || action === "pull"
          ? !tokenOnlyOnPush
          : false;

    api
      .post<ApiEnvelope<{ output: string; status: GitStatusInfo }>>(
        apiBase + "/git",
        {
          action: action,
          remoteUrl: remoteUrl.trim(),
          branch: branch.trim(),
          message: commitMsg.trim(),
          sendToken: sendTokenForAction,
        }
      )
      .then(function (res) {
        if (res && res.data) {
          setOutput(res.data.output || "Comando git concluído.");
          setGitStatus(res.data.status);
          if (res.data.status && typeof res.data.status.tokenOnlyOnPush === "boolean") {
            setTokenOnlyOnPush(res.data.status.tokenOnlyOnPush);
          }
          if (action === "commit") setCommitMsg("");
        }
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao executar comando Git.");
      })
      .then(function () {
        setBusy(false);
      });
  }

  return (
    <div>
      <ServiceModuleHeader
        workspaceId={props.workspaceId}
        serviceId={props.serviceId}
        serviceName={props.initialService.name}
        moduleTitle="Gerenciador Git"
        moduleSubtitle="Clone, fetch, pull, commit, push e controle de branches na pasta do serviço."
        activeSlug="git"
      />

      {error ? (
        <div className="alert-error" role="alert">
          {error}
        </div>
      ) : null}

      {gitStatus && gitStatus.remoteMismatch ? (
        <div className="alert-error" role="alert">
          A URL de <code>origin</code> em <code>.git/config</code> (
          <code>{gitStatus.remoteUrl}</code>) difere da URL salva no painel (
          <code>{gitStatus.savedRemoteUrl}</code>). Por segurança, o envio do token está
          bloqueado até você confirmar e clicar em <strong>Salvar Remote</strong>.
        </div>
      ) : null}

      <div className="panel-card">
        <div className="module-header clearfix">
          <h2 className="module-title">
            Diretório: <code>{props.initialService.workDir}</code>
          </h2>
          <div className="dbm-toolbar-right ws-actions-inline">
            <a
              href="/settings/git"
              className="btn btn-secondary btn-sm"
              onClick={function (e) {
                e.preventDefault();
                navigate("/settings/git");
              }}
            >
              Credenciais Globais Git
            </a>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={busy}
              onClick={refreshStatus}
            >
              {busy ? "Atualizando..." : "Atualizar Status"}
            </button>
          </div>
        </div>

        <div className="row clearfix">
          <div className="col-2">
            <div className="form-group">
              <label className="form-label">URL do Repositório (origin)</label>
              <input
                type="text"
                className="form-input"
                placeholder="https://github.com/usuario/repo.git"
                value={remoteUrl}
                onChange={function (e) {
                  setRemoteUrl(e.target.value);
                }}
                disabled={busy}
              />
            </div>
          </div>
          <div className="col-2">
            <div className="form-group">
              <label className="form-label">Branch</label>
              <input
                type="text"
                className="form-input"
                placeholder="main"
                value={branch}
                onChange={function (e) {
                  setBranch(e.target.value);
                }}
                disabled={busy}
              />
            </div>
          </div>
        </div>

        <div className="form-group">
          <div className="ws-actions-inline">
            <button
              type="button"
              className={
                tokenOnlyOnPush ? "btn btn-primary btn-sm" : "btn btn-secondary btn-sm"
              }
              disabled={busy}
              onClick={toggleTokenPolicy}
            >
              {tokenOnlyOnPush
                ? "Token apenas ao editar (Push): ATIVADO"
                : "Token apenas ao editar (Push): DESATIVADO (repo privado)"}
            </button>
          </div>
          <p className="form-hint">
            {tokenOnlyOnPush
              ? "Clone, Fetch e Pull NÃO enviam o token global (recomendado para repositórios públicos). O token só é enviado ao editar o repositório (Push)"
              : "O token global também será enviado em Clone, Fetch e Pull (necessário para repositórios privados)"}
            {" — restrito exclusivamente ao host HTTPS "}
            <code>
              {(gitStatus && gitStatus.allowedTokenHost) || "github.com"}
            </code>
            {" (execução isolada em container sem privilégios)."}
          </p>
        </div>

        {!gitStatus || !gitStatus.isRepo ? (
          <div className="ws-actions-inline app-sub-actions">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={busy || !remoteUrl.trim()}
              onClick={function () {
                runGit("clone");
              }}
            >
              Clone
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={busy}
              onClick={function () {
                runGit("init");
              }}
            >
              Git Init
            </button>
          </div>
        ) : (
          <div>
            <div className="ws-actions-inline app-sub-actions">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={busy}
                onClick={function () {
                  runGit("setRemote");
                }}
              >
                Salvar Remote
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={busy}
                onClick={function () {
                  runGit("fetch");
                }}
              >
                Fetch
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={busy}
                onClick={function () {
                  runGit("pull");
                }}
              >
                Pull
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={busy}
                onClick={function () {
                  runGit("push");
                }}
              >
                Push
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={busy || !branch.trim()}
                onClick={function () {
                  runGit("checkout");
                }}
              >
                Checkout Branch
              </button>
            </div>

            <div className="dbm-inline-bar clearfix">
              <input
                type="text"
                className="form-input dbm-inline-input"
                placeholder="Mensagem do commit (git add -A && git commit)..."
                value={commitMsg}
                onChange={function (e) {
                  setCommitMsg(e.target.value);
                }}
                disabled={busy}
              />
              <button
                type="button"
                className="btn btn-primary dbm-inline-btn"
                disabled={busy || !commitMsg.trim()}
                onClick={function () {
                  runGit("commit");
                }}
              >
                Commit
              </button>
            </div>

            <div className="row clearfix">
              <div className="col-2">
                <h3 className="dbm-editor-title">
                  Alterações ({gitStatus.changes.length}) — Branch{" "}
                  <code>{gitStatus.branch}</code>
                </h3>
                {gitStatus.changes.length === 0 ? (
                  <p className="module-desc">Working tree limpa.</p>
                ) : (
                  <ul className="git-simple-list">
                    {gitStatus.changes.map(function (ch, idx) {
                      return (
                        <li key={ch.file + "-" + idx}>
                          <code className="ws-code">{ch.code}</code> {ch.file}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>

              <div className="col-2">
                <h3 className="dbm-editor-title">
                  Commits Recentes ({gitStatus.commits.length})
                </h3>
                {gitStatus.commits.length === 0 ? (
                  <p className="module-desc">Nenhum commit ainda.</p>
                ) : (
                  <ul className="git-simple-list">
                    {gitStatus.commits.map(function (cm) {
                      return (
                        <li key={cm.hash}>
                          <code className="ws-code">{cm.hash}</code> {cm.message}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            </div>
          </div>
        )}

        {output ? (
          <div className="img-log-card">
            <label className="form-label">Saída Git:</label>
            <pre className="code-output">{output}</pre>
          </div>
        ) : null}
      </div>
    </div>
  );
}

export default (
  <Page
    url="/workspaces/:id/services/:serviceId/git"
    route={async (params) => {
      var loaded = await fetchServiceForModule(params.id, params.serviceId);
      var gitInfo: GitStatusInfo | null = null;
      if (loaded.service) {
        try {
          var gRes = await api.get<ApiEnvelope<GitStatusInfo>>(
            "/workspaces/" + params.id + "/services/" + params.serviceId + "/git"
          );
          if (gRes && gRes.data) gitInfo = gRes.data;
        } catch {
          gitInfo = null;
        }
      }

      return function ServiceGitPage() {
        return (
          <GitModuleView
            workspaceId={params.id}
            serviceId={params.serviceId}
            initialService={loaded.service}
            initialGit={gitInfo}
            initialError={loaded.error}
          />
        );
      };
    }}
  />
);
