import React, { useState } from "react";
import { api, isAbortError } from "../../../lib/api";
import { Page } from "../../../lib/page";
import type { ApiEnvelope } from "../types";
import {
  fetchServiceForModule,
  ServiceModuleHeader,
  type AppServiceDetails,
  type TraefikMiddlewareRule,
  type TraefikRuleType,
} from "./types";

interface TraefikModuleViewProps {
  workspaceId: string;
  serviceId: string;
  initialService: AppServiceDetails | null;
  initialError: string | null;
}

function TraefikModuleView(props: TraefikModuleViewProps) {
  const [service, setService] = useState<AppServiceDetails | null>(props.initialService);
  const [rules, setRules] = useState<TraefikMiddlewareRule[]>(
    props.initialService ? props.initialService.traefikRules : []
  );
  const [ruleName, setRuleName] = useState("rate-limit");
  const [ruleType, setRuleType] = useState<TraefikRuleType>("rateLimit");
  const [rlAverage, setRlAverage] = useState("100");
  const [rlBurst, setRlBurst] = useState("50");
  const [rlPeriod, setRlPeriod] = useState("1m");
  const [ipRange, setIpRange] = useState("127.0.0.1/32");
  const [ipCloudflare, setIpCloudflare] = useState(false);
  const [ipCfRefreshSec, setIpCfRefreshSec] = useState("3600");
  const [ipCfRejectStatus, setIpCfRejectStatus] = useState("403");
  const [stripPrefixVal, setStripPrefixVal] = useState("/api");
  const [hdrKey, setHdrKey] = useState("X-Frame-Options");
  const [hdrVal, setHdrVal] = useState("SAMEORIGIN");
  const [basicAuthUsers, setBasicAuthUsers] = useState("");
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

  function persistRules(nextRules: TraefikMiddlewareRule[], msg: string) {
    setSaving(true);
    setError(null);
    setInfoMsg(null);

    api
      .put<ApiEnvelope<AppServiceDetails>>(apiBase, { traefikRules: nextRules })
      .then(function (res) {
        if (res && res.data) {
          setService(res.data);
          setRules(res.data.traefikRules);
        }
        setInfoMsg(msg);
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao salvar regras Traefik.");
      })
      .then(function () {
        setSaving(false);
      });
  }

  function handleAdd(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    var rName = ruleName.trim() || ruleType;
    var cfg: Record<string, any> = {};

    if (ruleType === "rateLimit") {
      cfg = {
        average: Number(rlAverage) || 100,
        burst: Number(rlBurst) || 50,
        period: rlPeriod.trim() || "1m",
      };
    } else if (ruleType === "ipAllowList") {
      var parsedRanges = ipRange
        .split(",")
        .map(function (s) {
          return s.trim();
        })
        .filter(Boolean);
      if (ipCloudflare) {
        cfg = {
          sourceRange: parsedRanges,
          cloudflare: true,
          cloudflareApiUrl: "https://api.cloudflare.com/client/v4/ips",
          refreshIntervalSeconds: Math.max(60, Number(ipCfRefreshSec) || 3600),
          rejectStatusCode: Number(ipCfRejectStatus) || 403,
        };
      } else {
        cfg = {
          sourceRange: parsedRanges.length > 0 ? parsedRanges : ["127.0.0.1/32"],
          cloudflare: false,
        };
      }
    } else if (ruleType === "stripPrefix") {
      cfg = { prefix: stripPrefixVal.trim() || "/" };
    } else if (ruleType === "redirectScheme") {
      cfg = { scheme: "https", permanent: true };
    } else if (ruleType === "headers") {
      var hObj: Record<string, string> = {};
      if (hdrKey.trim()) hObj[hdrKey.trim()] = hdrVal;
      cfg = { customResponseHeaders: hObj };
    } else if (ruleType === "basicAuth") {
      cfg = { users: basicAuthUsers.trim() };
    }

    var next = rules.concat([
      {
        id: String(Date.now()),
        name: rName,
        type: ruleType,
        enabled: true,
        config: cfg,
      },
    ]);
    persistRules(next, "Regra Traefik '" + rName + "' adicionada.");
  }

  function handleToggle(ruleId: string) {
    var next = rules.map(function (r) {
      return r.id === ruleId ? { ...r, enabled: !r.enabled } : r;
    });
    persistRules(next, "Estado da regra atualizado.");
  }

  function handleRemove(ruleId: string) {
    var next = rules.filter(function (r) {
      return r.id !== ruleId;
    });
    persistRules(next, "Regra Traefik removida.");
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
          setRules(res.data.traefikRules);
        }
        setInfoMsg("Containers recriados com as novas labels de middleware Traefik.");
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
        serviceName={service.name}
        moduleTitle="Regras Traefik"
        moduleSubtitle="Configure middlewares via Docker Labels (Rate Limit, IP Allow List, Headers, Strip Prefix e Basic Auth)."
        activeSlug="traefik"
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

      {service.configOutdated && service.exists ? (
        <div className="alert-warn clearfix" role="status">
          <span className="alert-warn-text">
            As regras de middleware nas labels Traefik foram alteradas. Recrie os containers para aplicar.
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
        <form onSubmit={handleAdd}>
          <div className="row clearfix">
            <div className="col-2">
              <div className="form-group">
                <label className="form-label">Nome da Regra</label>
                <input
                  type="text"
                  className="form-input"
                  value={ruleName}
                  onChange={function (e) {
                    setRuleName(e.target.value);
                  }}
                />
              </div>
            </div>
            <div className="col-2">
              <div className="form-group">
                <label className="form-label">Tipo de Middleware</label>
                <select
                  className="form-input"
                  value={ruleType}
                  onChange={function (e) {
                    var t = e.target.value as TraefikRuleType;
                    setRuleType(t);
                    setRuleName(t);
                  }}
                >
                  <option value="rateLimit">Rate Limit (Limite de Requisições)</option>
                  <option value="ipAllowList">IP Allow List (Filtrar por IP / Cloudflare)</option>
                  <option value="stripPrefix">Strip Prefix (Remover Prefixo)</option>
                  <option value="redirectScheme">Redirect HTTPS</option>
                  <option value="headers">Custom Response Headers</option>
                  <option value="basicAuth">Basic Auth (htpasswd)</option>
                </select>
              </div>
            </div>
          </div>

          {ruleType === "rateLimit" ? (
            <div className="row clearfix">
              <div className="col-4">
                <div className="form-group">
                  <label className="form-label">Média (average)</label>
                  <input
                    type="number"
                    className="form-input"
                    value={rlAverage}
                    onChange={function (e) {
                      setRlAverage(e.target.value);
                    }}
                  />
                </div>
              </div>
              <div className="col-4">
                <div className="form-group">
                  <label className="form-label">Rajada (burst)</label>
                  <input
                    type="number"
                    className="form-input"
                    value={rlBurst}
                    onChange={function (e) {
                      setRlBurst(e.target.value);
                    }}
                  />
                </div>
              </div>
              <div className="col-4">
                <div className="form-group">
                  <label className="form-label">Período (ex.: 1s, 1m)</label>
                  <input
                    type="text"
                    className="form-input"
                    value={rlPeriod}
                    onChange={function (e) {
                      setRlPeriod(e.target.value);
                    }}
                  />
                </div>
              </div>
            </div>
          ) : null}

          {ruleType === "ipAllowList" ? (
            <div>
              <div className="form-group">
                <label className="form-label">
                  IPs / CIDRs permitidos (separados por vírgula)
                </label>
                <input
                  type="text"
                  className="form-input"
                  placeholder={
                    ipCloudflare
                      ? "Ex.: 0.0.0.0/0 (qualquer IP via Cloudflare) ou 203.0.113.10/32, 198.51.100.0/24"
                      : "Ex.: 127.0.0.1/32, 192.168.1.0/24"
                  }
                  value={ipRange}
                  onChange={function (e) {
                    setIpRange(e.target.value);
                  }}
                />
              </div>

              <div className="form-group">
                <label className="dbm-check-label">
                  <input
                    type="checkbox"
                    checked={ipCloudflare}
                    onChange={function (e) {
                      setIpCloudflare(e.target.checked);
                    }}
                  />{" "}
                  <strong>Ativar Cloudflare</strong> — validar via plugin Traefik se a requisição vem da Cloudflare antes de filtrar os IPs permitidos
                </label>
              </div>

              {ipCloudflare ? (
                <div className="cf-plugin-box">
                  <p className="module-desc">
                    O plugin <code>cloudflareipallowlist</code> consulta{" "}
                    <code>https://api.cloudflare.com/client/v4/ips</code> (IPv4 e IPv6), verifica se o IP de origem da conexão pertence à Cloudflare e, em seguida, valida o IP real do cliente (<code>CF-Connecting-IP</code>) contra os IPs/CIDRs permitidos acima. Use <code>0.0.0.0/0</code> para permitir qualquer IP (IPv4/IPv6) desde que passe pela Cloudflare.
                  </p>
                  <div className="row clearfix">
                    <div className="col-2">
                      <div className="form-group">
                        <label className="form-label">
                          Atualizar lista Cloudflare a cada (segundos)
                        </label>
                        <input
                          type="number"
                          className="form-input"
                          min={60}
                          max={86400}
                          value={ipCfRefreshSec}
                          onChange={function (e) {
                            setIpCfRefreshSec(e.target.value);
                          }}
                        />
                      </div>
                    </div>
                    <div className="col-2">
                      <div className="form-group">
                        <label className="form-label">Status HTTP ao bloquear</label>
                        <select
                          className="form-input"
                          value={ipCfRejectStatus}
                          onChange={function (e) {
                            setIpCfRejectStatus(e.target.value);
                          }}
                        >
                          <option value="403">403 Forbidden (Padrão)</option>
                          <option value="401">401 Unauthorized</option>
                          <option value="404">404 Not Found</option>
                          <option value="429">429 Too Many Requests</option>
                        </select>
                      </div>
                    </div>
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}

          {ruleType === "stripPrefix" ? (
            <div className="form-group">
              <label className="form-label">Prefixo a remover</label>
              <input
                type="text"
                className="form-input"
                value={stripPrefixVal}
                onChange={function (e) {
                  setStripPrefixVal(e.target.value);
                }}
              />
            </div>
          ) : null}

          {ruleType === "headers" ? (
            <div className="row clearfix">
              <div className="col-2">
                <div className="form-group">
                  <label className="form-label">Header</label>
                  <input
                    type="text"
                    className="form-input"
                    value={hdrKey}
                    onChange={function (e) {
                      setHdrKey(e.target.value);
                    }}
                  />
                </div>
              </div>
              <div className="col-2">
                <div className="form-group">
                  <label className="form-label">Valor</label>
                  <input
                    type="text"
                    className="form-input"
                    value={hdrVal}
                    onChange={function (e) {
                      setHdrVal(e.target.value);
                    }}
                  />
                </div>
              </div>
            </div>
          ) : null}

          {ruleType === "basicAuth" ? (
            <div className="form-group">
              <label className="form-label">Usuários (user:hash separados por vírgula)</label>
              <input
                type="text"
                className="form-input"
                value={basicAuthUsers}
                onChange={function (e) {
                  setBasicAuthUsers(e.target.value);
                }}
              />
            </div>
          ) : null}

          <div className="app-sub-actions">
            <button
              type="submit"
              className="btn btn-primary btn-sm"
              disabled={saving}
            >
              {saving ? "Salvando..." : "+ Adicionar Regra Traefik"}
            </button>
          </div>
        </form>

        {rules.length === 0 ? (
          <div className="ws-service-empty">
            Nenhuma regra Traefik criada ainda.
          </div>
        ) : (
          <div className="table-scroll">
            <table className="stats-table">
              <thead>
                <tr>
                  <th>Nome</th>
                  <th>Tipo</th>
                  <th>Parâmetros</th>
                  <th>Estado</th>
                  <th className="ws-col-actions">Ações</th>
                </tr>
              </thead>
              <tbody>
                {rules.map(function (r) {
                  return (
                    <tr key={r.id}>
                      <td>
                        <strong>{r.name}</strong>
                      </td>
                      <td>
                        <code className="ws-code">{r.type}</code>
                        {r.type === "ipAllowList" && r.config && r.config.cloudflare ? (
                          <span>
                            {" "}
                            <span className="cf-badge">Cloudflare Plugin</span>
                          </span>
                        ) : null}
                      </td>
                      <td>
                        {r.type === "ipAllowList" && r.config && r.config.cloudflare ? (
                          <code className="ws-code">
                            CF IPs (api.cloudflare.com) →{" "}
                            {!Array.isArray(r.config.sourceRange) ||
                            r.config.sourceRange.length === 0 ||
                            r.config.sourceRange.indexOf("0.0.0.0/0") !== -1 ||
                            r.config.sourceRange.indexOf("::/0") !== -1 ||
                            r.config.sourceRange.indexOf("*") !== -1
                              ? "Qualquer IP via CF (0.0.0.0/0)"
                              : r.config.sourceRange.join(", ")}{" "}
                            · HTTP {r.config.rejectStatusCode || 403}
                          </code>
                        ) : (
                          <code className="ws-code">{JSON.stringify(r.config)}</code>
                        )}
                      </td>
                      <td>
                        <span
                          className={
                            r.enabled
                              ? "live-badge live-badge-online"
                              : "live-badge live-badge-warn"
                          }
                        >
                          {r.enabled ? "Ativa" : "Inativa"}
                        </span>
                      </td>
                      <td className="ws-col-actions">
                        <div className="ws-actions-inline">
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            disabled={saving}
                            onClick={function () {
                              handleToggle(r.id);
                            }}
                          >
                            {r.enabled ? "Desativar" : "Ativar"}
                          </button>
                          <button
                            type="button"
                            className="btn btn-danger-outline btn-sm"
                            disabled={saving}
                            onClick={function () {
                              handleRemove(r.id);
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
    url="/workspaces/:id/services/:serviceId/traefik"
    route={async (params) => {
      var loaded = await fetchServiceForModule(params.id, params.serviceId);
      return function ServiceTraefikPage() {
        return (
          <TraefikModuleView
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
