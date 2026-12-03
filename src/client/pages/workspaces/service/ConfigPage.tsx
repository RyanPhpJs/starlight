import React, { useState } from "react";
import { api, isAbortError } from "../../../lib/api";
import { Page } from "../../../lib/page";
import type { ApiEnvelope } from "../types";
import {
  fetchServiceForModule,
  ServiceModuleHeader,
  type AppServiceDetails,
  type ManagedImageOption,
  type ServiceIdeType,
} from "./types";

interface ConfigModuleViewProps {
  workspaceId: string;
  serviceId: string;
  initialService: AppServiceDetails | null;
  initialImages: ManagedImageOption[];
  initialError: string | null;
}

function ConfigModuleView(props: ConfigModuleViewProps) {
  const [service, setService] = useState<AppServiceDetails | null>(props.initialService);
  const [cfgName, setCfgName] = useState(
    props.initialService ? props.initialService.name : ""
  );
  const [cfgSlug, setCfgSlug] = useState(
    props.initialService ? props.initialService.slug : ""
  );
  const [cfgImage, setCfgImage] = useState(
    props.initialService ? props.initialService.image : ""
  );
  const [cfgCommand, setCfgCommand] = useState(
    props.initialService ? props.initialService.command : ""
  );
  const [cfgWorkDir, setCfgWorkDir] = useState(
    props.initialService && props.initialService.containerWorkDir
      ? props.initialService.containerWorkDir
      : "/home/container"
  );
  const [cfgReplicas, setCfgReplicas] = useState(
    props.initialService &&
      typeof props.initialService.replicas === "number" &&
      props.initialService.replicas >= 1
      ? String(props.initialService.replicas)
      : "1"
  );
  const [cfgGpuAccess, setCfgGpuAccess] = useState(
    Boolean(props.initialService && props.initialService.gpuAccess)
  );
  const [cfgIdeType, setCfgIdeType] = useState<ServiceIdeType>(
    props.initialService && props.initialService.ideType === "theia"
      ? "theia"
      : "starlight"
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

  var apiBase =
    "/workspaces/" + props.workspaceId + "/services/" + props.serviceId;

  function saveConfig(recreateAfter: boolean) {
    var replicasNum = Number(cfgReplicas);
    if (!Number.isInteger(replicasNum) || replicasNum < 1 || replicasNum > 32) {
      setError("Informe uma quantidade de réplicas válida (inteiro entre 1 e 32).");
      return;
    }

    setSaving(true);
    setError(null);
    setInfoMsg(null);

    api
      .put<ApiEnvelope<AppServiceDetails>>(apiBase, {
        name: cfgName,
        slug: cfgSlug,
        image: cfgImage,
        command: cfgCommand,
        containerWorkDir: cfgWorkDir.trim() || "/home/container",
        replicas: replicasNum,
        gpuAccess: cfgGpuAccess,
        ideType: cfgIdeType,
      })
      .then(function (res) {
        if (res && res.data) {
          setService(res.data);
          setCfgName(res.data.name);
          setCfgSlug(res.data.slug);
          setCfgImage(res.data.image);
          setCfgCommand(res.data.command);
          setCfgWorkDir(res.data.containerWorkDir || "/home/container");
          setCfgReplicas(String(res.data.replicas || 1));
          setCfgGpuAccess(Boolean(res.data.gpuAccess));
          setCfgIdeType(res.data.ideType === "theia" ? "theia" : "starlight");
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
              setInfoMsg("Configurações aplicadas e container recriado.");
            });
        }
        setInfoMsg("Configurações salvas com sucesso.");
        return null;
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao salvar configurações.");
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
        moduleTitle="Configurações"
        moduleSubtitle="Defina a imagem Docker, workdir, comando inicial, réplicas, alias de rede e acesso à GPU."
        activeSlug="config"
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

      <div className="panel-card img-form-card">
        <div className="row clearfix">
          <div className="col-2">
            <div className="form-group">
              <label className="form-label">Nome do Serviço</label>
              <input
                type="text"
                className="form-input"
                value={cfgName}
                onChange={function (e) {
                  setCfgName(e.target.value);
                }}
                disabled={saving}
              />
            </div>
          </div>
          <div className="col-2">
            <div className="form-group">
              <label className="form-label">Alias de Rede (DNS interno)</label>
              <input
                type="text"
                className="form-input"
                value={cfgSlug}
                onChange={function (e) {
                  setCfgSlug(e.target.value);
                }}
                disabled={saving}
              />
            </div>
          </div>
        </div>

        {props.initialImages.length > 0 ? (
          <div className="form-group">
            <label className="form-label">Escolher imagem do painel</label>
            <select
              className="form-input"
              value={
                props.initialImages.some(function (i) {
                  return i.imageRef === cfgImage;
                })
                  ? cfgImage
                  : ""
              }
              onChange={function (e) {
                if (e.target.value) setCfgImage(e.target.value);
              }}
              disabled={saving}
            >
              <option value="">-- Usar imagem digitada abaixo --</option>
              {props.initialImages.map(function (img) {
                return (
                  <option key={img.id} value={img.imageRef}>
                    {img.imageRef}
                  </option>
                );
              })}
            </select>
          </div>
        ) : null}

        <div className="form-group">
          <label className="form-label">Imagem Docker</label>
          <input
            type="text"
            className="form-input"
            value={cfgImage}
            onChange={function (e) {
              setCfgImage(e.target.value);
            }}
            disabled={saving}
          />
        </div>

        <div className="form-group">
          <label className="form-label">Workdir no Container (Bind Mount)</label>
          <input
            type="text"
            className="form-input"
            placeholder="/home/container"
            value={cfgWorkDir}
            onChange={function (e) {
              setCfgWorkDir(e.target.value);
            }}
            disabled={saving}
          />
          <p className="status-note">
            Bind no container: <code>{service.workDir}</code> →{" "}
            <code>{cfgWorkDir.trim() || "/home/container"}</code>
          </p>
        </div>

        <div className="row clearfix">
          <div className="col-2">
            <div className="form-group">
              <label className="form-label">Comando Inicial</label>
              <input
                type="text"
                className="form-input"
                placeholder="Ex.: npm start ou node server.js (vazio usa CMD padrão da imagem)"
                value={cfgCommand}
                onChange={function (e) {
                  setCfgCommand(e.target.value);
                }}
                disabled={saving}
              />
            </div>
          </div>

          <div className="col-2">
            <div className="form-group">
              <label className="form-label" htmlFor="cfg-replicas">
                Quantidade de Réplicas
              </label>
              <input
                id="cfg-replicas"
                type="number"
                className="form-input"
                min={1}
                max={32}
                step={1}
                value={cfgReplicas}
                onChange={function (e) {
                  setCfgReplicas(e.target.value);
                }}
                disabled={saving}
              />
              <p className="status-note">
                Padrão: <code>1</code>. Se maior que 1, cria containers{" "}
                <code>_1</code>, <code>_2</code>... com load balancing automático no Traefik e
                injeta <code>STARLIGHT_REPLICA_TOTAL</code> e{" "}
                <code>STARLIGHT_REPLICA_ID</code> no ENV.
              </p>
            </div>
          </div>
        </div>

        <div className="form-group">
          <label className="form-label" htmlFor="cfg-ide-type">
            IDE do Serviço
          </label>
          <select
            id="cfg-ide-type"
            className="form-input"
            value={cfgIdeType}
            onChange={function (e) {
              setCfgIdeType(e.target.value === "theia" ? "theia" : "starlight");
            }}
            disabled={saving}
          >
            <option value="starlight">Starlight IDE (Padrão)</option>
            <option value="theia">Theia IDE (Eclipse Theia)</option>
          </select>
          <p className="status-note">
            {cfgIdeType === "theia"
              ? "Inicia um container isolado do Eclipse Theia sob demanda com terminal modificado conectado diretamente à cópia do container deste serviço."
              : "IDE própria do Starlight em container isolado (Monaco, LSPs, Chat LLM, ACP e terminal na cópia do container do serviço)."}
          </p>
        </div>

        {/* Acesso à GPU com detecção automática de hardware (iGPU / NVIDIA / AMD / DRM) */}
        <div className="gpu-config-box">
          <div className="gpu-config-head clearfix">
            <div className="gpu-config-title-wrap">
              <strong className="gpu-config-title">Acesso à GPU (Aceleração de Hardware)</strong>
              <p className="status-note gpu-config-sub">
                O ambiente detecta automaticamente o tipo de GPU do host (iGPU Intel/AMD, NVIDIA
                CUDA, AMD ROCm ou DRM) e configura os dispositivos/grupos corretos no container.
              </p>
            </div>
            <div className="gpu-config-switch">
              <label
                className={
                  "switch-control" + (saving ? " switch-control-disabled" : "")
                }
                title="Ativar ou desativar acesso à GPU neste container"
              >
                <input
                  type="checkbox"
                  checked={cfgGpuAccess}
                  disabled={saving}
                  onChange={function (e) {
                    setCfgGpuAccess(e.target.checked);
                  }}
                />
                <span className="switch-slider" />
              </label>
              <span
                className={
                  cfgGpuAccess
                    ? "live-badge live-badge-online db-switch-status"
                    : "live-badge live-badge-warn db-switch-status"
                }
              >
                {cfgGpuAccess ? "Ativado" : "Desativado"}
              </span>
            </div>
          </div>

          {service.hostHardware && service.hostHardware.gpus.length > 0 ? (
            <div className="gpu-detected-list">
              {service.hostHardware.gpus.map(function (gpu) {
                return (
                  <div className="gpu-device-item" key={gpu.id}>
                    <div>
                      <span className="gpu-kind-badge">{gpu.kindLabel}</span>{" "}
                      <strong>{gpu.name}</strong>
                    </div>
                    <div className="gpu-device-meta">
                      Fabricante: <code>{gpu.vendor}</code> · Driver:{" "}
                      <code>{gpu.driver || "-"}</code> · Slot: <code>{gpu.pciSlot}</code>
                      {gpu.devicePaths.length > 0 ? (
                        <span>
                          {" "}
                          · Dispositivos: <code>{gpu.devicePaths.join(", ")}</code>
                        </span>
                      ) : null}
                    </div>
                    {gpu.notes ? (
                      <div className="status-note">{gpu.notes}</div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="gpu-none-note">
              Nenhuma GPU física (iGPU ou dedicada) foi detectada neste host.
            </div>
          )}
        </div>

        <div className="ws-form-actions">
          <button
            type="button"
            className="btn btn-primary"
            disabled={saving}
            onClick={function () {
              saveConfig(false);
            }}
          >
            {saving ? "Salvando..." : "Salvar Configurações"}
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={saving}
            onClick={function () {
              saveConfig(true);
            }}
          >
            Salvar e Recriar Container
          </button>
        </div>
      </div>
    </div>
  );
}

export default (
  <Page
    url="/workspaces/:id/services/:serviceId/config"
    route={async (params) => {
      var loaded = await fetchServiceForModule(params.id, params.serviceId);
      var images: ManagedImageOption[] = [];
      try {
        var imgRes = await api.get<ApiEnvelope<ManagedImageOption[]>>("/images");
        if (imgRes && Array.isArray(imgRes.data)) images = imgRes.data;
      } catch {
        images = [];
      }

      return function ServiceConfigPage() {
        return (
          <ConfigModuleView
            workspaceId={params.id}
            serviceId={params.serviceId}
            initialService={loaded.service}
            initialImages={images}
            initialError={loaded.error}
          />
        );
      };
    }}
  />
);
