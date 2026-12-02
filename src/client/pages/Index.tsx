import React, { useEffect, useState } from "react";
import { api } from "../lib/api";
import { Page } from "../lib/page";

interface CpuStats {
  usagePercent: number;
  cores: number;
  model: string;
  loadAvg: [number, number, number];
}

interface RamStats {
  totalBytes: number;
  usedBytes: number;
  freeBytes: number;
  availableBytes: number;
  usagePercent: number;
}

interface GpuDeviceStats {
  name: string;
  vendor: string;
  usagePercent: number | null;
  memoryTotalBytes: number | null;
  memoryUsedBytes: number | null;
  memoryPercent: number | null;
  temperatureC: number | null;
  freqMhz: number | null;
  maxFreqMhz: number | null;
}

interface NetInterfaceStats {
  name: string;
  rxBytes: number;
  txBytes: number;
  rxBytesPerSec: number;
  txBytesPerSec: number;
}

interface NetStats {
  rxBytes: number;
  txBytes: number;
  rxBytesPerSec: number;
  txBytesPerSec: number;
  interfaces: NetInterfaceStats[];
}

interface SystemStats {
  timestamp: number;
  cpu: CpuStats;
  ram: RamStats;
  gpu: GpuDeviceStats[] | null;
  net: NetStats;
}

interface StatsApiResponse {
  ok?: boolean;
  data?: SystemStats;
}

interface ChartSeries {
  id: string;
  label: string;
  color: string;
  fillColor: string;
  values: number[];
  currentLabel: string;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 100) return 100;
  return value;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  var units = ["B", "KB", "MB", "GB", "TB"];
  var idx = 0;
  var val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val = val / 1024;
    idx++;
  }
  return val.toFixed(idx === 0 ? 0 : 1) + " " + units[idx];
}

function formatRate(bytesPerSec: number): string {
  return formatBytes(bytesPerSec) + "/s";
}

function formatTimeShort(timestamp: number): string {
  var d = new Date(timestamp);
  var hh = String(d.getHours());
  var mm = String(d.getMinutes());
  var ss = String(d.getSeconds());
  if (hh.length < 2) hh = "0" + hh;
  if (mm.length < 2) mm = "0" + mm;
  if (ss.length < 2) ss = "0" + ss;
  return hh + ":" + mm + ":" + ss;
}

function getPrimaryGpuPercent(gpuList: GpuDeviceStats[] | null): number | null {
  if (!gpuList || gpuList.length === 0) return null;
  var first = gpuList[0];
  if (first.usagePercent !== null && Number.isFinite(first.usagePercent)) {
    return clampPercent(first.usagePercent);
  }
  if (first.memoryPercent !== null && Number.isFinite(first.memoryPercent)) {
    return clampPercent(first.memoryPercent);
  }
  return null;
}

interface SvgHistoryChartProps {
  title: string;
  subtitle: string;
  series: ChartSeries[];
  timestamps: number[];
  maxValue: number;
  formatYAxis: (value: number) => string;
}

function SvgHistoryChart(props: SvgHistoryChartProps) {
  var width = 640;
  var height = 210;
  var padLeft = 58;
  var padRight = 16;
  var padTop = 14;
  var padBottom = 28;
  var plotW = width - padLeft - padRight;
  var plotH = height - padTop - padBottom;

  var safeMax = props.maxValue > 0 ? props.maxValue : 1;
  var gridSteps = [0, 0.25, 0.5, 0.75, 1];
  var pointCount = props.timestamps.length;

  function xForIndex(index: number): number {
    if (pointCount <= 1) return padLeft + plotW;
    return padLeft + (index / (pointCount - 1)) * plotW;
  }

  function yForValue(val: number): number {
    var clamped = val < 0 ? 0 : val > safeMax ? safeMax : val;
    var ratio = clamped / safeMax;
    return padTop + plotH - ratio * plotH;
  }

  var firstLabel = pointCount > 0 ? formatTimeShort(props.timestamps[0]) : "-";
  var midLabel =
    pointCount > 2
      ? formatTimeShort(props.timestamps[Math.floor((pointCount - 1) / 2)])
      : "";
  var lastLabel =
    pointCount > 0 ? formatTimeShort(props.timestamps[pointCount - 1]) : "-";

  return (
    <div className="panel-card chart-card">
      <div className="chart-header clearfix">
        <div className="chart-header-left">
          <h2 className="module-title">{props.title}</h2>
          <div className="chart-subtitle">{props.subtitle}</div>
        </div>

        <div className="chart-legend">
          {props.series.map(function (s) {
            return (
              <span className="chart-legend-item" key={s.id}>
                <span
                  className="chart-legend-dot"
                  style={{ backgroundColor: s.color }}
                />
                <span className="chart-legend-name">{s.label}:</span>{" "}
                <strong>{s.currentLabel}</strong>
              </span>
            );
          })}
        </div>
      </div>

      <div className="chart-svg-wrap">
        <svg
          className="chart-svg"
          viewBox={"0 0 " + width + " " + height}
          preserveAspectRatio="none"
          role="img"
          aria-label={props.title}
        >
          {gridSteps.map(function (step) {
            var val = safeMax * step;
            var y = padTop + plotH - step * plotH;
            return (
              <g key={String(step)}>
                <line
                  x1={padLeft}
                  y1={y}
                  x2={width - padRight}
                  y2={y}
                  stroke="#e2e8f0"
                  strokeWidth="1"
                  strokeDasharray={step === 0 ? undefined : "3 3"}
                />
                <text
                  x={padLeft - 8}
                  y={y + 4}
                  textAnchor="end"
                  fill="#64748b"
                  fontSize="10"
                >
                  {props.formatYAxis(val)}
                </text>
              </g>
            );
          })}

          {props.series.map(function (s) {
            if (s.values.length === 0) return null;

            var linePoints: string[] = [];
            for (var i = 0; i < s.values.length; i++) {
              linePoints.push(
                xForIndex(i).toFixed(1) + "," + yForValue(s.values[i]).toFixed(1)
              );
            }

            var polylineStr = linePoints.join(" ");
            var baselineY = (padTop + plotH).toFixed(1);
            var areaStr =
              s.values.length >= 2
                ? xForIndex(0).toFixed(1) +
                  "," +
                  baselineY +
                  " " +
                  polylineStr +
                  " " +
                  xForIndex(s.values.length - 1).toFixed(1) +
                  "," +
                  baselineY
                : "";

            var lastX = xForIndex(s.values.length - 1);
            var lastY = yForValue(s.values[s.values.length - 1]);

            return (
              <g key={s.id}>
                {areaStr ? (
                  <polygon points={areaStr} fill={s.fillColor} stroke="none" />
                ) : null}
                {s.values.length >= 2 ? (
                  <polyline
                    points={polylineStr}
                    fill="none"
                    stroke={s.color}
                    strokeWidth="2"
                    strokeLinejoin="round"
                    strokeLinecap="round"
                  />
                ) : null}
                <circle cx={lastX} cy={lastY} r="3.5" fill={s.color} />
              </g>
            );
          })}

          <text x={padLeft} y={height - 8} textAnchor="start" fill="#64748b" fontSize="10">
            {firstLabel}
          </text>
          {midLabel ? (
            <text
              x={padLeft + plotW / 2}
              y={height - 8}
              textAnchor="middle"
              fill="#64748b"
              fontSize="10"
            >
              {midLabel}
            </text>
          ) : null}
          <text
            x={width - padRight}
            y={height - 8}
            textAnchor="end"
            fill="#64748b"
            fontSize="10"
          >
            {lastLabel}
          </text>
        </svg>
      </div>
    </div>
  );
}

interface StatsDashboardProps {
  initialStats: SystemStats | null;
}

function StatsDashboard(props: StatsDashboardProps) {
  const [history, setHistory] = useState<SystemStats[]>(function () {
    return props.initialStats ? [props.initialStats] : [];
  });
  const [streamState, setStreamState] = useState<"conectando" | "online" | "reconectando">(
    "conectando"
  );

  useEffect(function () {
    var closed = false;
    var eventSource = new EventSource("/api/stats?history=1");

    eventSource.onopen = function () {
      if (!closed) {
        setStreamState("online");
      }
    };

    eventSource.addEventListener("stats", function (event: MessageEvent) {
      if (closed) return;
      try {
        var parsed = JSON.parse(event.data);
        if (Array.isArray(parsed) && parsed.length > 0) {
          setHistory(parsed as SystemStats[]);
          setStreamState("online");
        }
      } catch {
        // Ignora evento malformado
      }
    });

    eventSource.onerror = function () {
      if (!closed) {
        setStreamState("reconectando");
      }
    };

    return function () {
      closed = true;
      eventSource.close();
    };
  }, []);

  var current: SystemStats | null =
    history.length > 0 ? history[history.length - 1] : props.initialStats;

  if (!current) {
    return (
      <div className="panel-card">
        <p className="module-desc">
          Não foi possível carregar as estatísticas do servidor no momento.
        </p>
      </div>
    );
  }

  var hasGpu = Boolean(current.gpu && current.gpu.length > 0);
  var primaryGpu = hasGpu && current.gpu ? current.gpu[0] : null;
  var primaryGpuPercent = getPrimaryGpuPercent(current.gpu);

  var timestamps: number[] = [];
  var cpuValues: number[] = [];
  var ramValues: number[] = [];
  var gpuValues: number[] = [];
  var rxValues: number[] = [];
  var txValues: number[] = [];
  var maxNetRate = 1024;

  for (var i = 0; i < history.length; i++) {
    var item = history[i];
    timestamps.push(item.timestamp);
    cpuValues.push(clampPercent(item.cpu.usagePercent));
    ramValues.push(clampPercent(item.ram.usagePercent));

    if (hasGpu) {
      var gVal = getPrimaryGpuPercent(item.gpu);
      gpuValues.push(gVal !== null ? gVal : 0);
    }

    var rx = item.net.rxBytesPerSec > 0 ? item.net.rxBytesPerSec : 0;
    var tx = item.net.txBytesPerSec > 0 ? item.net.txBytesPerSec : 0;
    rxValues.push(rx);
    txValues.push(tx);
    if (rx > maxNetRate) maxNetRate = rx;
    if (tx > maxNetRate) maxNetRate = tx;
  }

  var usageSeries: ChartSeries[] = [
    {
      id: "cpu",
      label: "CPU",
      color: "#2563eb",
      fillColor: "rgba(37, 99, 235, 0.12)",
      values: cpuValues,
      currentLabel: current.cpu.usagePercent.toFixed(1) + "%",
    },
    {
      id: "ram",
      label: "RAM",
      color: "#10b981",
      fillColor: "rgba(16, 185, 129, 0.12)",
      values: ramValues,
      currentLabel: current.ram.usagePercent.toFixed(1) + "%",
    },
  ];

  if (hasGpu) {
    usageSeries.push({
      id: "gpu",
      label: "GPU",
      color: "#f59e0b",
      fillColor: "rgba(245, 158, 11, 0.12)",
      values: gpuValues,
      currentLabel:
        primaryGpuPercent !== null ? primaryGpuPercent.toFixed(1) + "%" : "N/A",
    });
  }

  var netSeries: ChartSeries[] = [
    {
      id: "rx",
      label: "Download",
      color: "#0284c7",
      fillColor: "rgba(2, 132, 199, 0.12)",
      values: rxValues,
      currentLabel: formatRate(current.net.rxBytesPerSec),
    },
    {
      id: "tx",
      label: "Upload",
      color: "#7c3aed",
      fillColor: "rgba(124, 58, 237, 0.10)",
      values: txValues,
      currentLabel: formatRate(current.net.txBytesPerSec),
    },
  ];

  var streamBadgeClass =
    streamState === "online"
      ? "live-badge live-badge-online"
      : "live-badge live-badge-warn";
  var streamLabel =
    streamState === "online"
      ? "Ao vivo (" + history.length + "s)"
      : streamState === "conectando"
        ? "Conectando..."
        : "Reconectando...";

  return (
    <div>
      <div className="section-header clearfix">
        <div className="section-header-left">
          <h1 className="section-title">Monitoramento de Recursos</h1>
          <p className="section-desc">
            {current.cpu.model} ({current.cpu.cores} núcleos) — atualização contínua via SSE
          </p>
        </div>
        <div className="section-header-right">
          <span className={streamBadgeClass}>{streamLabel}</span>
        </div>
      </div>

      <div className="row clearfix">
        <div className="col-4">
          <div className="panel-card">
            <span className="metric-label">CPU</span>
            <span className="metric-value">
              {current.cpu.usagePercent.toFixed(1)}%
            </span>
            <div className="progress-track">
              <div
                className="progress-fill progress-cpu"
                style={{ width: clampPercent(current.cpu.usagePercent) + "%" }}
              />
            </div>
            <span className="metric-sub">
              {current.cpu.cores} núcleos · Load {current.cpu.loadAvg[0].toFixed(2)}
            </span>
          </div>
        </div>

        <div className="col-4">
          <div className="panel-card">
            <span className="metric-label">Memória RAM</span>
            <span className="metric-value">
              {current.ram.usagePercent.toFixed(1)}%
            </span>
            <div className="progress-track">
              <div
                className="progress-fill progress-ram"
                style={{ width: clampPercent(current.ram.usagePercent) + "%" }}
              />
            </div>
            <span className="metric-sub">
              {formatBytes(current.ram.usedBytes)} / {formatBytes(current.ram.totalBytes)}
            </span>
          </div>
        </div>

        <div className="col-4">
          <div className="panel-card">
            <span className="metric-label">GPU</span>
            <span className="metric-value">
              {primaryGpu
                ? primaryGpuPercent !== null
                  ? primaryGpuPercent.toFixed(1) + "%"
                  : primaryGpu.freqMhz !== null
                    ? primaryGpu.freqMhz + " MHz"
                    : "Ativa"
                : "Não detectada"}
            </span>
            <div className="progress-track">
              <div
                className="progress-fill progress-gpu"
                style={{
                  width:
                    (primaryGpuPercent !== null ? primaryGpuPercent : 0) + "%",
                }}
              />
            </div>
            <span className="metric-sub">
              {primaryGpu
                ? primaryGpu.name +
                  (primaryGpu.memoryTotalBytes !== null && primaryGpu.memoryUsedBytes !== null
                    ? " · " +
                      formatBytes(primaryGpu.memoryUsedBytes) +
                      "/" +
                      formatBytes(primaryGpu.memoryTotalBytes)
                    : primaryGpu.maxFreqMhz !== null
                      ? " · máx " + primaryGpu.maxFreqMhz + " MHz"
                      : "")
                : "Sem dispositivo GPU disponível"}
            </span>
          </div>
        </div>

        <div className="col-4">
          <div className="panel-card">
            <span className="metric-label">Rede (Atual)</span>
            <span className="metric-value metric-value-net">
              ↓ {formatRate(current.net.rxBytesPerSec)}
            </span>
            <div className="metric-net-up">
              ↑ {formatRate(current.net.txBytesPerSec)}
            </div>
            <span className="metric-sub">
              Total: ↓ {formatBytes(current.net.rxBytes)} · ↑ {formatBytes(current.net.txBytes)}
            </span>
          </div>
        </div>
      </div>

      <div className="row clearfix">
        <div className="col-2">
          <SvgHistoryChart
            title="Histórico de Uso (%)"
            subtitle={
              hasGpu
                ? "CPU, RAM e GPU nos últimos segundos"
                : "CPU e RAM nos últimos segundos"
            }
            series={usageSeries}
            timestamps={timestamps}
            maxValue={100}
            formatYAxis={function (v) {
              return Math.round(v) + "%";
            }}
          />
        </div>

        <div className="col-2">
          <SvgHistoryChart
            title="Histórico de Rede"
            subtitle="Taxa de transferência em tempo real"
            series={netSeries}
            timestamps={timestamps}
            maxValue={maxNetRate * 1.15}
            formatYAxis={function (v) {
              return formatRate(v);
            }}
          />
        </div>
      </div>

      {current.net.interfaces.length > 0 ? (
        <div className="panel-card stats-table-card">
          <div className="module-header clearfix">
            <h2 className="module-title">Interfaces de Rede</h2>
            <span className="module-badge">
              {current.net.interfaces.length} ativa(s)
            </span>
          </div>

          <div className="table-scroll">
            <table className="stats-table">
              <thead>
                <tr>
                  <th>Interface</th>
                  <th>Download /s</th>
                  <th>Upload /s</th>
                  <th>Total Recebido</th>
                  <th>Total Enviado</th>
                </tr>
              </thead>
              <tbody>
                {current.net.interfaces.map(function (iface) {
                  return (
                    <tr key={iface.name}>
                      <td>
                        <strong>{iface.name}</strong>
                      </td>
                      <td>{formatRate(iface.rxBytesPerSec)}</td>
                      <td>{formatRate(iface.txBytesPerSec)}</td>
                      <td>{formatBytes(iface.rxBytes)}</td>
                      <td>{formatBytes(iface.txBytes)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export default (
  <Page
    url="/"
    route={async () => {
      var initialStats: SystemStats | null = null;
      try {
        var res = await api.get<StatsApiResponse>("/stats");
        if (res && res.data) {
          initialStats = res.data;
        }
      } catch {
        initialStats = null;
      }

      return function IndexView() {
        return <StatsDashboard initialStats={initialStats} />;
      };
    }}
  />
);
