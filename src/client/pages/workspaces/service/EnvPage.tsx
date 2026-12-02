import React, { useState } from "react";
import { api, isAbortError } from "../../../lib/api";
import { Page } from "../../../lib/page";
import type { ApiEnvelope } from "../types";
import {
  fetchServiceForModule,
  ServiceModuleHeader,
  type AppServiceDetails,
  type AppServiceEnvVar,
} from "./types";

interface EnvModuleViewProps {
  workspaceId: string;
  serviceId: string;
  initialService: AppServiceDetails | null;
  initialError: string | null;
}

function EnvModuleView(props: EnvModuleViewProps) {
  const [service, setService] = useState<AppServiceDetails | null>(props.initialService);
  const [envList, setEnvList] = useState<AppServiceEnvVar[]>(
    props.initialService ? props.initialService.env : []
  );
  const [newKey, setNewKey] = useState("");
  const [newVal, setNewVal] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(props.initialError);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);

  if (!service) {
    return (
      <div className="alert-error" role="alert">
        {error || "Serviço não encontrado."}
      </div>
    );
  }

  var apiBase =
    "/workspaces/" + props.workspaceId + "/services/" + props.serviceId;

  function handleAdd() {
    var k = newKey.trim();
    if (!k) return;
    setEnvList(function (prev) {
      return prev.concat([{ key: k, value: newVal }]);
    });
    setNewKey("");
    setNewVal("");
  }

  function saveEnv(recreateAfter: boolean) {
    setSaving(true);
    setError(null);
    setInfoMsg(null);

    api
      .put<ApiEnvelope<AppServiceDetails>>(apiBase, { env: envList })
      .then(function (res) {
        if (res && res.data) {
          setService(res.data);
          setEnvList(res.data.env);
        }
        if (recreateAfter) {
          return api
            .post<ApiEnvelope<AppServiceDetails>>(apiBase + "/toggle", {
              enabled: true,
              recreate: true,
            })
            .then(function (restarted) {
              if (restarted && restarted.data) {
                setService(restarted.data);
              }
              setInfoMsg("Variáveis salvas e container reiniciado.");
            });
        }
        setInfoMsg("Variáveis de ambiente salvas com sucesso.");
        return null;
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao salvar variáveis.");
      })
      .then(function () {
        setSaving(false);
      });
  }

  return (
    <div>
      <ServiceModuleHeader
        workspaceId={props.workspaceId}
        serviceId={props.serviceId}
        serviceName={service.name}
        moduleTitle="Variáveis de Ambiente"
        moduleSubtitle="Defina as variáveis de ambiente injetadas no container do serviço."
        activeSlug="env"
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
        <div className="row clearfix">
          <div className="col-2">
            <div className="form-group">
              <label className="form-label">Nova Chave (KEY)</label>
              <input
                type="text"
                className="form-input"
                placeholder="Ex.: NODE_ENV, DATABASE_URL"
                value={newKey}
                onChange={function (e) {
                  setNewKey(e.target.value);
                }}
              />
            </div>
          </div>
          <div className="col-2">
            <div className="form-group">
              <label className="form-label">Valor (VALUE)</label>
              <input
                type="text"
                className="form-input"
                placeholder="Ex.: production"
                value={newVal}
                onChange={function (e) {
                  setNewVal(e.target.value);
                }}
              />
            </div>
          </div>
        </div>

        <div className="ws-actions-inline app-sub-actions">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={!newKey.trim()}
            onClick={handleAdd}
          >
            + Adicionar Variável
          </button>
        </div>

        {envList.length === 0 ? (
          <div className="ws-service-empty">
            Nenhuma variável de ambiente definida.
          </div>
        ) : (
          <div className="table-scroll">
            <table className="stats-table">
              <thead>
                <tr>
                  <th>Chave</th>
                  <th>Valor</th>
                  <th className="ws-col-actions">Ação</th>
                </tr>
              </thead>
              <tbody>
                {envList.map(function (item, idx) {
                  return (
                    <tr key={item.key + "-" + idx}>
                      <td>
                        <input
                          type="text"
                          className="form-input app-table-input"
                          value={item.key}
                          onChange={function (e) {
                            var v = e.target.value;
                            setEnvList(function (prev) {
                              return prev.map(function (r, i) {
                                return i === idx ? { ...r, key: v } : r;
                              });
                            });
                          }}
                        />
                      </td>
                      <td>
                        <input
                          type="text"
                          className="form-input app-table-input"
                          value={item.value}
                          onChange={function (e) {
                            var v = e.target.value;
                            setEnvList(function (prev) {
                              return prev.map(function (r, i) {
                                return i === idx ? { ...r, value: v } : r;
                              });
                            });
                          }}
                        />
                      </td>
                      <td className="ws-col-actions">
                        <button
                          type="button"
                          className="btn btn-danger-outline btn-sm"
                          onClick={function () {
                            setEnvList(function (prev) {
                              return prev.filter(function (_, i) {
                                return i !== idx;
                              });
                            });
                          }}
                        >
                          Remover
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        <div className="ws-form-actions">
          <button
            type="button"
            className="btn btn-primary"
            disabled={saving}
            onClick={function () {
              saveEnv(false);
            }}
          >
            {saving ? "Salvando..." : "Salvar Variáveis"}
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={saving}
            onClick={function () {
              saveEnv(true);
            }}
          >
            Salvar e Reiniciar Container
          </button>
        </div>
      </div>
    </div>
  );
}

export default (
  <Page
    url="/workspaces/:id/services/:serviceId/env"
    route={async (params) => {
      var loaded = await fetchServiceForModule(params.id, params.serviceId);
      return function ServiceEnvPage() {
        return (
          <EnvModuleView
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
