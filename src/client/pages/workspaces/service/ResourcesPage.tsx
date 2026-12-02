import React, { useState } from "react";
import { api, isAbortError } from "../../../lib/api";
import { Page } from "../../../lib/page";
import type { ApiEnvelope } from "../types";
import {
  fetchServiceForModule,
  ServiceModuleHeader,
  type AppServiceDetails,
  type AppServiceResources,
} from "./types";

interface ResourcesModuleViewProps {
  workspaceId: string;
  serviceId: string;
  initialService: AppServiceDetails | null;
  initialError: string | null;
}

function toInputStr(val: number | null | undefined): string {
  return val !== null && val !== undefined ? String(val) : "";
}

function parseOptionalNumber(raw: string): number | null {
  var trimmed = raw.trim();
  if (!trimmed) return null;
  var n = Number(trimmed);
  return Number.isFinite(n) ? n : null;
}

function formatGb(mb: number): string {
  if (mb >= 1024) {
    return (mb / 1024).toFixed(1) + " GB (" + mb + " MB)";
  }
  return mb + " MB";
}

function ResourcesModuleView(props: ResourcesModuleViewProps) {
  const [service, setService] = useState<AppServiceDetails | null>(props.initialService);
  var initRes = props.initialService && props.initialService.resources
    ? props.initialService.resources
    : null;

  const [cpuLimit, setCpuLimit] = useState(toInputStr(initRes ? initRes.cpuLimit : null));
  const [cpuReservation, setCpuReservation] = useState(
    toInputStr(initRes ? initRes.cpuReservation : null)
  );
  const [memoryLimitMb, setMemoryLimitMb] = useState(
    toInputStr(initRes ? initRes.memoryLimitMb : null)
  );
  const [memoryReservationMb, setMemoryReservationMb] = useState(
    toInputStr(initRes ? initRes.memoryReservationMb : null)
  );
  const [memorySwapMb, setMemorySwapMb] = useState(
    toInputStr(initRes ? initRes.memorySwapMb : null)
  );
  const [shmSizeMb, setShmSizeMb] = useState(toInputStr(initRes ? initRes.shmSizeMb : null));
  const [pidsLimit, setPidsLimit] = useState(toInputStr(initRes ? initRes.pidsLimit : null));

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
  var hw = currentSvc.hostHardware;
  var apiBase =
    "/workspaces/" + props.workspaceId + "/services/" + props.serviceId;

  function syncInputsFromResources(res?: AppServiceResources) {
    setCpuLimit(toInputStr(res ? res.cpuLimit : null));
    setCpuReservation(toInputStr(res ? res.cpuReservation : null));
    setMemoryLimitMb(toInputStr(res ? res.memoryLimitMb : null));
    setMemoryReservationMb(toInputStr(res ? res.memoryReservationMb : null));
    setMemorySwapMb(toInputStr(res ? res.memorySwapMb : null));
    setShmSizeMb(toInputStr(res ? res.shmSizeMb : null));
    setPidsLimit(toInputStr(res ? res.pidsLimit : null));
  }

  function applyPreset(preset: {
    cpuLimit: string;
    cpuReservation: string;
    memoryLimitMb: string;
    memoryReservationMb: string;
    memorySwapMb: string;
    shmSizeMb: string;
    pidsLimit: string;
  }) {
    setCpuLimit(preset.cpuLimit);
    setCpuReservation(preset.cpuReservation);
    setMemoryLimitMb(preset.memoryLimitMb);
    setMemoryReservationMb(preset.memoryReservationMb);
    setMemorySwapMb(preset.memorySwapMb);
    setShmSizeMb(preset.shmSizeMb);
    setPidsLimit(preset.pidsLimit);
    setError(null);
    setInfoMsg(null);
  }

  function saveResources(recreateAfter: boolean) {
    setError(null);
    setInfoMsg(null);

    var cLim = parseOptionalNumber(cpuLimit);
    var cRes = parseOptionalNumber(cpuReservation);
    var mLim = parseOptionalNumber(memoryLimitMb);
    var mRes = parseOptionalNumber(memoryReservationMb);
    var mSwap = parseOptionalNumber(memorySwapMb);
    var shm = parseOptionalNumber(shmSizeMb);
    var pids = parseOptionalNumber(pidsLimit);

    if (cLim !== null && cRes !== null && cRes > cLim) {
      setError("A reserva de CPU não pode ser maior que o limite máximo de CPU.");
      return;
    }
    if (mLim !== null && mRes !== null && mRes > mLim) {
      setError("A memória reservada não pode ser maior que a memória máxima.");
      return;
    }

    setSaving(true);
    api
      .put<ApiEnvelope<AppServiceDetails>>(apiBase, {
        resources: {
          cpuLimit: cLim,
          cpuReservation: cRes,
          memoryLimitMb: mLim !== null ? Math.round(mLim) : null,
          memoryReservationMb: mRes !== null ? Math.round(mRes) : null,
          memorySwapMb: mSwap !== null ? Math.round(mSwap) : null,
          shmSizeMb: shm !== null ? Math.round(shm) : null,
          pidsLimit: pids !== null ? Math.round(pids) : null,
        },
      })
      .then(function (res) {
        if (res && res.data) {
          setService(res.data);
          syncInputsFromResources(res.data.resources);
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
                syncInputsFromResources(restarted.data.resources);
              }
              setInfoMsg("Recursos aplicados e container recriado com sucesso.");
            });
        }
        setInfoMsg(
          "Recursos salvos. Recrie o container para aplicar os novos limites no Docker."
        );
        return null;
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao salvar recursos.");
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
        moduleTitle="Recursos"
        moduleSubtitle="Defina limites e reservas de CPU, memória RAM, swap, /dev/shm e PIDs para o container."
        activeSlug="resources"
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
            Existem alterações salvas pendentes no container atual. Recrie o container para
            aplicar os limites de recursos.
          </span>
          <button
            type="button"
            className="btn btn-primary btn-sm alert-warn-btn"
            disabled={saving}
            onClick={function () {
              saveResources(true);
            }}
          >
            {saving ? "Aplicando..." : "Recriar Container Agora"}
          </button>
        </div>
      ) : null}

      {/* Capacidade do Host */}
      {hw ? (
        <div className="panel-card">
          <h2 className="net-card-title">Capacidade Disponível no Host</h2>
          <div className="net-info-bar">
            <span className="net-info-item">
              CPUs do Host: <code>{hw.cpuCores} núcleos</code>
            </span>
            <span className="net-info-item">
              RAM Total: <code>{formatGb(hw.totalMemoryMb)}</code>
            </span>
            <span className="net-info-item">
              RAM Livre: <code>{formatGb(hw.freeMemoryMb)}</code>
            </span>
            <span className="net-info-item">
              GPU:{" "}
              <code>
                {currentSvc.gpuAccess
                  ? "Ativa (" + hw.primaryGpuSummary + ")"
                  : "Desativada (configure em Configurações)"}
              </code>
            </span>
          </div>
        </div>
      ) : null}

      <div className="panel-card img-form-card">
        {/* Perfis rápidos */}
        <div className="res-presets">
          <span className="res-presets-label">Perfis rápidos:</span>
          <button
            type="button"
            className="btn btn-secondary btn-xs res-preset-btn"
            onClick={function () {
              applyPreset({
                cpuLimit: "0.5",
                cpuReservation: "0.25",
                memoryLimitMb: "256",
                memoryReservationMb: "128",
                memorySwapMb: "0",
                shmSizeMb: "",
                pidsLimit: "128",
              });
            }}
          >
            Micro (0.5 CPU · 256 MB)
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-xs res-preset-btn"
            onClick={function () {
              applyPreset({
                cpuLimit: "1",
                cpuReservation: "0.5",
                memoryLimitMb: "512",
                memoryReservationMb: "256",
                memorySwapMb: "256",
                shmSizeMb: "",
                pidsLimit: "256",
              });
            }}
          >
            Pequeno (1 CPU · 512 MB)
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-xs res-preset-btn"
            onClick={function () {
              applyPreset({
                cpuLimit: "2",
                cpuReservation: "1",
                memoryLimitMb: "2048",
                memoryReservationMb: "1024",
                memorySwapMb: "512",
                shmSizeMb: "256",
                pidsLimit: "512",
              });
            }}
          >
            Médio (2 CPU · 2 GB)
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-xs res-preset-btn"
            onClick={function () {
              applyPreset({
                cpuLimit: "4",
                cpuReservation: "2",
                memoryLimitMb: "4096",
                memoryReservationMb: "2048",
                memorySwapMb: "1024",
                shmSizeMb: "512",
                pidsLimit: "1024",
              });
            }}
          >
            Grande (4 CPU · 4 GB)
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-xs res-preset-btn"
            onClick={function () {
              applyPreset({
                cpuLimit: "",
                cpuReservation: "",
                memoryLimitMb: "",
                memoryReservationMb: "",
                memorySwapMb: "",
                shmSizeMb: "",
                pidsLimit: "",
              });
            }}
          >
            Sem Limites
          </button>
        </div>

        {/* CPU */}
        <h3 className="net-card-subtitle">CPU (Núcleos)</h3>
        <div className="row clearfix">
          <div className="col-2">
            <div className="form-group">
              <label className="form-label" htmlFor="res-cpu-limit">
                CPU Máxima (núcleos)
              </label>
              <input
                id="res-cpu-limit"
                type="number"
                step="0.25"
                min={0.05}
                max={hw ? hw.cpuCores : 256}
                className="form-input"
                placeholder={
                  hw
                    ? "Ilimitado (até " + hw.cpuCores + " núcleos, ex.: 1.5)"
                    : "Ilimitado (ex.: 1, 2)"
                }
                value={cpuLimit}
                onChange={function (e) {
                  setCpuLimit(e.target.value);
                }}
                disabled={saving}
              />
              <p className="status-note">
                Limite rígido de CPU (<code>NanoCpus</code>). Deixe vazio para ilimitado.
              </p>
            </div>
          </div>

          <div className="col-2">
            <div className="form-group">
              <label className="form-label" htmlFor="res-cpu-res">
                CPU Reservada (peso / núcleos)
              </label>
              <input
                id="res-cpu-res"
                type="number"
                step="0.25"
                min={0.05}
                max={hw ? hw.cpuCores : 256}
                className="form-input"
                placeholder="Opcional (ex.: 0.5, 1)"
                value={cpuReservation}
                onChange={function (e) {
                  setCpuReservation(e.target.value);
                }}
                disabled={saving}
              />
              <p className="status-note">
                Prioridade garantida sob contenção de CPU (<code>CpuShares</code> = núcleos ×
                1024).
              </p>
            </div>
          </div>
        </div>

        {/* Memória RAM */}
        <h3 className="net-card-subtitle">Memória RAM &amp; Swap</h3>
        <div className="row clearfix">
          <div className="col-3">
            <div className="form-group">
              <label className="form-label" htmlFor="res-mem-limit">
                Memória Máxima (MB)
              </label>
              <input
                id="res-mem-limit"
                type="number"
                step="64"
                min={16}
                className="form-input"
                placeholder="Ilimitado (ex.: 512, 2048)"
                value={memoryLimitMb}
                onChange={function (e) {
                  setMemoryLimitMb(e.target.value);
                }}
                disabled={saving}
              />
              <p className="status-note">
                Limite rígido de RAM (<code>Memory</code>). Mínimo 16 MB.
              </p>
            </div>
          </div>

          <div className="col-3">
            <div className="form-group">
              <label className="form-label" htmlFor="res-mem-res">
                Memória Reservada (MB)
              </label>
              <input
                id="res-mem-res"
                type="number"
                step="64"
                min={16}
                className="form-input"
                placeholder="Soft limit (ex.: 256, 1024)"
                value={memoryReservationMb}
                onChange={function (e) {
                  setMemoryReservationMb(e.target.value);
                }}
                disabled={saving}
              />
              <p className="status-note">
                Limite suave (<code>MemoryReservation</code>), deve ser ≤ Memória Máxima.
              </p>
            </div>
          </div>

          <div className="col-3">
            <div className="form-group">
              <label className="form-label" htmlFor="res-mem-swap">
                Swap Adicional (MB)
              </label>
              <input
                id="res-mem-swap"
                type="number"
                step="64"
                min={0}
                className="form-input"
                placeholder="Vazio = padrão · 0 = sem swap"
                value={memorySwapMb}
                onChange={function (e) {
                  setMemorySwapMb(e.target.value);
                }}
                disabled={saving}
              />
              <p className="status-note">
                Aplicado quando Memória Máxima está definida (<code>0</code> desativa swap).
              </p>
            </div>
          </div>
        </div>

        {/* Limites Avançados */}
        <h3 className="net-card-subtitle">Limites Adicionais do Container</h3>
        <div className="row clearfix">
          <div className="col-2">
            <div className="form-group">
              <label className="form-label" htmlFor="res-shm">
                Tamanho de /dev/shm (MB)
              </label>
              <input
                id="res-shm"
                type="number"
                step="64"
                min={16}
                max={65536}
                className="form-input"
                placeholder="Padrão Docker (64 MB)"
                value={shmSizeMb}
                onChange={function (e) {
                  setShmSizeMb(e.target.value);
                }}
                disabled={saving}
              />
              <p className="status-note">
                Memória compartilhada (<code>ShmSize</code>). Aumente para Chromium, Playwright ou
                PyTorch.
              </p>
            </div>
          </div>

          <div className="col-2">
            <div className="form-group">
              <label className="form-label" htmlFor="res-pids">
                Limite de Processos / Threads (PIDs)
              </label>
              <input
                id="res-pids"
                type="number"
                step="32"
                min={16}
                max={1000000}
                className="form-input"
                placeholder="Ilimitado (ex.: 256, 512)"
                value={pidsLimit}
                onChange={function (e) {
                  setPidsLimit(e.target.value);
                }}
                disabled={saving}
              />
              <p className="status-note">
                Protege o host contra fork bombs (<code>PidsLimit</code>).
              </p>
            </div>
          </div>
        </div>

        <div className="ws-form-actions">
          <button
            type="button"
            className="btn btn-primary"
            disabled={saving}
            onClick={function () {
              saveResources(false);
            }}
          >
            {saving ? "Salvando..." : "Salvar Recursos"}
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={saving}
            onClick={function () {
              saveResources(true);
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
    url="/workspaces/:id/services/:serviceId/resources"
    route={async (params) => {
      var loaded = await fetchServiceForModule(params.id, params.serviceId);
      return function ServiceResourcesPage() {
        return (
          <ResourcesModuleView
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
