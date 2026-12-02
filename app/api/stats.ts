import { route, z } from "@app/router";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { getShutdownAbortSignal, registerShutdownHook } from "../../src/sys/processManager";

const execFileAsync = promisify(execFile);

export interface CpuStats {
  usagePercent: number;
  cores: number;
  model: string;
  loadAvg: [number, number, number];
}

export interface RamStats {
  totalBytes: number;
  usedBytes: number;
  freeBytes: number;
  availableBytes: number;
  usagePercent: number;
}

export interface GpuDeviceStats {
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

export interface NetInterfaceStats {
  name: string;
  rxBytes: number;
  txBytes: number;
  rxBytesPerSec: number;
  txBytesPerSec: number;
}

export interface NetStats {
  rxBytes: number;
  txBytes: number;
  rxBytesPerSec: number;
  txBytesPerSec: number;
  interfaces: NetInterfaceStats[];
}

export interface SystemStats {
  timestamp: number;
  cpu: CpuStats;
  ram: RamStats;
  gpu: GpuDeviceStats[] | null;
  net: NetStats;
}

interface CpuSample {
  idle: number;
  total: number;
}

interface NetSample {
  timestamp: number;
  interfaces: Map<string, { rxBytes: number; txBytes: number }>;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function readCpuSampleSync(): CpuSample {
  try {
    const content = fs.readFileSync("/proc/stat", "utf8");
    const firstLine = content.split("\n")[0] || "";
    const parts = firstLine.trim().split(/\s+/).slice(1).map(Number);
    if (parts.length >= 4 && parts.every((n) => Number.isFinite(n))) {
      const idle = parts[3] + (parts[4] || 0);
      const total = parts.reduce((acc, n) => acc + n, 0);
      return { idle, total };
    }
  } catch {
    // Fallback para os.cpus()
  }

  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    const t = cpu.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}

function readRamStatsSync(): RamStats {
  try {
    const content = fs.readFileSync("/proc/meminfo", "utf8");
    const values: Record<string, number> = {};
    for (const line of content.split("\n")) {
      const match = /^([A-Za-z0-9_()]+):\s+(\d+)\s+kB/.exec(line);
      if (match) {
        values[match[1]] = Number(match[2]) * 1024;
      }
    }

    const totalBytes = values.MemTotal || os.totalmem();
    const freeBytes = values.MemFree ?? os.freemem();
    const availableBytes = values.MemAvailable ?? freeBytes;
    const usedBytes = Math.max(0, totalBytes - availableBytes);
    const usagePercent = totalBytes > 0 ? round2((usedBytes / totalBytes) * 100) : 0;

    return {
      totalBytes,
      usedBytes,
      freeBytes,
      availableBytes,
      usagePercent,
    };
  } catch {
    const totalBytes = os.totalmem();
    const freeBytes = os.freemem();
    const usedBytes = Math.max(0, totalBytes - freeBytes);
    return {
      totalBytes,
      usedBytes,
      freeBytes,
      availableBytes: freeBytes,
      usagePercent: totalBytes > 0 ? round2((usedBytes / totalBytes) * 100) : 0,
    };
  }
}

function readNetCountersSync(): Map<string, { rxBytes: number; txBytes: number }> {
  const result = new Map<string, { rxBytes: number; txBytes: number }>();
  try {
    const content = fs.readFileSync("/proc/net/dev", "utf8");
    const lines = content.split("\n").slice(2);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const colonIndex = trimmed.indexOf(":");
      if (colonIndex === -1) continue;

      const name = trimmed.slice(0, colonIndex).trim();
      if (!name || name === "lo" || name.startsWith("veth")) continue;

      const fields = trimmed
        .slice(colonIndex + 1)
        .trim()
        .split(/\s+/)
        .map(Number);

      if (fields.length >= 9 && Number.isFinite(fields[0]) && Number.isFinite(fields[8])) {
        result.set(name, {
          rxBytes: fields[0],
          txBytes: fields[8],
        });
      }
    }
  } catch {
    // Sem /proc/net/dev
  }
  return result;
}

const PCI_VENDORS: Record<string, string> = {
  "0x10de": "NVIDIA",
  "0x1002": "AMD",
  "0x8086": "Intel",
  "0x1af4": "VirtIO",
  "0x15ad": "VMware",
};

async function readTextOptional(filePath: string): Promise<string | null> {
  try {
    return (await fsp.readFile(filePath, "utf8")).trim();
  } catch {
    return null;
  }
}

async function readNumberOptional(filePath: string): Promise<number | null> {
  const raw = await readTextOptional(filePath);
  if (raw === null) return null;
  const num = Number(raw);
  return Number.isFinite(num) ? num : null;
}

async function readHwmonTempC(devicePath: string): Promise<number | null> {
  try {
    const hwmonRoot = path.join(devicePath, "hwmon");
    const entries = await fsp.readdir(hwmonRoot);
    for (const entry of entries) {
      const rawTemp = await readNumberOptional(path.join(hwmonRoot, entry, "temp1_input"));
      if (rawTemp !== null) {
        return round2(rawTemp > 1000 ? rawTemp / 1000 : rawTemp);
      }
    }
  } catch {
    // Sem sensor hwmon
  }
  return null;
}

async function readDrmGpus(): Promise<GpuDeviceStats[]> {
  const drmRoot = "/sys/class/drm";
  const gpus: GpuDeviceStats[] = [];

  let entries: string[];
  try {
    entries = await fsp.readdir(drmRoot);
  } catch {
    return gpus;
  }

  const cards = entries.filter((name) => /^card\d+$/.test(name)).sort();
  for (const card of cards) {
    const cardPath = path.join(drmRoot, card);
    const devicePath = path.join(cardPath, "device");

    const vendorHex = (await readTextOptional(path.join(devicePath, "vendor")))?.toLowerCase() || "";
    let driverName = "";
    try {
      const driverLink = await fsp.readlink(path.join(devicePath, "driver"));
      driverName = path.basename(driverLink);
    } catch {
      // Sem link de driver
    }

    if (!vendorHex && !driverName) continue;

    const vendor = PCI_VENDORS[vendorHex] || vendorHex || "Unknown";
    const deviceId = (await readTextOptional(path.join(devicePath, "device"))) || "";
    const name = driverName
      ? `${vendor} (${driverName}${deviceId ? ` ${deviceId}` : ""})`
      : `${vendor}${deviceId ? ` ${deviceId}` : ""}`;

    // AMD / DRM genérico
    let usagePercent = await readNumberOptional(path.join(devicePath, "gpu_busy_percent"));
    const memoryTotalBytes = await readNumberOptional(path.join(devicePath, "mem_info_vram_total"));
    const memoryUsedBytes = await readNumberOptional(path.join(devicePath, "mem_info_vram_used"));
    const memoryPercent =
      memoryTotalBytes !== null && memoryUsedBytes !== null && memoryTotalBytes > 0
        ? round2((memoryUsedBytes / memoryTotalBytes) * 100)
        : null;

    // Intel i915 / xe frequências
    const actFreq =
      (await readNumberOptional(path.join(cardPath, "gt_act_freq_mhz"))) ??
      (await readNumberOptional(path.join(cardPath, "gt_cur_freq_mhz")));
    const maxFreq =
      (await readNumberOptional(path.join(cardPath, "gt_max_freq_mhz"))) ??
      (await readNumberOptional(path.join(cardPath, "gt_RP0_freq_mhz")));

    if (usagePercent === null && actFreq !== null && maxFreq !== null && maxFreq > 0) {
      usagePercent = round2(Math.min(100, Math.max(0, (actFreq / maxFreq) * 100)));
    }

    const temperatureC = await readHwmonTempC(devicePath);

    gpus.push({
      name,
      vendor,
      usagePercent,
      memoryTotalBytes,
      memoryUsedBytes,
      memoryPercent,
      temperatureC,
      freqMhz: actFreq,
      maxFreqMhz: maxFreq,
    });
  }

  return gpus;
}

class Notifier<T = any> {
  private registred = new Map<string, (args: T) => void>();

  register(id: string, callback: (args: T) => void) {
    this.registred.set(id, callback);
    return this;
  }

  protected emit(args: T) {
    for (const [id, callback] of this.registred.entries()) {
      try {
        callback(args);
      } catch {
        this.registred.delete(id);
      }
    }
  }

  disconnect(id: string) {
    this.registred.delete(id);
    return this;
  }

  get size() {
    return this.registred.size;
  }
}

class Monitor extends Notifier<SystemStats[]> {
  private readonly intervalMs: number;
  private readonly maxHistory: number;
  private history: SystemStats[] = [];
  private current: SystemStats;
  private prevCpu: CpuSample;
  private prevNet: NetSample;
  private nvidiaSmiAvailable: boolean | null = null;
  private isCollecting = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(intervalMs: number = 1000, maxHistory: number = 60) {
    super();
    this.intervalMs = intervalMs;
    this.maxHistory = maxHistory;

    const now = Date.now();
    this.prevCpu = readCpuSampleSync();
    const initialNet = readNetCountersSync();
    this.prevNet = { timestamp: now, interfaces: initialNet };

    this.current = this.buildInitialSnapshot(now, initialNet);
    this.pushHistory(this.current);

    void this.collect();
    this.timer = setInterval(() => {
      void this.collect();
    }, this.intervalMs);
    this.timer.unref();
    registerShutdownHook(() => {
      if (this.timer) {
        clearInterval(this.timer);
        this.timer = null;
      }
    });
  }

  private buildInitialSnapshot(
    timestamp: number,
    netMap: Map<string, { rxBytes: number; txBytes: number }>
  ): SystemStats {
    const cpus = os.cpus();
    const interfaces: NetInterfaceStats[] = [];
    let totalRx = 0;
    let totalTx = 0;

    for (const [name, counters] of netMap.entries()) {
      totalRx += counters.rxBytes;
      totalTx += counters.txBytes;
      interfaces.push({
        name,
        rxBytes: counters.rxBytes,
        txBytes: counters.txBytes,
        rxBytesPerSec: 0,
        txBytesPerSec: 0,
      });
    }

    return {
      timestamp,
      cpu: {
        usagePercent: 0,
        cores: cpus.length,
        model: cpus[0]?.model || "Unknown",
        loadAvg: os.loadavg() as [number, number, number],
      },
      ram: readRamStatsSync(),
      gpu: null,
      net: {
        rxBytes: totalRx,
        txBytes: totalTx,
        rxBytesPerSec: 0,
        txBytesPerSec: 0,
        interfaces,
      },
    };
  }

  private async readGpuStats(): Promise<GpuDeviceStats[] | null> {
    if (this.nvidiaSmiAvailable !== false) {
      try {
        const { stdout } = await execFileAsync(
          "nvidia-smi",
          [
            "--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu,clocks.current.graphics,clocks.max.graphics",
            "--format=csv,noheader,nounits",
          ],
          { timeout: 1500, signal: getShutdownAbortSignal() }
        );

        this.nvidiaSmiAvailable = true;
        const gpus: GpuDeviceStats[] = [];
        for (const line of stdout.trim().split("\n")) {
          if (!line.trim()) continue;
          const cols = line.split(",").map((c) => c.trim());
          const name = cols[0] || "NVIDIA GPU";
          const usage = Number(cols[1]);
          const memUsedMiB = Number(cols[2]);
          const memTotalMiB = Number(cols[3]);
          const temp = Number(cols[4]);
          const freq = Number(cols[5]);
          const maxFreq = Number(cols[6]);

          const memoryUsedBytes = Number.isFinite(memUsedMiB) ? memUsedMiB * 1024 * 1024 : null;
          const memoryTotalBytes = Number.isFinite(memTotalMiB) ? memTotalMiB * 1024 * 1024 : null;
          const memoryPercent =
            memoryUsedBytes !== null && memoryTotalBytes !== null && memoryTotalBytes > 0
              ? round2((memoryUsedBytes / memoryTotalBytes) * 100)
              : null;

          gpus.push({
            name,
            vendor: "NVIDIA",
            usagePercent: Number.isFinite(usage) ? round2(usage) : null,
            memoryTotalBytes,
            memoryUsedBytes,
            memoryPercent,
            temperatureC: Number.isFinite(temp) ? round2(temp) : null,
            freqMhz: Number.isFinite(freq) ? freq : null,
            maxFreqMhz: Number.isFinite(maxFreq) ? maxFreq : null,
          });
        }
        if (gpus.length > 0) return gpus;
      } catch {
        this.nvidiaSmiAvailable = false;
      }
    }

    const drmGpus = await readDrmGpus();
    return drmGpus.length > 0 ? drmGpus : null;
  }

  private pushHistory(snapshot: SystemStats): void {
    this.history.push(snapshot);
    if (this.history.length > this.maxHistory) {
      this.history.splice(0, this.history.length - this.maxHistory);
    }
  }

  private async collect(): Promise<void> {
    if (this.isCollecting) return;
    this.isCollecting = true;

    try {
      const now = Date.now();

      // CPU delta
      const currCpu = readCpuSampleSync();
      const totalDelta = currCpu.total - this.prevCpu.total;
      const idleDelta = currCpu.idle - this.prevCpu.idle;
      const cpuUsage =
        totalDelta > 0
          ? round2(Math.min(100, Math.max(0, ((totalDelta - idleDelta) / totalDelta) * 100)))
          : this.current.cpu.usagePercent;
      this.prevCpu = currCpu;

      const cpus = os.cpus();

      // RAM
      const ram = readRamStatsSync();

      // NET delta
      const currNetMap = readNetCountersSync();
      const dtSeconds = Math.max(0.001, (now - this.prevNet.timestamp) / 1000);
      const interfaces: NetInterfaceStats[] = [];
      let totalRx = 0;
      let totalTx = 0;
      let totalRxRate = 0;
      let totalTxRate = 0;

      for (const [name, counters] of currNetMap.entries()) {
        const prev = this.prevNet.interfaces.get(name);
        const rxRate = prev ? Math.max(0, (counters.rxBytes - prev.rxBytes) / dtSeconds) : 0;
        const txRate = prev ? Math.max(0, (counters.txBytes - prev.txBytes) / dtSeconds) : 0;

        totalRx += counters.rxBytes;
        totalTx += counters.txBytes;
        totalRxRate += rxRate;
        totalTxRate += txRate;

        interfaces.push({
          name,
          rxBytes: counters.rxBytes,
          txBytes: counters.txBytes,
          rxBytesPerSec: round2(rxRate),
          txBytesPerSec: round2(txRate),
        });
      }

      this.prevNet = { timestamp: now, interfaces: currNetMap };

      // GPU (se existir)
      const gpu = await this.readGpuStats();

      const snapshot: SystemStats = {
        timestamp: now,
        cpu: {
          usagePercent: cpuUsage,
          cores: cpus.length,
          model: cpus[0]?.model || "Unknown",
          loadAvg: os.loadavg() as [number, number, number],
        },
        ram,
        gpu,
        net: {
          rxBytes: totalRx,
          txBytes: totalTx,
          rxBytesPerSec: round2(totalRxRate),
          txBytesPerSec: round2(totalTxRate),
          interfaces,
        },
      };

      this.current = snapshot;
      this.pushHistory(snapshot);
      this.emit(this.getHistory());
    } finally {
      this.isCollecting = false;
    }
  }

  get(): SystemStats {
    return this.current;
  }

  getHistory(): SystemStats[] {
    return this.history.slice();
  }
}

const monitor = new Monitor();

export const get = route(
  { body: { history: z.enum(["1", "0"]).default("0") } },
  ({ body, sse }) => {
    if (body.history === "1") {
      const service = sse();
      const id = randomUUID();

      service.onClose(() => {
        monitor.disconnect(id);
      });

      const sendHistory = (history: SystemStats[]) => {
        try {
          service.emit("stats", JSON.stringify(history));
        } catch {
          monitor.disconnect(id);
        }
      };

      sendHistory(monitor.getHistory());
      monitor.register(id, sendHistory);
      return;
    }

    return monitor.get();
  }
);
