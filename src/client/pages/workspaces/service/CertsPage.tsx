import React, { useState } from "react";
import { api, isAbortError } from "../../../lib/api";
import { Page } from "../../../lib/page";
import { formatDateTime, type ApiEnvelope } from "../types";
import {
  fetchServiceForModule,
  ServiceModuleHeader,
  type AppServiceCertificate,
  type AppServiceDetails,
} from "./types";

interface CertsModuleViewProps {
  workspaceId: string;
  serviceId: string;
  initialService: AppServiceDetails | null;
  initialError: string | null;
}

function CertsModuleView(props: CertsModuleViewProps) {
  const [service, setService] = useState<AppServiceDetails | null>(props.initialService);
  const [domain, setDomain] = useState("");
  const [certType, setCertType] = useState<"self-signed" | "letsencrypt">("self-signed");
  const [days, setDays] = useState("365");
  const [busy, setBusy] = useState(false);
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

  function handleCreate(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    var cleanDomain = domain.trim().toLowerCase();
    if (!cleanDomain) return;

    setBusy(true);
    setError(null);
    setInfoMsg(null);

    api
      .post<ApiEnvelope<AppServiceCertificate>>(apiBase + "/certs", {
        domain: cleanDomain,
        type: certType,
        days: Number(days) || 365,
      })
      .then(function () {
        setDomain("");
        return api.get<ApiEnvelope<AppServiceDetails>>(apiBase);
      })
      .then(function (detailRes) {
        if (detailRes && detailRes.data) setService(detailRes.data);
        setInfoMsg(
          "Certificado (" +
            (certType === "self-signed" ? "Autoassinado" : "Let's Encrypt") +
            ") criado para " +
            cleanDomain +
            "."
        );
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao gerar certificado.");
      })
      .then(function () {
        setBusy(false);
      });
  }

  function handleRemove(certId: string) {
    setBusy(true);
    setError(null);

    api
      .delete(apiBase + "/certs", { certId: certId })
      .then(function () {
        return api.get<ApiEnvelope<AppServiceDetails>>(apiBase);
      })
      .then(function (detailRes) {
        if (detailRes && detailRes.data) setService(detailRes.data);
        setInfoMsg("Certificado removido.");
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao remover certificado.");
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
        serviceName={service.name}
        moduleTitle="Certificados SSL"
        moduleSubtitle="Gere certificados Autoassinados (OpenSSL) ou configure emissão automática via Let's Encrypt."
        activeSlug="certs"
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
                <label className="form-label">Domínio</label>
                <input
                  type="text"
                  className="form-input"
                  placeholder="app.meudominio.com"
                  value={domain}
                  onChange={function (e) {
                    setDomain(e.target.value);
                  }}
                  disabled={busy}
                />
              </div>
            </div>
            <div className="col-4">
              <div className="form-group">
                <label className="form-label">Tipo</label>
                <select
                  className="form-input"
                  value={certType}
                  onChange={function (e) {
                    setCertType(e.target.value as "self-signed" | "letsencrypt");
                  }}
                  disabled={busy}
                >
                  <option value="self-signed">Autoassinado (OpenSSL)</option>
                  <option value="letsencrypt">Let's Encrypt (Traefik ACME)</option>
                </select>
              </div>
            </div>
            <div className="col-4">
              <div className="form-group">
                <label className="form-label">Validade (dias)</label>
                <input
                  type="number"
                  className="form-input"
                  min={1}
                  max={3650}
                  value={certType === "letsencrypt" ? "90" : days}
                  disabled={busy || certType === "letsencrypt"}
                  onChange={function (e) {
                    setDays(e.target.value);
                  }}
                />
              </div>
            </div>
          </div>

          <div className="app-sub-actions">
            <button
              type="submit"
              className="btn btn-primary btn-sm"
              disabled={busy || !domain.trim()}
            >
              {busy ? "Gerando..." : "+ Criar Certificado"}
            </button>
          </div>
        </form>

        {service.certificates.length === 0 ? (
          <div className="ws-service-empty">
            Nenhum certificado cadastrado para este serviço.
          </div>
        ) : (
          <div className="table-scroll">
            <table className="stats-table">
              <thead>
                <tr>
                  <th>Domínio</th>
                  <th>Tipo</th>
                  <th>Validade</th>
                  <th>Detalhes</th>
                  <th className="ws-col-actions">Ação</th>
                </tr>
              </thead>
              <tbody>
                {service.certificates.map(function (c) {
                  return (
                    <tr key={c.id}>
                      <td>
                        <strong>{c.domain}</strong>
                      </td>
                      <td>
                        <span className="ws-net-badge">
                          {c.type === "self-signed" ? "Autoassinado" : "Let's Encrypt"}
                        </span>
                      </td>
                      <td>{c.expiresAt ? formatDateTime(c.expiresAt) : "-"}</td>
                      <td>
                        <span className="ws-desc-inline">
                          {c.certPath || c.note || "-"}
                        </span>
                      </td>
                      <td className="ws-col-actions">
                        <button
                          type="button"
                          className="btn btn-danger-outline btn-sm"
                          disabled={busy}
                          onClick={function () {
                            handleRemove(c.id);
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
    url="/workspaces/:id/services/:serviceId/certs"
    route={async (params) => {
      var loaded = await fetchServiceForModule(params.id, params.serviceId);
      return function ServiceCertsPage() {
        return (
          <CertsModuleView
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
