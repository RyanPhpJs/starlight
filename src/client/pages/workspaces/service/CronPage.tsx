import React, { useState } from "react";
import { api, isAbortError } from "../../../lib/api";
import { Page } from "../../../lib/page";
import { formatDateTime, type ApiEnvelope } from "../types";
import {
  fetchServiceForModule,
  ServiceModuleHeader,
  type AppServiceCronJob,
  type AppServiceDetails,
  type CronJobType,
} from "./types";

var CRON_PRESETS = [
  { label: "A cada 1 min", value: "* * * * *" },
  { label: "A cada 5 min", value: "*/5 * * * *" },
  { label: "A cada 30 min", value: "*/30 * * * *" },
  { label: "A cada hora", value: "0 * * * *" },
  { label: "Todo dia 00:00", value: "0 0 * * *" },
];

interface CronModuleViewProps {
  workspaceId: string;
  serviceId: string;
  initialService: AppServiceDetails | null;
  initialError: string | null;
}

function CronModuleView(props: CronModuleViewProps) {
  const [jobs, setJobs] = useState<AppServiceCronJob[]>(
    props.initialService && Array.isArray(props.initialService.cronJobs)
      ? props.initialService.cronJobs
      : []
  );
  const [name, setName] = useState("");
  const [schedule, setSchedule] = useState("*/5 * * * *");
  const [type, setType] = useState<CronJobType>("CMD");
  const [payload, setPayload] = useState("");
  const [httpMethod, setHttpMethod] = useState<"GET" | "POST" | "PUT" | "DELETE">("GET");

  const [busy, setBusy] = useState(false);
  const [runningId, setRunningId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(props.initialError);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);

  if (!props.initialService) {
    return (
      <div className="alert-error" role="alert">
        {error || "Serviço não encontrado."}
      </div>
    );
  }

  var apiBase =
    "/workspaces/" + props.workspaceId + "/services/" + props.serviceId + "/cron";

  function handleCreate(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!name.trim() || !schedule.trim() || !payload.trim()) {
      setError("Preencha nome, expressão cron e conteúdo a executar.");
      return;
    }

    setBusy(true);
    setError(null);
    setInfoMsg(null);

    api
      .post<ApiEnvelope<AppServiceCronJob>>(apiBase, {
        name: name.trim(),
        schedule: schedule.trim(),
        type: type,
        payload: payload.trim(),
        httpMethod: type === "URL" ? httpMethod : undefined,
        enabled: true,
      })
      .then(function (res) {
        if (res && res.data) {
          var created = res.data;
          setJobs(function (prev) {
            return [created].concat(prev);
          });
          setName("");
          setPayload("");
          setInfoMsg("Cron '" + created.name + "' criado com sucesso.");
        }
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao criar cron.");
      })
      .then(function () {
        setBusy(false);
      });
  }

  function handleToggle(job: AppServiceCronJob) {
    setBusy(true);
    setError(null);
    setInfoMsg(null);

    api
      .put<ApiEnvelope<AppServiceCronJob>>(apiBase, {
        jobId: job.id,
        enabled: !job.enabled,
      })
      .then(function (res) {
        if (res && res.data) {
          var updated = res.data;
          setJobs(function (prev) {
            return prev.map(function (j) {
              return j.id === updated.id ? updated : j;
            });
          });
        }
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao atualizar cron.");
      })
      .then(function () {
        setBusy(false);
      });
  }

  function handleRunNow(job: AppServiceCronJob) {
    setRunningId(job.id);
    setError(null);
    setInfoMsg(null);

    api
      .post<ApiEnvelope<AppServiceCronJob>>(apiBase + "/run", {
        jobId: job.id,
      })
      .then(function (res) {
        if (res && res.data) {
          var executed = res.data;
          setJobs(function (prev) {
            return prev.map(function (j) {
              return j.id === executed.id ? executed : j;
            });
          });
          setInfoMsg(
            "Cron '" +
              executed.name +
              "' executado (" +
              (executed.lastStatus === "success" ? "sucesso" : "erro") +
              ")."
          );
        }
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao executar cron.");
      })
      .then(function () {
        setRunningId(null);
      });
  }

  function handleDelete(jobId: string) {
    setBusy(true);
    setError(null);
    setInfoMsg(null);

    api
      .delete(apiBase, { jobId: jobId })
      .then(function () {
        setJobs(function (prev) {
          return prev.filter(function (j) {
            return j.id !== jobId;
          });
        });
        setInfoMsg("Cron removido.");
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao remover cron.");
      })
      .then(function () {
        setBusy(false);
      });
  }

  var payloadLabel =
    type === "INPUT"
      ? "Valor enviado ao stdin do container"
      : type === "CMD"
        ? "Comando shell executado no container"
        : "URL HTTP/HTTPS a ser chamada";

  var payloadPlaceholder =
    type === "INPUT"
      ? "Ex.: save-all ou reload"
      : type === "CMD"
        ? "Ex.: npm run sync ou ls -la"
        : "Ex.: https://api.exemplo.com/webhook/ping";

  return (
    <div>
      <ServiceModuleHeader
        workspaceId={props.workspaceId}
        serviceId={props.serviceId}
        serviceName={props.initialService.name}
        moduleTitle="Cron"
        moduleSubtitle="Agende tarefas automáticas do tipo INPUT (stdin), CMD (comando no container) ou URL (requisição HTTP)."
        activeSlug="cron"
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
        <form onSubmit={handleCreate}>
          <div className="row clearfix">
            <div className="col-2">
              <div className="form-group">
                <label className="form-label" htmlFor="cron-name">
                  Nome da Tarefa
                </label>
                <input
                  id="cron-name"
                  type="text"
                  className="form-input"
                  placeholder="Ex.: Backup diário, Healthcheck, Auto-save"
                  maxLength={80}
                  value={name}
                  onChange={function (e) {
                    setName(e.target.value);
                  }}
                  disabled={busy}
                />
              </div>
            </div>

            <div className="col-4">
              <div className="form-group">
                <label className="form-label" htmlFor="cron-type">
                  Tipo de Execução
                </label>
                <select
                  id="cron-type"
                  className="form-input"
                  value={type}
                  onChange={function (e) {
                    setType(e.target.value as CronJobType);
                  }}
                  disabled={busy}
                >
                  <option value="INPUT">INPUT (Enviar para stdin)</option>
                  <option value="CMD">CMD (Executar no container)</option>
                  <option value="URL">URL (Chamar URL)</option>
                </select>
              </div>
            </div>

            <div className="col-4">
              <div className="form-group">
                <label className="form-label" htmlFor="cron-schedule">
                  Expressão Cron (5 campos)
                </label>
                <input
                  id="cron-schedule"
                  type="text"
                  className="form-input"
                  placeholder="*/5 * * * *"
                  value={schedule}
                  onChange={function (e) {
                    setSchedule(e.target.value);
                  }}
                  disabled={busy}
                />
              </div>
            </div>
          </div>

          <div className="img-tags-box cron-presets">
            <span className="img-tags-label">Atalhos (min hora dia mês dia-semana):</span>
            <div>
              {CRON_PRESETS.map(function (p) {
                return (
                  <button
                    type="button"
                    key={p.value}
                    className="btn btn-secondary btn-sm img-tag-pill"
                    onClick={function () {
                      setSchedule(p.value);
                    }}
                  >
                    {p.label} ({p.value})
                  </button>
                );
              })}
            </div>
          </div>

          <div className="row clearfix">
            {type === "URL" ? (
              <div className="col-4">
                <div className="form-group">
                  <label className="form-label" htmlFor="cron-method">
                    Método HTTP
                  </label>
                  <select
                    id="cron-method"
                    className="form-input"
                    value={httpMethod}
                    onChange={function (e) {
                      setHttpMethod(
                        e.target.value as "GET" | "POST" | "PUT" | "DELETE"
                      );
                    }}
                    disabled={busy}
                  >
                    <option value="GET">GET</option>
                    <option value="POST">POST</option>
                    <option value="PUT">PUT</option>
                    <option value="DELETE">DELETE</option>
                  </select>
                </div>
              </div>
            ) : null}

            <div className={type === "URL" ? "col-2" : "cron-payload-full"}>
              <div className="form-group">
                <label className="form-label" htmlFor="cron-payload">
                  {payloadLabel}
                </label>
                <input
                  id="cron-payload"
                  type="text"
                  className="form-input"
                  placeholder={payloadPlaceholder}
                  value={payload}
                  onChange={function (e) {
                    setPayload(e.target.value);
                  }}
                  disabled={busy}
                />
              </div>
            </div>
          </div>

          <div className="app-sub-actions">
            <button
              type="submit"
              className="btn btn-primary btn-sm"
              disabled={busy || !name.trim() || !schedule.trim() || !payload.trim()}
            >
              {busy ? "Salvando..." : "+ Adicionar Cron"}
            </button>
          </div>
        </form>

        {jobs.length === 0 ? (
          <div className="ws-service-empty">
            Nenhuma tarefa Cron agendada para este serviço ainda.
          </div>
        ) : (
          <div className="table-scroll">
            <table className="stats-table">
              <thead>
                <tr>
                  <th>Tarefa</th>
                  <th>Agendamento</th>
                  <th>Tipo</th>
                  <th>Conteúdo / Alvo</th>
                  <th>Última Execução</th>
                  <th className="ws-col-actions">Ações</th>
                </tr>
              </thead>
              <tbody>
                {jobs.map(function (job) {
                  var isRunning = runningId === job.id;
                  var typeClass =
                    job.type === "INPUT"
                      ? "cron-type-badge cron-type-input"
                      : job.type === "CMD"
                        ? "cron-type-badge cron-type-cmd"
                        : "cron-type-badge cron-type-url";

                  return (
                    <tr key={job.id}>
                      <td>
                        <strong>{job.name}</strong>
                        <div>
                          <span
                            className={
                              job.enabled
                                ? "live-badge live-badge-online"
                                : "live-badge live-badge-warn"
                            }
                          >
                            {job.enabled ? "Ativo" : "Pausado"}
                          </span>
                        </div>
                      </td>
                      <td>
                        <code className="ws-code">{job.schedule}</code>
                      </td>
                      <td>
                        <span className={typeClass}>
                          {job.type === "URL" && job.httpMethod
                            ? "URL · " + job.httpMethod
                            : job.type}
                        </span>
                      </td>
                      <td>
                        <code className="ws-code">{job.payload}</code>
                        {job.lastOutput ? (
                          <div className="cron-last-output" title={job.lastOutput}>
                            {job.lastOutput}
                          </div>
                        ) : null}
                      </td>
                      <td>
                        <div>{job.lastRunAt ? formatDateTime(job.lastRunAt) : "-"}</div>
                        {job.lastStatus !== "never" ? (
                          <span
                            className={
                              job.lastStatus === "success"
                                ? "cron-status-ok"
                                : "cron-status-err"
                            }
                          >
                            {job.lastStatus === "success" ? "Sucesso" : "Erro"}
                          </span>
                        ) : (
                          <span className="ws-desc-inline">Nunca executado</span>
                        )}
                      </td>
                      <td className="ws-col-actions">
                        <div className="ws-actions-inline">
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            disabled={isRunning || busy}
                            onClick={function () {
                              handleRunNow(job);
                            }}
                          >
                            {isRunning ? "Executando..." : "Executar"}
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            disabled={busy}
                            onClick={function () {
                              handleToggle(job);
                            }}
                          >
                            {job.enabled ? "Pausar" : "Ativar"}
                          </button>
                          <button
                            type="button"
                            className="btn btn-danger-outline btn-sm"
                            disabled={busy}
                            onClick={function () {
                              handleDelete(job.id);
                            }}
                          >
                            Remover
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

export default (
  <Page
    url="/workspaces/:id/services/:serviceId/cron"
    route={async (params) => {
      var loaded = await fetchServiceForModule(params.id, params.serviceId);
      return function ServiceCronPage() {
        return (
          <CronModuleView
            workspaceId={params.id}
            serviceId={params.serviceId}
            initialService={loaded.service}
            initialError={loaded.error}
          />
        );
      };
    }}
  />
);
