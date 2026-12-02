import React, { useState } from "react";
import { api, isAbortError } from "../../../lib/api";
import { Page } from "../../../lib/page";
import type { ApiEnvelope } from "../types";
import {
  fetchServiceForModule,
  ServiceModuleHeader,
  type AppServiceDetails,
  type AppServiceDomain,
} from "./types";

interface DomainsModuleViewProps {
  workspaceId: string;
  serviceId: string;
  initialService: AppServiceDetails | null;
  initialError: string | null;
}

function DomainsModuleView(props: DomainsModuleViewProps) {
  const [service, setService] = useState<AppServiceDetails | null>(props.initialService);
  const [domains, setDomains] = useState<AppServiceDomain[]>(
    props.initialService ? props.initialService.domains : []
  );
  const [host, setHost] = useState("");
  const [pathPrefix, setPathPrefix] = useState("");
  const [port, setPort] = useState("3000");
  const [targetScheme, setTargetScheme] = useState<"http" | "https">("http");
  const [tlsMode, setTlsMode] = useState<"letsencrypt" | "custom" | "http">(
    "letsencrypt"
  );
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

  var currentSvc = service;
  var apiBase =
    "/workspaces/" + props.workspaceId + "/services/" + props.serviceId;

  function persistDomains(nextDomains: AppServiceDomain[], message: string) {
    setSaving(true);
    setError(null);
    setInfoMsg(null);

    api
      .put<ApiEnvelope<AppServiceDetails>>(apiBase, { domains: nextDomains })
      .then(function (res) {
        if (res && res.data) {
          setService(res.data);
          setDomains(res.data.domains);
        }
        setInfoMsg(message);
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao salvar domínios.");
      })
      .then(function () {
        setSaving(false);
      });
  }

  function handleAdd(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    var cleanHost = host.trim().toLowerCase();
    if (!cleanHost) return;

    var next: AppServiceDomain[] = domains.concat([
      {
        id: String(Date.now()),
        host: cleanHost,
        pathPrefix: pathPrefix.trim(),
        https: tlsMode !== "http",
        certResolver: tlsMode === "http" ? "" : tlsMode,
        certificateId: "",
        targetPort: Number(port) || 3000,
        targetScheme: targetScheme,
      },
    ]);
    setHost("");
    setPathPrefix("");
    persistDomains(next, "Domínio " + cleanHost + " salvo no Traefik.");
  }

  function handleRemove(domainId: string) {
    var next = domains.filter(function (d) {
      return d.id !== domainId;
    });
    persistDomains(next, "Domínio removido.");
  }

  function handleRecreateNow() {
    setSaving(true);
    setError(null);
    setInfoMsg(null);
    api
      .post<ApiEnvelope<AppServiceDetails>>(apiBase + "/toggle", {
        enabled: true,
        recreate: true,
      })
      .then(function (res) {
        if (res && res.data) {
          setService(res.data);
          setDomains(res.data.domains);
        }
        setInfoMsg("Containers recriados com as novas labels Traefik.");
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao recriar containers.");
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
        serviceName={currentSvc.name}
        moduleTitle="Domínios"
        moduleSubtitle="Roteamento de domínios via Docker Labels no Traefik (load balancing automático entre réplicas)."
        activeSlug="domains"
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

      {currentSvc.configOutdated && currentSvc.exists ? (
        <div className="alert-warn clearfix" role="status">
          <span className="alert-warn-text">
            As labels Traefik foram alteradas. Recrie os containers para aplicar os domínios.
          </span>
          <button
            type="button"
            className="btn btn-primary btn-sm alert-warn-btn"
            disabled={saving}
            onClick={handleRecreateNow}
          >
            {saving ? "Aplicando..." : "Recriar Container Agora"}
          </button>
        </div>
      ) : null}

      <div className="panel-card">
        <p className="module-desc app-module-note">
          Traefik Docker Labels · Serviço compartilhado:{" "}
          <code>{"sl_svc_" + currentSvc.id.slice(0, 10)}</code> · Rede:{" "}
          <code>{currentSvc.networkName}</code> · Todas as réplicas apontam para o mesmo
          service com load balancing automático (sem arquivo YAML).
        </p>

        <form onSubmit={handleAdd}>
          <div className="row clearfix">
            <div className="col-2">
              <div className="form-group">
                <label className="form-label">Domínio (Host)</label>
                <input
                  type="text"
                  className="form-input"
                  placeholder="app.meudominio.com"
                  value={host}
                  onChange={function (e) {
                    setHost(e.target.value);
                  }}
                />
              </div>
            </div>
            <div className="col-2">
              <div className="form-group">
                <label className="form-label">Path Prefix (opcional)</label>
                <input
                  type="text"
                  className="form-input"
                  placeholder="/api"
                  value={pathPrefix}
                  onChange={function (e) {
                    setPathPrefix(e.target.value);
                  }}
                />
              </div>
            </div>
          </div>

          <div className="row clearfix">
            <div className="col-4">
              <div className="form-group">
                <label className="form-label">Protocolo no Container</label>
                <select
                  className="form-input"
                  value={targetScheme}
                  onChange={function (e) {
                    setTargetScheme(e.target.value as "http" | "https");
                  }}
                >
                  <option value="http">HTTP (no container)</option>
                  <option value="https">HTTPS (no container)</option>
                </select>
              </div>
            </div>
            <div className="col-4">
              <div className="form-group">
                <label className="form-label">Porta no Container</label>
                <input
                  type="number"
                  className="form-input"
                  value={port}
                  onChange={function (e) {
                    setPort(e.target.value);
                  }}
                />
              </div>
            </div>
            <div className="col-2">
              <div className="form-group">
                <label className="form-label">TLS Externo (Traefik)</label>
                <select
                  className="form-input"
                  value={tlsMode}
                  onChange={function (e) {
                    setTlsMode(e.target.value as "letsencrypt" | "custom" | "http");
                  }}
                >
                  <option value="letsencrypt">HTTPS (Let's Encrypt)</option>
                  <option value="custom">HTTPS (Autoassinado / Custom)</option>
                  <option value="http">Somente HTTP</option>
                </select>
              </div>
            </div>
          </div>

          <div className="app-sub-actions">
            <button
              type="submit"
              className="btn btn-primary btn-sm"
              disabled={saving || !host.trim()}
            >
              {saving ? "Salvando..." : "+ Adicionar Domínio"}
            </button>
          </div>
        </form>

        {domains.length === 0 ? (
          <div className="ws-service-empty">
            Nenhum domínio configurado para este serviço.
          </div>
        ) : (
          <div className="table-scroll">
            <table className="stats-table">
              <thead>
                <tr>
                  <th>Domínio</th>
                  <th>Path</th>
                  <th>Destino no Container</th>
                  <th>TLS Externo</th>
                  <th className="ws-col-actions">Ação</th>
                </tr>
              </thead>
              <tbody>
                {domains.map(function (d) {
                  var scheme = d.targetScheme === "https" ? "https" : "http";
                  return (
                    <tr key={d.id}>
                      <td>
                        <strong>{(d.https ? "https://" : "http://") + d.host}</strong>
                      </td>
                      <td>{d.pathPrefix || "/"}</td>
                      <td>
                        <code className="ws-code">
                          {scheme}://:{d.targetPort}
                        </code>
                      </td>
                      <td>
                        {d.https
                          ? d.certResolver === "letsencrypt"
                            ? "Let's Encrypt"
                            : "Autoassinado / TLS"
                          : "HTTP"}
                      </td>
                      <td className="ws-col-actions">
                        <button
                          type="button"
                          className="btn btn-danger-outline btn-sm"
                          disabled={saving}
                          onClick={function () {
                            handleRemove(d.id);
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
      </div>
    </div>
  );
}

export default (
  <Page
    url="/workspaces/:id/services/:serviceId/domains"
    route={async (params) => {
      var loaded = await fetchServiceForModule(params.id, params.serviceId);
      return function ServiceDomainsPage() {
        return (
          <DomainsModuleView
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
