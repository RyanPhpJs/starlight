import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { docker } from "./workspaces";

const execFileAsync = promisify(execFile);

export type DetectedGpuKind =
  | "nvidia"
  | "amd-dgpu"
  | "amd-igpu"
  | "intel-igpu"
  | "intel-dgpu"
  | "generic-drm";

export interface DetectedGpuDevice {
  id: string;
  kind: DetectedGpuKind;
  kindLabel: string;
  vendor: string;
  name: string;
  driver: string;
  pciSlot: string;
  devicePaths: string[];
  dockerMethod: "nvidia-runtime" | "dri-devices" | "rocm-devices";
  supported: boolean;
  notes?: string;
}

export interface HostHardwareInfo {
  cpuCores: number;
  totalMemoryMb: number;
  freeMemoryMb: number;
  gpus: DetectedGpuDevice[];
  hasGpu: boolean;
  nvidiaContainerToolkit: boolean;
  primaryGpuSummary: string;
}

const PCI_VENDORS: Record<string, string> = {
  "0x8086": "Intel",
  "0x10de": "NVIDIA",
  "0x1002": "AMD",
  "0x1a03": "ASPEED",
  "0x15ad": "VMware",
  "0x1af4": "VirtIO",
  "0x1234": "QEMU",
};

const INTEL_DGPU_REGEX = /\b(arc|dg1|dg2|alchemist|battlemage|flex|data center gpu|ponte vecchio)\b/i;
const AMD_IGPU_REGEX =
  /\b(apu|cezanne|renoir|picasso|raven|rembrandt|phoenix|hawk point|barcelo|lucienne|raphael|mendocino|strix|granite ridge|vangogh|yellow carp|green sardine|cyan skillfish)\b/i;
const AMD_DGPU_REGEX = /\b(rx\s?\d{3,4}|radeon pro|instinct|firepro|navi\s?\d+|vega\s?(56|64|vii)|polaris)\b/i;

let cachedStaticGpuInfo: {
  ts: number;
  gpus: DetectedGpuDevice[];
  nvidiaContainerToolkit: boolean;
} | null = null;

const GPU_CACHE_TTL_MS = 60_000;

async function runQuiet(cmd: string, args: string[], timeoutMs: number = 3000): Promise<string> {
  try {
    const res = await execFileAsync(cmd, args, { timeout: timeoutMs });
    return (res.stdout || "").trim();
  } catch {
    return "";
  }
}

function readSysFile(filePath: string): string {
  try {
    return fs.readFileSync(filePath, "utf8").trim();
  } catch {
    return "";
  }
}

function readDriverName(deviceDir: string): string {
  try {
    const target = fs.realpathSync(path.join(deviceDir, "driver"));
    return path.basename(target);
  } catch {
    return "";
  }
}

function parsePciSlotFromUevent(ueventText: string): string {
  for (const line of ueventText.split("\n")) {
    if (line.startsWith("PCI_SLOT_NAME=")) {
      return line.slice("PCI_SLOT_NAME=".length).trim();
    }
  }
  return "";
}

async function loadLspciMap(): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const out = await runQuiet("lspci", ["-Dn"]);
  if (!out) return map;

  const fullOut = await runQuiet("lspci", ["-D"]);
  const source = fullOut || out;

  for (const line of source.split("\n")) {
    // Formato: 0000:00:02.0 VGA compatible controller: Intel Corporation ...
    const m = /^([0-9a-fA-F:.]+)\s+[^:]+:\s*(.+)$/.exec(line.trim());
    if (m) {
      const slot = m[1].toLowerCase();
      const desc = m[2].trim();
      map.set(slot, desc);
      const shortSlot = slot.replace(/^0000:/, "");
      map.set(shortSlot, desc);
    }
  }
  return map;
}

function classifyIntelGpu(pciSlot: string, name: string): { kind: DetectedGpuKind; label: string } {
  if (INTEL_DGPU_REGEX.test(name)) {
    return { kind: "intel-dgpu", label: "Intel GPU (Dedicada / Arc)" };
  }
  const shortSlot = pciSlot.toLowerCase().replace(/^0000:/, "");
  if (
    shortSlot === "00:02.0" ||
    /\b(hd graphics|uhd graphics|iris|integrated|skylake|kaby|coffee|comet|ice|tiger|alder|raptor|meteor|arrow|lunar|broadwell|haswell)\b/i.test(
      name
    )
  ) {
    return { kind: "intel-igpu", label: "Intel iGPU (Integrada)" };
  }
  return { kind: "intel-igpu", label: "Intel iGPU (Integrada)" };
}

function classifyAmdGpu(pciSlot: string, name: string): { kind: DetectedGpuKind; label: string } {
  if (AMD_DGPU_REGEX.test(name)) {
    return { kind: "amd-dgpu", label: "AMD GPU (Dedicada)" };
  }
  const shortSlot = pciSlot.toLowerCase().replace(/^0000:/, "");
  if (AMD_IGPU_REGEX.test(name) || shortSlot.startsWith("00:")) {
    return { kind: "amd-igpu", label: "AMD iGPU (Integrada)" };
  }
  return { kind: "amd-dgpu", label: "AMD GPU (Dedicada)" };
}

async function detectNvidiaToolkit(): Promise<boolean> {
  try {
    const info = await docker.info();
    const runtimes = Object.keys(info?.Runtimes || {});
    if (runtimes.some((r) => r.toLowerCase().includes("nvidia"))) {
      return true;
    }
  } catch {
    // ignore
  }
  const ctk = await runQuiet("which", ["nvidia-container-runtime"]);
  if (ctk) return true;
  const ctk2 = await runQuiet("which", ["nvidia-ctk"]);
  return Boolean(ctk2);
}

async function detectGpusUncached(): Promise<{
  gpus: DetectedGpuDevice[];
  nvidiaContainerToolkit: boolean;
}> {
  const gpus: DetectedGpuDevice[] = [];
  const seenSlots = new Set<string>();
  const hasDri = fs.existsSync("/dev/dri");
  const hasKfd = fs.existsSync("/dev/kfd");
  const [lspciMap, nvidiaToolkit] = await Promise.all([
    loadLspciMap(),
    detectNvidiaToolkit(),
  ]);

  // 1. NVIDIA via nvidia-smi (mais preciso para GPUs CUDA)
  const nvidiaSmi = await runQuiet("nvidia-smi", [
    "--query-gpu=index,name,pci.bus_id",
    "--format=csv,noheader",
  ]);
  if (nvidiaSmi) {
    for (const line of nvidiaSmi.split("\n")) {
      const parts = line.split(",").map((s) => s.trim());
      if (parts.length >= 2 && parts[1]) {
        const idx = parts[0] || String(gpus.length);
        const name = parts[1];
        const rawSlot = (parts[2] || "").replace(/^00000000:/i, "0000:").toLowerCase();
        if (rawSlot) seenSlots.add(rawSlot);
        gpus.push({
          id: `nvidia-${idx}`,
          kind: "nvidia",
          kindLabel: "NVIDIA GPU (Dedicada / CUDA)",
          vendor: "NVIDIA",
          name,
          driver: "nvidia",
          pciSlot: rawSlot || `gpu:${idx}`,
          devicePaths: hasDri ? ["/dev/dri"] : [],
          dockerMethod: "nvidia-runtime",
          supported: nvidiaToolkit,
          notes: nvidiaToolkit
            ? "NVIDIA Container Toolkit detectado (acesso via DeviceRequests)."
            : "GPU NVIDIA detectada, mas o NVIDIA Container Toolkit não foi encontrado no Docker.",
        });
      }
    }
  }

  // 2. DRM sysfs (/sys/class/drm/card*) — cobre Intel iGPU/Arc, AMD iGPU/dGPU, ARM/VirtIO/etc.
  if (fs.existsSync("/sys/class/drm")) {
    let entries: string[] = [];
    try {
      entries = fs
        .readdirSync("/sys/class/drm")
        .filter((f) => /^card\d+$/.test(f))
        .sort();
    } catch {
      entries = [];
    }

    for (const card of entries) {
      const devDir = path.join("/sys/class/drm", card, "device");
      const vendorHex = readSysFile(path.join(devDir, "vendor")).toLowerCase();
      const deviceHex = readSysFile(path.join(devDir, "device")).toLowerCase();
      const driver = readDriverName(devDir);
      const uevent = readSysFile(path.join(devDir, "uevent"));
      const pciSlot = parsePciSlotFromUevent(uevent).toLowerCase();

      if (pciSlot && seenSlots.has(pciSlot)) continue;
      if (pciSlot) seenSlots.add(pciSlot);

      const vendor = PCI_VENDORS[vendorHex] || (driver === "nvidia" ? "NVIDIA" : "Desconhecido");
      const lspciName =
        (pciSlot && (lspciMap.get(pciSlot) || lspciMap.get(pciSlot.replace(/^0000:/, "")))) ||
        "";
      const displayName =
        lspciName || `${vendor} Graphics (${deviceHex || driver || card})`;

      if (vendorHex === "0x10de" || driver === "nvidia") {
        gpus.push({
          id: `drm-${card}`,
          kind: "nvidia",
          kindLabel: "NVIDIA GPU (Dedicada / CUDA)",
          vendor: "NVIDIA",
          name: displayName,
          driver: driver || "nvidia",
          pciSlot: pciSlot || card,
          devicePaths: hasDri ? ["/dev/dri"] : [],
          dockerMethod: "nvidia-runtime",
          supported: nvidiaToolkit,
          notes: nvidiaToolkit
            ? "NVIDIA Container Toolkit detectado."
            : "Instale o NVIDIA Container Toolkit no host para expor CUDA aos containers.",
        });
        continue;
      }

      if (vendorHex === "0x8086" || driver === "i915" || driver === "xe") {
        const cls = classifyIntelGpu(pciSlot, displayName);
        gpus.push({
          id: `drm-${card}`,
          kind: cls.kind,
          kindLabel: cls.label,
          vendor: "Intel",
          name: displayName,
          driver: driver || "i915",
          pciSlot: pciSlot || card,
          devicePaths: hasDri ? ["/dev/dri"] : [],
          dockerMethod: "dri-devices",
          supported: hasDri,
          notes: hasDri
            ? "Acesso via /dev/dri (VA-API, QuickSync, Vulkan, OpenCL)."
            : "/dev/dri não encontrado no host.",
        });
        continue;
      }

      if (vendorHex === "0x1002" || driver === "amdgpu" || driver === "radeon") {
        const cls = classifyAmdGpu(pciSlot, displayName);
        const devPaths: string[] = [];
        if (hasDri) devPaths.push("/dev/dri");
        if (hasKfd) devPaths.push("/dev/kfd");
        gpus.push({
          id: `drm-${card}`,
          kind: cls.kind,
          kindLabel: cls.label,
          vendor: "AMD",
          name: displayName,
          driver: driver || "amdgpu",
          pciSlot: pciSlot || card,
          devicePaths: devPaths,
          dockerMethod: hasKfd ? "rocm-devices" : "dri-devices",
          supported: devPaths.length > 0,
          notes: hasKfd
            ? "Acesso via /dev/dri e /dev/kfd (ROCm, VA-API, Vulkan)."
            : "Acesso via /dev/dri (VA-API, Vulkan).",
        });
        continue;
      }

      // GPU DRM genérica (ARM Mali/Adreno, Raspberry Pi vc4/v3d, VirtIO GPU, etc.)
      if (hasDri && driver && driver !== "simpledrm" && driver !== "efifb") {
        gpus.push({
          id: `drm-${card}`,
          kind: "generic-drm",
          kindLabel: "GPU DRM / Aceleração Gráfica",
          vendor,
          name: displayName,
          driver,
          pciSlot: pciSlot || card,
          devicePaths: ["/dev/dri"],
          dockerMethod: "dri-devices",
          supported: true,
          notes: "Acesso via /dev/dri.",
        });
      }
    }
  }

  return { gpus, nvidiaContainerToolkit: nvidiaToolkit };
}

export async function detectHostHardware(forceRefresh: boolean = false): Promise<HostHardwareInfo> {
  const now = Date.now();
  if (!cachedStaticGpuInfo || forceRefresh || now - cachedStaticGpuInfo.ts > GPU_CACHE_TTL_MS) {
    const detected = await detectGpusUncached();
    cachedStaticGpuInfo = {
      ts: now,
      gpus: detected.gpus,
      nvidiaContainerToolkit: detected.nvidiaContainerToolkit,
    };
  }

  const cpuCores = Math.max(1, os.cpus().length);
  const totalMemoryMb = Math.max(128, Math.round(os.totalmem() / (1024 * 1024)));
  const freeMemoryMb = Math.max(0, Math.round(os.freemem() / (1024 * 1024)));
  const gpus = cachedStaticGpuInfo.gpus;

  let primaryGpuSummary = "Nenhuma GPU detectada neste host";
  if (gpus.length > 0) {
    const first = gpus[0];
    primaryGpuSummary =
      gpus.length === 1
        ? `${first.kindLabel} — ${first.name}`
        : `${gpus.length} GPUs detectadas (principal: ${first.kindLabel} — ${first.name})`;
  }

  return {
    cpuCores,
    totalMemoryMb,
    freeMemoryMb,
    gpus,
    hasGpu: gpus.length > 0,
    nvidiaContainerToolkit: cachedStaticGpuInfo.nvidiaContainerToolkit,
    primaryGpuSummary,
  };
}

function collectDriGroupIds(): string[] {
  const gids = new Set<string>();
  const candidates = ["/dev/dri", "/dev/kfd"];
  if (fs.existsSync("/dev/dri")) {
    try {
      for (const entry of fs.readdirSync("/dev/dri")) {
        if (/^(renderD\d+|card\d+)$/.test(entry)) {
          candidates.push(path.join("/dev/dri", entry));
        }
      }
    } catch {
      // ignore
    }
  }
  for (const p of candidates) {
    try {
      const st = fs.statSync(p);
      if (typeof st.gid === "number" && st.gid > 0) {
        gids.add(String(st.gid));
      }
    } catch {
      // ignore
    }
  }
  return Array.from(gids);
}

export async function buildDockerGpuHostConfig(gpuEnabled: boolean): Promise<{
  Devices?: Array<{ PathOnHost: string; PathInContainer: string; CgroupPermissions: string }>;
  GroupAdd?: string[];
  DeviceRequests?: Array<{
    Driver?: string;
    Count?: number;
    Capabilities: string[][];
  }>;
}> {
  if (!gpuEnabled) return {};

  const hw = await detectHostHardware(false);
  const devices: Array<{ PathOnHost: string; PathInContainer: string; CgroupPermissions: string }> =
    [];
  const addedDevicePaths = new Set<string>();
  let useNvidiaRuntime = false;

  const addDevice = (devPath: string) => {
    if (!addedDevicePaths.has(devPath) && fs.existsSync(devPath)) {
      addedDevicePaths.add(devPath);
      devices.push({
        PathOnHost: devPath,
        PathInContainer: devPath,
        CgroupPermissions: "rwm",
      });
    }
  };

  for (const gpu of hw.gpus) {
    if (gpu.dockerMethod === "nvidia-runtime" && hw.nvidiaContainerToolkit) {
      useNvidiaRuntime = true;
    } else if (gpu.dockerMethod === "rocm-devices") {
      addDevice("/dev/dri");
      addDevice("/dev/kfd");
    } else if (gpu.dockerMethod === "dri-devices") {
      addDevice("/dev/dri");
    }
  }

  // Fallback se /dev/dri existir mesmo quando a detecção sysfs não identificou driver específico
  if (!useNvidiaRuntime && devices.length === 0 && fs.existsSync("/dev/dri")) {
    addDevice("/dev/dri");
  }

  const result: {
    Devices?: Array<{ PathOnHost: string; PathInContainer: string; CgroupPermissions: string }>;
    GroupAdd?: string[];
    DeviceRequests?: Array<{
      Driver?: string;
      Count?: number;
      Capabilities: string[][];
    }>;
  } = {};

  if (devices.length > 0) {
    result.Devices = devices;
    const gids = collectDriGroupIds();
    if (gids.length > 0) {
      result.GroupAdd = gids;
    }
  }

  if (useNvidiaRuntime) {
    result.DeviceRequests = [
      {
        Driver: "nvidia",
        Count: -1,
        Capabilities: [["gpu", "compute", "utility", "video"]],
      },
    ];
  }

  return result;
}
