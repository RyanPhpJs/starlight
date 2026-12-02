import React, { useEffect, useRef, useState } from "react";
import { api, isAbortError } from "../../lib/api";
import { navigate, Page } from "../../lib/page";
import { AnsiLogViewer } from "./AnsiLogViewer";
import type { ApiEnvelope } from "./types";
import {
  fetchServiceForModule,
  MODULE_CARDS,
  ModuleIcon,
  type AppServiceDetails,
} from "./service/types";

interface AppServiceViewProps {
  workspaceId: string;
  initialService: AppServiceDetails | null;
  initialLogs: string;
  initialError: string | null;
}

function AppServiceView(props: AppServiceViewProps) {
  const [service, setService] = useState<AppServiceDetails | null>(props.initialService);
  const [logs, setLogs] = useState<string>(props.initialLogs);
  const [error, setError] = useState<string | null>(props.initialError);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);
  const [toggling, setToggling] = useState(false);
  const [sendingStdin, setSendingStdin] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const eventSourceRef = useRef<EventSource | null>(null);

  var apiBase = service
    ? "/workspaces/" + service.workspaceId + "/services/" + service.id
    : "";

  function closeLogStream() {
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
    }
  }

  // Stream SSE de logs ao vivo APENAS enquanto esta página principal do serviço estiver montada
  useEffect(
    function () {
      if (!service || !service.running) {
        closeLogStream();
        return;
      }

      var closed = false;
      var es = new EventSource(
        "/api/workspaces/" +
          service.workspaceId +
          "/services/" +
          service.id +
          "/logs?stream=1&tail=200"
      );
      eventSourceRef.current = es;
      setLogs("");

      es.addEventListener("log", function (ev: MessageEvent) {
        if (closed) return;
        try {
          var parsed = JSON.parse(ev.data);
          if (parsed && typeof parsed.chunk === "string" && parsed.chunk.length > 0) {
            setLogs(function (prev) {
              var next = prev + parsed.chunk;
              return next.length > 80000 ? next.slice(-80000) : next;
            });
          }
        } catch {
          // ignore
        }
      });

      return function () {
        closed = true;
        es.close();
        if (eventSourceRef.current === es) {
          eventSourceRef.current = null;
        }
      };
    },
    [
      service ? service.id : "",
      service ? service.running : false,
      service ? service.containerId : "",
      service ? service.replicas : 1,
      service ? service.runningReplicas : 0,
    ]
  );

  function goToUrl(targetUrl: string, event?: React.MouseEvent<HTMLAnchorElement>) {
    if (event) event.preventDefault();
    // Garante encerramento imediato do SSE do console antes de navegar para o módulo
    closeLogStream();
    navigate(targetUrl);
  }

  function refreshLogsOnce() {
    if (!apiBase) return;
    api
      .get<ApiEnvelope<{ logs: string }>>(apiBase + "/logs", {
        params: { stream: "0", tail: 300 },
      })
      .then(function (res) {
        if (res && res.data) {
          setLogs(res.data.logs || "");
        }
      })
      .catch(function () {});
  }

  if (!service) {
    return (
      <div>
        <div className="section-header clearfix">
          <div className="section-header-left">
            <h1 className="section-title">Serviço de App</h1>
          </div>
          <div className="section-header-right">
            <a
              href={"/workspaces/" + props.workspaceId}
              className="btn btn-secondary"
              onClick={function (e) {
                goToUrl("/workspaces/" + props.workspaceId, e);
              }}
            >
              Voltar ao Workspace
            </a>
          </div>
        </div>
        <div className="alert-error" role="alert">
          {error || "Serviço não encontrado."}
        </div>
      </div>
    );
  }

  var currentSvc = service;
  var serviceBaseUrl =
    "/workspaces/" + currentSvc.workspaceId + "/services/" + currentSvc.id;

  function handleToggle(nextEnabled: boolean, recreate?: boolean) {
    setToggling(true);
    setError(null);
    setInfoMsg(null);

    api
      .post<ApiEnvelope<AppServiceDetails>>(apiBase + "/toggle", {
        enabled: nextEnabled,
        recreate: Boolean(recreate),
      })
      .then(function (res) {
        if (res && res.data) {
          setService(res.data);
          setInfoMsg(
            res.data.running
              ? "Serviço ligado (alias: " + res.data.slug + ")."
              : "Serviço desligado."
          );
        }
        setToggling(false);
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(
          err && err.message ? err.message : "Falha ao alterar estado do serviço."
        );
        setToggling(false);
      });
  }

  function handleSendStdin(line: string) {
    setSendingStdin(true);
    setError(null);

    api
      .post(apiBase + "/stdin", { line: line })
      .then(function () {
        setSendingStdin(false);
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao enviar stdin.");
        setSendingStdin(false);
      });
  }

  function handleDeleteService() {
    setDeleting(true);
    setError(null);
    closeLogStream();

    api
      .delete(apiBase)
      .then(function () {
        navigate("/workspaces/" + currentSvc.workspaceId);
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao deletar serviço.");
        setDeleting(false);
        setConfirmDelete(false);
      });
  }

  return (
    <div>
      {/* Header: Nome + Switch Button */}
      <div className="section-header clearfix">
        <div className="section-header-left">
          <div className="db-title-bar">
            <span className="app-header-badge">APP</span>
            <h1 className="section-title db-header-title">{currentSvc.name}</h1>

            <label
              className={
                "switch-control" + (toggling ? " switch-control-disabled" : "")
              }
              title={
                currentSvc.running ? "Desligar serviço" : "Ligar serviço"
              }
            >
              <input
                type="checkbox"
                checked={currentSvc.running}
                disabled={toggling}
                onChange={function (e) {
                  handleToggle(e.target.checked);
                }}
              />
              <span className="switch-slider" />
            </label>

            <span
              className={
                currentSvc.running
                  ? "live-badge live-badge-online db-switch-status"
                  : "live-badge live-badge-warn db-switch-status"
              }
            >
              {toggling
                ? currentSvc.running
                  ? "Desligando..."
                  : "Iniciando..."
                : currentSvc.running
                  ? "Ligado"
                  : "Desligado"}
            </span>
          </div>

          <p className="section-desc">
            Imagem:{" "}
            <code>{currentSvc.image}</code> · Workdir:{" "}
            <code>{currentSvc.containerWorkDir || "/home/container"}</code>
            {currentSvc.replicas && currentSvc.replicas > 1 ? (
              <span>
                {" "}
                · Réplicas:{" "}
                <code>
                  {currentSvc.runningReplicas || 0}/{currentSvc.replicas}
                </code>
              </span>
            ) : null}
          </p>

          {currentSvc.replicas &&
          currentSvc.replicas > 1 &&
          Array.isArray(currentSvc.replicaStatuses) &&
          currentSvc.replicaStatuses.length > 0 ? (
            <div className="replica-strip">
              {currentSvc.replicaStatuses.map(function (rep) {
                return (
                  <span
                    key={rep.containerName}
                    className={
                      "replica-pill " +
                      (rep.running ? "replica-pill-on" : "replica-pill-off")
                    }
                    title={rep.containerName}
                  >
                    #{rep.replicaId} {rep.running ? "ON" : "OFF"}
                    {rep.ipv4 ? " · " + rep.ipv4 : ""}
                  </span>
                );
              })}
            </div>
          ) : null}
        </div>

        <div className="section-header-right">
          <a
            href={"/workspaces/" + currentSvc.workspaceId}
            className="btn btn-secondary"
            onClick={function (e) {
              goToUrl("/workspaces/" + currentSvc.workspaceId, e);
            }}
          >
            Voltar ao Workspace
          </a>
        </div>
      </div>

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

      {currentSvc.running && currentSvc.configOutdated ? (
        <div className="alert-warn clearfix" role="status">
          <span className="alert-warn-text">
            Existem alterações salvas (workdir, comando, imagem, réplicas, portas, recursos, GPU, env ou regras) pendentes no container atual.
          </span>
          <button
            type="button"
            className="btn btn-primary btn-sm alert-warn-btn"
            disabled={toggling}
            onClick={function () {
              handleToggle(true, true);
            }}
          >
            {toggling ? "Reiniciando..." : "Reiniciar e Aplicar"}
          </button>
        </div>
      ) : null}

      {/* 1. Terminal de Log xterm.js (cores preservadas + todas as réplicas) + Input Stdin */}
      <AnsiLogViewer
        logs={logs}
        running={currentSvc.running}
        replicas={currentSvc.replicas}
        runningReplicas={currentSvc.runningReplicas}
        sendingStdin={sendingStdin}
        onSendStdin={handleSendStdin}
        onClearLogs={function () {
          setLogs("");
        }}
        onRefreshLogs={refreshLogsOnce}
      />

      {/* 2. Cards estilo cPanel: cada módulo abre sua própria URL (desligando o SSE do console) */}
      <div className="cpanel-section">
        <div className="cpanel-section-header clearfix">
          <div className="cpanel-section-title-wrap">
            <h2 className="cpanel-section-title">Módulos do Serviço</h2>
            <span className="cpanel-section-sub">
              Clique em um módulo para abrir sua página dedicada (o streaming de logs pausa automaticamente)
            </span>
          </div>
          <span className="cpanel-section-count">{MODULE_CARDS.length} módulos</span>
        </div>

        <div className="cpanel-section-body">
          <div className="row clearfix">
            {MODULE_CARDS.map(function (card) {
              var targetUrl = serviceBaseUrl + "/" + card.slug;
              return (
                <div className="ws-db-col" key={card.slug}>
                  <a
                    href={targetUrl}
                    className="ws-db-card"
                    onClick={function (e) {
                      goToUrl(targetUrl, e);
                    }}
                  >
                    <div className="ws-db-card-inner">
                      <div className="ws-db-logo-cell">
                        <ModuleIcon slug={card.slug} />
                      </div>
                      <div className="ws-db-info-cell">
                        <span className="ws-db-name">{card.title}</span>
                        <span className="ws-db-meta">{card.desc}</span>
                      </div>
                    </div>
                  </a>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* 3. Final da página: Botão vermelho "Deletar Serviço" */}
      <div className="panel-card app-danger-zone clearfix">
        <div className="app-danger-left">
          <h2 className="app-danger-title">Zona de Perigo</h2>
          <p className="module-desc">
            Remove permanentemente o container, a pasta do serviço e as regras do Traefik.
          </p>
        </div>
        <div className="app-danger-right">
          {confirmDelete ? (
            <div className="ws-actions-inline">
              <button
                type="button"
                className="btn btn-danger"
                disabled={deleting}
                onClick={handleDeleteService}
              >
                {deleting ? "Deletando..." : "Confirmar: Deletar Serviço"}
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={deleting}
                onClick={function () {
                  setConfirmDelete(false);
                }}
              >
                Cancelar
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="btn btn-danger"
              onClick={function () {
                setConfirmDelete(true);
              }}
            >
              Deletar Serviço
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export default (
  <Page
    url="/workspaces/:id/services/:serviceId"
    route={async (params) => {
      var loaded = await fetchServiceForModule(params.id, params.serviceId);
      var initialLogs = "";

      if (loaded.service && loaded.service.exists && !loaded.service.running) {
        try {
          var logsRes = await api.get<ApiEnvelope<{ logs: string }>>(
            "/workspaces/" +
              params.id +
              "/services/" +
              params.serviceId +
              "/logs",
            { params: { stream: "0", tail: 250 } }
          );
          if (logsRes && logsRes.data) {
            initialLogs = logsRes.data.logs || "";
          }
        } catch {
          initialLogs = "";
        }
      }

      return function WorkspaceAppServicePage() {
        return (
          <AppServiceView
            workspaceId={params.id}
            initialService={loaded.service}
            initialLogs={initialLogs}
            initialError={loaded.error}
          />
        );
      };
    }}
  />
);
