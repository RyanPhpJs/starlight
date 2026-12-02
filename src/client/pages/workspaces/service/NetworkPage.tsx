import React, { useState } from "react";
import { api, isAbortError } from "../../../lib/api";
import { Page } from "../../../lib/page";
import type { ApiEnvelope } from "../types";
import {
  fetchServiceForModule,
  ServiceModuleHeader,
  type AppServiceActivePort,
  type AppServiceDetails,
  type AppServicePortMapping,
} from "./types";

interface NetworkModuleViewProps {
  workspaceId: string;
  serviceId: string;
  initialService: AppServiceDetails | null;
  initialError: string | null;
}

function findMatchingActivePort(
  mapping: AppServicePortMapping,
  activePorts: AppServiceActivePort[]
): AppServiceActivePort | null {
  for (var i = 0; i < activePorts.length; i++) {
    var ap = activePorts[i];
    if (ap.containerPort !== mapping.containerPort) continue;
    if (ap.protocol !== mapping.protocol) continue;
    if (mapping.hostPort > 0 && ap.hostPort !== mapping.hostPort) continue;
    if (mapping.hostIp === "127.0.0.1" && ap.hostIp !== "127.0.0.1") continue;
    return ap;
  }
  return null;
}

function NetworkModuleView(props: NetworkModuleViewProps) {
  const [service, setService] = useState<AppServiceDetails | null>(props.initialService);
  const [ports, setPorts] = useState<AppServicePortMapping[]>(
    props.initialService && Array.isArray(props.initialService.exportedPorts)
      ? props.initialService.exportedPorts
      : []
  );
  const [containerPortInput, setContainerPortInput] = useState("");
  const [hostPortInput, setHostPortInput] = useState("");
  const [protocol, setProtocol] = useState<"tcp" | "udp">("tcp");
  const [hostIp, setHostIp] = useState<"0.0.0.0" | "127.0.0.1">("0.0.0.0");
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
  var activePorts = Array.isArray(currentSvc.activePorts) ? currentSvc.activePorts : [];
  var apiBase =
    "/workspaces/" + props.workspaceId + "/services/" + props.serviceId;

  function persistPorts(
    nextPorts: AppServicePortMapping[],
    recreateAfter: boolean,
    successMessage: string
  ) {
    setSaving(true);
    setError(null);
    setInfoMsg(null);

    api
      .put<ApiEnvelope<AppServiceDetails>>(apiBase, {
        exportedPorts: nextPorts,
      })
      .then(function (res) {
        if (res && res.data) {
          setService(res.data);
          setPorts(Array.isArray(res.data.exportedPorts) ? res.data.exportedPorts : []);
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
                setPorts(
                  Array.isArray(restarted.data.exportedPorts)
                    ? restarted.data.exportedPorts
                    : []
                );
              }
              setInfoMsg("Portas aplicadas e container recriado com sucesso.");
            });
        }
        setInfoMsg(successMessage);
        return null;
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao salvar portas de rede.");
      })
      .then(function () {
        setSaving(false);
      });
  }

  function handleAddPort(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setInfoMsg(null);

    var cPort = Number(containerPortInput.trim());
    if (!Number.isInteger(cPort) || cPort < 1 || cPort > 65535) {
      setError("Informe uma porta válida para o container (1–65535).");
      return;
    }

    var trimmedHost = hostPortInput.trim();
    var hPort = 0;
    if (trimmedHost !== "") {
      hPort = Number(trimmedHost);
      if (!Number.isInteger(hPort) || hPort < 0 || hPort > 65535) {
        setError(
          "Informe uma porta válida para o host (1–65535) ou deixe em branco para porta automática."
        );
        return;
      }
    }

    if (hPort > 0) {
      var conflict = ports.some(function (p) {
        return p.hostPort === hPort && p.protocol === protocol;
      });
      if (conflict) {
        setError(
          "A porta " +
            hPort +
            "/" +
            protocol.toUpperCase() +
            " no host já está configurada neste serviço."
        );
        return;
      }
    }

    var duplicate = ports.some(function (p) {
      return (
        p.containerPort === cPort &&
        p.hostPort === hPort &&
        p.hostIp === hostIp &&
        p.protocol === protocol
      );
    });
    if (duplicate) {
      setError("Este mapeamento de porta já está na lista.");
      return;
    }

    var next: AppServicePortMapping[] = ports.concat([
      {
        id: String(Date.now()) + "_" + String(ports.length),
        containerPort: cPort,
        hostPort: hPort,
        hostIp: hostIp,
        protocol: protocol,
      },
    ]);

    setContainerPortInput("");
    setHostPortInput("");
    persistPorts(
      next,
      false,
      "Porta " +
        cPort +
        "/" +
        protocol.toUpperCase() +
        " adicionada. Recrie o container para aplicar no Docker."
    );
  }

  function handleRemovePort(mappingId: string) {
    var next = ports.filter(function (p) {
      return p.id !== mappingId;
    });
    persistPorts(
      next,
      false,
      "Porta removida da lista. Recrie o container para atualizar o Docker."
    );
  }

  function handleRecreateNow() {
    persistPorts(ports, true, "Portas aplicadas e container recriado com sucesso.");
  }

  return (
    <div>
      <ServiceModuleHeader
        workspaceId={props.workspaceId}
        serviceId={props.serviceId}
        serviceName={currentSvc.name}
        moduleTitle="Rede"
        moduleSubtitle="Defina quais portas do container serão exportadas para o host."
        activeSlug="network"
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
            As portas exportadas foram modificadas e entram em vigor após recriar o container.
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
        <h2 className="net-card-title">Informações de Rede Interna</h2>
        <div className="net-info-bar">
          <span className="net-info-item">
            Rede do Workspace: <code>{currentSvc.networkName}</code>
          </span>
          <span className="net-info-item">
            Alias DNS interno: <code>{currentSvc.slug}</code>
          </span>
          <span className="net-info-item">
            IPv4 no Container:{" "}
            <code>{currentSvc.ipv4 || "Container desligado"}</code>
          </span>
        </div>
        <p className="module-desc app-module-note">
          O roteamento HTTP/HTTPS via Traefik é configurado de forma independente no módulo{" "}
          <strong>Domínios</strong> (acessando o container diretamente pela rede interna do
          workspace). Exportar ou remover portas aqui não afeta os domínios do Traefik.
        </p>
      </div>

      <div className="panel-card">
        <h2 className="net-card-title">Exportar Porta para o Host</h2>
        <form onSubmit={handleAddPort}>
          <div className="row clearfix">
            <div className="col-4">
              <div className="form-group">
                <label className="form-label" htmlFor="net-container-port">
                  Porta no Container
                </label>
                <input
                  id="net-container-port"
                  type="number"
                  className="form-input"
                  min={1}
                  max={65535}
                  placeholder="Ex.: 3000"
                  value={containerPortInput}
                  onChange={function (e) {
                    setContainerPortInput(e.target.value);
                  }}
                  disabled={saving}
                />
              </div>
            </div>

            <div className="col-4">
              <div className="form-group">
                <label className="form-label" htmlFor="net-host-port">
                  Porta no Host (opcional)
                </label>
                <input
                  id="net-host-port"
                  type="number"
                  className="form-input"
                  min={0}
                  max={65535}
                  placeholder="Vazio = automática"
                  value={hostPortInput}
                  onChange={function (e) {
                    setHostPortInput(e.target.value);
                  }}
                  disabled={saving}
                />
              </div>
            </div>

            <div className="col-4">
              <div className="form-group">
                <label className="form-label" htmlFor="net-protocol">
                  Protocolo
                </label>
                <select
                  id="net-protocol"
                  className="form-input"
                  value={protocol}
                  onChange={function (e) {
                    setProtocol(e.target.value as "tcp" | "udp");
                  }}
                  disabled={saving}
                >
                  <option value="tcp">TCP</option>
                  <option value="udp">UDP</option>
                </select>
              </div>
            </div>

            <div className="col-4">
              <div className="form-group">
                <label className="form-label" htmlFor="net-host-ip">
                  Interface no Host
                </label>
                <select
                  id="net-host-ip"
                  className="form-input"
                  value={hostIp}
                  onChange={function (e) {
                    setHostIp(e.target.value as "0.0.0.0" | "127.0.0.1");
                  }}
                  disabled={saving}
                >
                  <option value="0.0.0.0">0.0.0.0 (Todas as interfaces)</option>
                  <option value="127.0.0.1">127.0.0.1 (Apenas local)</option>
                </select>
              </div>
            </div>
          </div>

          <div className="app-sub-actions">
            <button
              type="submit"
              className="btn btn-primary btn-sm"
              disabled={saving || !containerPortInput.trim()}
            >
              {saving ? "Salvando..." : "+ Adicionar Porta"}
            </button>
          </div>
        </form>

        <h3 className="net-card-subtitle">Portas Exportadas</h3>
        {ports.length === 0 ? (
          <div className="ws-service-empty">
            Nenhuma porta exportada para o host. O serviço permanece acessível apenas pela
            rede interna do workspace e pelos domínios configurados no Traefik.
          </div>
        ) : (
          <div className="table-scroll">
            <table className="stats-table">
              <thead>
                <tr>
                  <th>Porta no Container</th>
                  <th>Exposição no Host</th>
                  <th>Protocolo</th>
                  <th>Status no Container</th>
                  <th className="ws-col-actions">Ação</th>
                </tr>
              </thead>
              <tbody>
                {ports.map(function (p) {
                  var matched = findMatchingActivePort(p, activePorts);
                  var hostLabel =
                    p.hostPort > 0
                      ? p.hostIp + ":" + p.hostPort
                      : matched
                        ? matched.hostIp + ":" + matched.hostPort + " (auto)"
                        : p.hostIp + ":automática";

                  return (
                    <tr key={p.id}>
                      <td>
                        <code className="ws-code">{p.containerPort}</code>
                      </td>
                      <td>
                        <code className="ws-code">{hostLabel}</code>
                      </td>
                      <td>
                        <span className="cron-type-badge net-proto-badge">
                          {p.protocol.toUpperCase()}
                        </span>
                      </td>
                      <td>
                        {currentSvc.running && matched ? (
                          <span className="live-badge live-badge-online">
                            Ativa ({matched.hostIp}:{matched.hostPort})
                          </span>
                        ) : currentSvc.exists ? (
                          <span className="live-badge live-badge-warn">
                            {currentSvc.running
                              ? "Pendente (recrie o container)"
                              : "Container parado"}
                          </span>
                        ) : (
                          <span className="live-badge live-badge-warn">
                            Aguardando iniciar
                          </span>
                        )}
                      </td>
                      <td className="ws-col-actions">
                        <button
                          type="button"
                          className="btn btn-danger btn-xs"
                          disabled={saving}
                          onClick={function () {
                            handleRemovePort(p.id);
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
            onClick={handleRecreateNow}
          >
            {saving ? "Aplicando..." : "Salvar e Recriar Container"}
          </button>
        </div>
      </div>
    </div>
  );
}

export default (
  <Page
    url="/workspaces/:id/services/:serviceId/network"
    route={async (params) => {
      var loaded = await fetchServiceForModule(params.id, params.serviceId);
      return function ServiceNetworkPage() {
        return (
          <NetworkModuleView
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
