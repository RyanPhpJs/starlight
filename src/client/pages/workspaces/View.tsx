import React, { useState } from "react";
import { api, isAbortError } from "../../lib/api";
import { navigate, Page } from "../../lib/page";
import {
  formatDateTime,
  type ApiEnvelope,
  type WorkspaceDatabaseEngine,
  type WorkspaceDetails,
  type WorkspaceServiceItem,
} from "./types";

interface DatabaseCatalogItem {
  engine: WorkspaceDatabaseEngine;
  name: string;
  logo: string;
}

var DATABASE_CATALOG: DatabaseCatalogItem[] = [
  { engine: "postgres", name: "PostgreSQL", logo: "/img/db/postgres.svg" },
  { engine: "mysql", name: "MySQL", logo: "/img/db/mysql.svg" },
  { engine: "mariadb", name: "MariaDB", logo: "/img/db/mariadb.svg" },
  { engine: "mongodb", name: "MongoDB", logo: "/img/db/mongodb.svg" },
  { engine: "redis", name: "Redis", logo: "/img/db/redis.svg" },
];

interface WorkspaceViewProps {
  workspace: WorkspaceDetails | null;
  error: string | null;
}

function WorkspaceDetailView(props: WorkspaceViewProps) {
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(props.error);

  var ws = props.workspace;

  if (!ws) {
    return (
      <div>
        <div className="section-header clearfix">
          <div className="section-header-left">
            <h1 className="section-title">Workspace</h1>
          </div>
          <div className="section-header-right">
            <a
              href="/workspaces"
              className="btn btn-secondary"
              onClick={function (e) {
                e.preventDefault();
                navigate("/workspaces");
              }}
            >
              Voltar para Lista
            </a>
          </div>
        </div>
        <div className="alert-error" role="alert">
          {error || "Workspace não encontrado."}
        </div>
      </div>
    );
  }

  var currentWs = ws;
  var allServices: WorkspaceServiceItem[] = Array.isArray(currentWs.services)
    ? currentWs.services
    : [];

  var dbServices = allServices.filter(function (s) {
    return s.category === "database";
  });

  var appServices = allServices.filter(function (s) {
    return s.category !== "database";
  });

  function countDbInstances(engine: WorkspaceDatabaseEngine): { total: number; running: number } {
    var total = 0;
    var running = 0;
    for (var i = 0; i < dbServices.length; i++) {
      if (dbServices[i].databaseEngine === engine) {
        total++;
        if (dbServices[i].state === "running") running++;
      }
    }
    return { total: total, running: running };
  }

  function go(path: string, event?: React.MouseEvent<HTMLAnchorElement>) {
    if (event) event.preventDefault();
    navigate(path);
  }

  function handleDelete() {
    setDeleting(true);
    setError(null);

    api
      .delete("/workspaces/" + currentWs.id)
      .then(function () {
        navigate("/workspaces");
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao remover workspace.");
        setDeleting(false);
        setConfirmDelete(false);
      });
  }

  return (
    <div>
      <div className="section-header clearfix">
        <div className="section-header-left">
          <h1 className="section-title">{currentWs.name}</h1>
          <p className="section-desc">
            {currentWs.description || "Sem descrição informada."}
          </p>
        </div>

        <div className="section-header-right">
          <div className="ws-actions-inline">
            <a
              href="/workspaces"
              className="btn btn-secondary"
              onClick={function (e) {
                go("/workspaces", e);
              }}
            >
              Voltar
            </a>
            <a
              href={"/workspaces/" + currentWs.id + "/edit"}
              className="btn btn-primary"
              onClick={function (e) {
                go("/workspaces/" + currentWs.id + "/edit", e);
              }}
            >
              Editar
            </a>
            {confirmDelete ? (
              <button
                type="button"
                className="btn btn-danger"
                disabled={deleting}
                onClick={handleDelete}
              >
                {deleting ? "Removendo..." : "Confirmar Remoção"}
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-danger-outline"
                onClick={function () {
                  setConfirmDelete(true);
                }}
              >
                Remover
              </button>
            )}
          </div>
        </div>
      </div>

      {error ? (
        <div className="alert-error" role="alert">
          {error}
        </div>
      ) : null}

      <div className="row clearfix">
        <div className="col-2">
          <div className="panel-card">
            <div className="module-header clearfix">
              <h2 className="module-title">Informações Gerais</h2>
              <span
                className={
                  currentWs.directoryExists
                    ? "live-badge live-badge-online"
                    : "live-badge live-badge-warn"
                }
              >
                {currentWs.directoryExists ? "Pasta OK" : "Pasta Ausente"}
              </span>
            </div>

            <div className="ws-detail-row clearfix">
              <span className="ws-detail-key">ID (UUID v7)</span>
              <code className="ws-detail-val ws-code">{currentWs.id}</code>
            </div>

            <div className="ws-detail-row clearfix">
              <span className="ws-detail-key">Diretório</span>
              <code className="ws-detail-val ws-code">{currentWs.path}</code>
            </div>

            <div className="ws-detail-row clearfix">
              <span className="ws-detail-key">Criado em</span>
              <span className="ws-detail-val">{formatDateTime(currentWs.createdAt)}</span>
            </div>

            <div className="ws-detail-row clearfix">
              <span className="ws-detail-key">Atualizado em</span>
              <span className="ws-detail-val">{formatDateTime(currentWs.updatedAt)}</span>
            </div>
          </div>
        </div>

        <div className="col-2">
          <div className="panel-card">
            <div className="module-header clearfix">
              <h2 className="module-title">Network Group</h2>
              <span
                className={
                  currentWs.networkActive
                    ? "live-badge live-badge-online"
                    : "live-badge live-badge-warn"
                }
              >
                {currentWs.networkActive ? "Ativa" : "Inativa"}
              </span>
            </div>

            <div className="ws-detail-row clearfix">
              <span className="ws-detail-key">Nome da Rede</span>
              <span className="ws-detail-val">
                <span className="ws-net-badge">{currentWs.networkGroup.name}</span>
              </span>
            </div>

            <div className="ws-detail-row clearfix">
              <span className="ws-detail-key">Driver</span>
              <span className="ws-detail-val">{currentWs.networkGroup.driver}</span>
            </div>

            <div className="ws-detail-row clearfix">
              <span className="ws-detail-key">Docker Network ID</span>
              <code className="ws-detail-val ws-code">
                {currentWs.networkGroup.id.slice(0, 16)}
              </code>
            </div>

            <div className="ws-detail-row clearfix">
              <span className="ws-detail-key">Containers Conectados</span>
              <span className="ws-detail-val">
                {currentWs.connectedContainers.length}
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* Categoria 1 (estilo cPanel): Banco de dados */}
      <div className="cpanel-section">
        <div className="cpanel-section-header clearfix">
          <div className="cpanel-section-title-wrap">
            <h2 className="cpanel-section-title">Banco de dados</h2>
            <span className="cpanel-section-sub">
              Selecione um banco de dados para acessar e gerenciar instâncias neste workspace
            </span>
          </div>
          <span className="cpanel-section-count">
            {dbServices.length} {dbServices.length === 1 ? "instância" : "instâncias"}
          </span>
        </div>

        <div className="cpanel-section-body">
          <div className="row clearfix">
            {DATABASE_CATALOG.map(function (db) {
              var counts = countDbInstances(db.engine);
              var targetUrl =
                "/workspaces/" + currentWs.id + "/services/databases/" + db.engine;

              return (
                <div className="ws-db-col" key={db.engine}>
                  <a
                    href={targetUrl}
                    className="ws-db-card"
                    onClick={function (e) {
                      go(targetUrl, e);
                    }}
                  >
                    <div className="ws-db-card-inner">
                      <div className="ws-db-logo-cell">
                        <img
                          src={db.logo}
                          alt={db.name}
                          className="ws-db-logo"
                        />
                      </div>
                      <div className="ws-db-info-cell">
                        <span className="ws-db-name">{db.name}</span>
                        <span className="ws-db-meta">
                          {counts.total > 0
                            ? counts.running + "/" + counts.total + " em execução"
                            : "Acessar serviço"}
                        </span>
                      </div>
                    </div>
                  </a>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* Categoria 2: Serviços do Workspace (Apps em formato de lista) */}
      <div className="cpanel-section">
        <div className="cpanel-section-header clearfix">
          <div className="cpanel-section-title-wrap">
            <h2 className="cpanel-section-title">Serviços do Workspace</h2>
            <span className="cpanel-section-sub">
              Aplicações e serviços (ex.: Node.js, Code-Server, APIs) conectados à rede{" "}
              <code>{currentWs.networkGroup.name}</code>
            </span>
          </div>
          <div className="cpanel-section-actions">
            <span className="cpanel-section-count">
              {appServices.length} {appServices.length === 1 ? "serviço" : "serviços"}
            </span>
            <a
              href={"/workspaces/" + currentWs.id + "/services/new"}
              className="btn btn-primary btn-sm"
              onClick={function (e) {
                go("/workspaces/" + currentWs.id + "/services/new", e);
              }}
            >
              + Novo Serviço
            </a>
          </div>
        </div>

        <div className="cpanel-section-body cpanel-section-body-list">
          {appServices.length === 0 ? (
            <div className="ws-service-empty">
              Nenhum serviço de aplicação encontrado neste workspace ainda.
            </div>
          ) : (
            <ul className="ws-service-list">
              {appServices.map(function (svc) {
                var isRunning = svc.state === "running";
                var serviceUrl =
                  "/workspaces/" + currentWs.id + "/services/" + svc.id;

                return (
                  <li className="ws-service-item" key={svc.containerId}>
                    <a
                      href={serviceUrl}
                      className="ws-service-link clearfix"
                      onClick={function (e) {
                        go(serviceUrl, e);
                      }}
                    >
                      <div className="ws-service-main">
                        <span className="ws-service-icon">APP</span>
                        <div className="ws-service-text">
                          <span className="ws-service-name">{svc.name}</span>
                          <span className="ws-service-meta">
                            Imagem: <code>{svc.image || "-"}</code>
                            {svc.ipv4 ? " · IP: " + svc.ipv4 : ""}
                            {svc.ports.length > 0
                              ? " · Portas: " + svc.ports.join(", ")
                              : ""}
                          </span>
                        </div>
                      </div>

                      <div className="ws-service-right">
                        <span
                          className={
                            isRunning
                              ? "live-badge live-badge-online"
                              : "live-badge live-badge-warn"
                          }
                        >
                          {isRunning ? "Em execução" : svc.state || "Parado"}
                        </span>
                        <span className="ws-service-arrow">›</span>
                      </div>
                    </a>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}

export default (
  <Page
    url="/workspaces/:id"
    route={async (params) => {
      var workspace: WorkspaceDetails | null = null;
      var error: string | null = null;

      try {
        var res = await api.get<ApiEnvelope<WorkspaceDetails>>(
          "/workspaces/" + params.id
        );
        if (res && res.data) {
          workspace = res.data;
        }
      } catch (err: any) {
        if (!isAbortError(err)) {
          error =
            err && err.message ? err.message : "Erro ao carregar workspace.";
        }
      }

      return function WorkspaceViewPage() {
        return <WorkspaceDetailView workspace={workspace} error={error} />;
      };
    }}
  />
);
