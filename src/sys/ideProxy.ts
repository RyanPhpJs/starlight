import { RouteError } from "@app/router";
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http, { type IncomingMessage } from "node:http";
import type https from "node:https";
import net from "node:net";
import path from "node:path";
import type { Duplex } from "node:stream";
import type { Application as ExpressApp, Request, RequestHandler, Response } from "express";
import {
  getAppServiceContainerSpecByServiceId,
  type AppServiceContainerSpec,
} from "./appServices";
import { isAuthenticated, requireAuthApi, requireAuthPage } from "./auth";
import { ROOT_DIR } from "./config";
import { createPanelTerminalUpgradeHandler } from "./ideTerminal";
import {
  closeAllIdeTerminalBridges,
  ensureIdeTerminalBridge,
} from "./ideTerminalBridge";
import { registerShutdownHook } from "./processManager";
import { docker, DOCKER_SOCKET_PATH } from "./workspaces";
import { validateWebSocketOrigin } from "./wsOrigin";

const PANEL_SESSION_COOKIE_NAMES = new Set([
  "starlight_sess_id",
  "panel.sid",
  "connect.sid",
]);

/**
 * Remove cookies de sessão do painel antes de encaminhar requisições HTTP ou WebSocket
 * aos containers isolados da IDE (Starlight IDE / Theia).
 * - Para Starlight IDE: remove o cabeçalho Cookie completamente (não utiliza cookies).
 * - Para Theia IDE: remove cookies do painel preservando eventuais cookies internos do Theia.
 */
export function filterSafeIdeCookieHeader(
  rawCookie: string | string[] | undefined,
  ideType: "starlight" | "theia"
): string | undefined {
  if (ideType === "starlight" || !rawCookie) {
    return undefined;
  }
  const combined = Array.isArray(rawCookie) ? rawCookie.join("; ") : rawCookie;
  const kept = combined
    .split(";")
    .map((part) => part.trim())
    .filter((part) => {
      if (!part) return false;
      const eqIdx = part.indexOf("=");
      const name = (eqIdx === -1 ? part : part.slice(0, eqIdx)).trim().toLowerCase();
      if (!name) return false;
      if (PANEL_SESSION_COOKIE_NAMES.has(name) || name.startsWith("starlight_")) {
        return false;
      }
      return true;
    });
  return kept.length > 0 ? kept.join("; ") : undefined;
}

function filterSafeIdeSetCookieHeaders(
  rawSetCookie: string | string[] | undefined
): string | string[] | undefined {
  if (!rawSetCookie) return undefined;
  const list = Array.isArray(rawSetCookie) ? rawSetCookie : [rawSetCookie];
  const kept = list.filter((headerVal) => {
    const firstPart = headerVal.split(";")[0] || "";
    const eqIdx = firstPart.indexOf("=");
    const name = (eqIdx === -1 ? firstPart : firstPart.slice(0, eqIdx)).trim().toLowerCase();
    return !PANEL_SESSION_COOKIE_NAMES.has(name) && !name.startsWith("starlight_");
  });
  if (kept.length === 0) return undefined;
  return Array.isArray(rawSetCookie) ? kept : kept[0];
}

export const STARLIGHT_IDE_IMAGE = process.env.STARLIGHT_IDE_IMAGE?.trim() || "starlight-ide";
export const STARLIGHT_THEIA_IMAGE =
  process.env.STARLIGHT_THEIA_IMAGE?.trim() || "starlight-theia";
const STARLIGHT_PANEL_NETWORK = process.env.STARLIGHT_PANEL_NETWORK?.trim() || "";
const IDE_INTERNAL_PORT = 3100;

export interface IdeAppContainerTarget {
  serviceId: string;
  workspaceId: string;
  ideType: "starlight" | "theia";
  containerName: string;
  upstreamHost: string;
  upstreamPort: number;
  hostPort: number;
  internalToken: string;
  configHash: string;
}

export function ideAppContainerName(workspaceId: string, serviceId: string): string {
  return `starlight_${workspaceId}_ide_app_${serviceId}`;
}

const activeTargets = new Map<string, IdeAppContainerTarget>();
const ensuringTargets = new Map<string, Promise<IdeAppContainerTarget>>();
let buildingIdeImagePromise: Promise<void> | null = null;
let buildingTheiaImagePromise: Promise<void> | null = null;

// Watchdog destacado para desligar containers da IDE caso o painel seja encerrado abruptamente
const WATCHDOG_SCRIPT_PATH = path.join(ROOT_DIR, "scripts", "ide-watchdog.mjs");
let watchdogProc: ChildProcess | null = null;

function ensureProxyWatchdog(): ChildProcess | null {
  if (watchdogProc && !watchdogProc.killed && watchdogProc.exitCode === null) {
    return watchdogProc;
  }
  if (!fs.existsSync(WATCHDOG_SCRIPT_PATH)) return null;

  const dockerSocket = DOCKER_SOCKET_PATH;
  const child = spawn(
    process.execPath,
    [WATCHDOG_SCRIPT_PATH, String(process.pid), dockerSocket],
    {
      detached: true,
      stdio: ["pipe", "ignore", "ignore"],
      env: { ...process.env },
    }
  );
  child.unref();
  child.once("exit", () => {
    if (watchdogProc === child) watchdogProc = null;
  });
  watchdogProc = child;
  return child;
}

function watchdogWatch(containerName: string): void {
  const proc = ensureProxyWatchdog();
  if (proc && proc.stdin && !proc.stdin.destroyed) {
    try {
      proc.stdin.write(`WATCH ${containerName}\n`);
    } catch {
      // ignore
    }
  }
}

function disarmProxyWatchdog(): void {
  if (watchdogProc && watchdogProc.stdin && !watchdogProc.stdin.destroyed) {
    try {
      watchdogProc.stdin.write("DISARM\n");
      watchdogProc.stdin.end();
    } catch {
      // ignore
    }
  }
  watchdogProc = null;
}

async function inspectContainerOptional(name: string): Promise<any | null> {
  try {
    return await docker.getContainer(name).inspect();
  } catch (err: any) {
    if (err?.statusCode === 404) return null;
    throw err;
  }
}

async function networkExists(networkName: string): Promise<boolean> {
  if (!networkName) return false;
  try {
    await docker.getNetwork(networkName).inspect();
    return true;
  } catch {
    return false;
  }
}

export async function ensureIdeImageBuilt(): Promise<void> {
  try {
    await docker.getImage(STARLIGHT_IDE_IMAGE).inspect();
    return;
  } catch (err: any) {
    if (err?.statusCode !== 404) throw err;
  }

  if (buildingIdeImagePromise) {
    return buildingIdeImagePromise;
  }

  buildingIdeImagePromise = (async () => {
    const dockerfilePath = path.join(ROOT_DIR, "Dockerfile.ide");
    if (!fs.existsSync(dockerfilePath)) {
      throw new RouteError(
        500,
        `Imagem '${STARLIGHT_IDE_IMAGE}' não encontrada e Dockerfile.ide ausente em ${ROOT_DIR}.`
      );
    }

    console.log(`[ide-proxy] Construindo imagem '${STARLIGHT_IDE_IMAGE}' via Dockerfile.ide...`);

    // Empacota contexto via tar excluindo arquivos pesados/sensíveis (respeitando .dockerignore)
    const tarProc = spawn(
      "tar",
      [
        "-cf",
        "-",
        "--exclude=.git",
        "--exclude=node_modules",
        "--exclude=db/*.lmdb*",
        "--exclude=session.lmdb*",
        "--exclude=conf/panel.json",
        "--exclude=conf/ssl/*.pem",
        "--exclude=workspaces/*",
        "--exclude=data/backups/*",
        "--exclude=data/lsp/*",
        "--exclude=data/certs/*",
        "--exclude=data/ide-sockets/*",
        "--exclude=data/git-staging/*",
        "--exclude=public/assets/*",
        "--exclude=public/ide-assets/*",
        "--exclude=.git_token",
        "-C",
        ROOT_DIR,
        ".",
      ],
      { stdio: ["ignore", "pipe", "pipe"] }
    );

    const buildStream = await docker.buildImage(tarProc.stdout, {
      t: STARLIGHT_IDE_IMAGE,
      dockerfile: "Dockerfile.ide",
    });

    await new Promise<void>((resolve, reject) => {
      docker.modem.followProgress(
        buildStream,
        (err: any, output: any[]) => {
          if (err) {
            reject(err);
            return;
          }
          const errItem = Array.isArray(output) ? output.find((o) => o && o.error) : null;
          if (errItem) {
            reject(new Error(String(errItem.error)));
            return;
          }
          resolve();
        }
      );
    });

    console.log(`[ide-proxy] Imagem '${STARLIGHT_IDE_IMAGE}' construída com sucesso.`);
  })().finally(() => {
    buildingIdeImagePromise = null;
  });

  return buildingIdeImagePromise;
}

export async function ensureTheiaImageBuilt(): Promise<void> {
  try {
    await docker.getImage(STARLIGHT_THEIA_IMAGE).inspect();
    return;
  } catch (err: any) {
    if (err?.statusCode !== 404) throw err;
  }

  if (buildingTheiaImagePromise) {
    return buildingTheiaImagePromise;
  }

  buildingTheiaImagePromise = (async () => {
    const dockerfilePath = path.join(ROOT_DIR, "Dockerfile.theia");
    if (!fs.existsSync(dockerfilePath)) {
      throw new RouteError(
        500,
        `Imagem '${STARLIGHT_THEIA_IMAGE}' não encontrada e Dockerfile.theia ausente em ${ROOT_DIR}.`
      );
    }

    console.log(
      `[ide-proxy] Construindo imagem '${STARLIGHT_THEIA_IMAGE}' via Dockerfile.theia...`
    );

    const tarProc = spawn(
      "tar",
      ["-cf", "-", "-C", ROOT_DIR, "Dockerfile.theia", "src/theiaServer"],
      { stdio: ["ignore", "pipe", "pipe"] }
    );

    const buildStream = await docker.buildImage(tarProc.stdout, {
      t: STARLIGHT_THEIA_IMAGE,
      dockerfile: "Dockerfile.theia",
    });

    await new Promise<void>((resolve, reject) => {
      docker.modem.followProgress(buildStream, (err: any, output: any[]) => {
        if (err) {
          reject(err);
          return;
        }
        const errItem = Array.isArray(output) ? output.find((o) => o && o.error) : null;
        if (errItem) {
          reject(new Error(String(errItem.error)));
          return;
        }
        resolve();
      });
    });

    console.log(`[ide-proxy] Imagem '${STARLIGHT_THEIA_IMAGE}' construída com sucesso.`);
  })().finally(() => {
    buildingTheiaImagePromise = null;
  });

  return buildingTheiaImagePromise;
}

function extractEnvVar(envList: string[] | undefined, key: string): string {
  if (!Array.isArray(envList)) return "";
  const prefix = `${key}=`;
  for (const item of envList) {
    if (typeof item === "string" && item.startsWith(prefix)) {
      return item.slice(prefix.length);
    }
  }
  return "";
}

function extractHostPort(inspectInfo: any): number | null {
  const bindings = inspectInfo?.NetworkSettings?.Ports?.[`${IDE_INTERNAL_PORT}/tcp`];
  if (!Array.isArray(bindings) || bindings.length === 0) return null;
  const port = Number(bindings[0]?.HostPort || "0");
  return Number.isInteger(port) && port > 0 ? port : null;
}

function extractNetworkIp(inspectInfo: any, networkName: string): string | null {
  if (!networkName) return null;
  const ip = inspectInfo?.NetworkSettings?.Networks?.[networkName]?.IPAddress;
  return typeof ip === "string" && ip.trim().length > 0 ? ip.trim() : null;
}

function waitForIdeHealth(
  upstreamHost: string,
  upstreamPort: number,
  timeoutMs: number = 25_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise<void>((resolve, reject) => {
    const attempt = () => {
      const req = http.get(
        {
          hostname: upstreamHost,
          port: upstreamPort,
          path: "/healthz",
          timeout: 1500,
        },
        (res) => {
          res.resume();
          if (res.statusCode === 200) {
            resolve();
            return;
          }
          retry();
        }
      );
      req.on("error", retry);
      req.on("timeout", () => {
        req.destroy();
        retry();
      });
    };

    const retry = () => {
      if (Date.now() >= deadline) {
        reject(new RouteError(504, "Timeout aguardando inicialização do container da IDE."));
        return;
      }
      setTimeout(attempt, 180);
    };

    attempt();
  });
}

function computeIdeAppHash(
  spec: AppServiceContainerSpec,
  ideType: "starlight" | "theia",
  ideImage: string,
  defaultLspDir: string,
  themesDir: string,
  idleTimeoutMs: string
): string {
  const payload = {
    ideType,
    ideImage,
    serviceImage: spec.image,
    workDir: spec.workDir,
    containerWorkDir: spec.containerWorkDir,
    env: spec.env,
    networkName: spec.networkName,
    defaultLspDir: ideType === "starlight" ? defaultLspDir : "",
    themesDir: ideType === "starlight" ? themesDir : "",
    idleTimeoutMs,
    panelNetwork: STARLIGHT_PANEL_NETWORK,
    v: 5,
  };
  return crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 16);
}

/**
 * Garante que o container dedicado `starlight_<wsId>_ide_app_<serviceId>` esteja rodando
 * sob demanda (usando Starlight IDE ou Eclipse Theia conforme `spec.ideType`),
 * pronto para receber conexões HTTP e WebSocket do proxy do painel.
 */
export async function ensureIdeAppContainer(
  serviceId: string
): Promise<IdeAppContainerTarget> {
  const spec = getAppServiceContainerSpecByServiceId(serviceId);
  const ideType: "starlight" | "theia" = spec.ideType === "theia" ? "theia" : "starlight";
  const targetImage = ideType === "theia" ? STARLIGHT_THEIA_IMAGE : STARLIGHT_IDE_IMAGE;
  const cName = ideAppContainerName(spec.workspaceId, spec.id);
  const workspaceLspDir = path.join(spec.workspacePath, "lsp");
  const defaultLspDir = path.join(ROOT_DIR, "data", "lsp");
  const themesDir = path.join(ROOT_DIR, "data", "ide-themes");
  const idleTimeoutMs = process.env.IDE_IDLE_TIMEOUT_MS?.trim() || "";
  const expectedHash = computeIdeAppHash(
    spec,
    ideType,
    targetImage,
    defaultLspDir,
    themesDir,
    idleTimeoutMs
  );

  // Fast-path: se já está em cache com mesmo hash e container rodando, verifica rapidamente
  const cached = activeTargets.get(spec.id);
  if (cached && cached.configHash === expectedHash) {
    const quickInfo = await inspectContainerOptional(cName).catch(() => null);
    if (quickInfo && quickInfo.State?.Running) {
      if (STARLIGHT_PANEL_NETWORK) {
        const panelNetIp = extractNetworkIp(quickInfo, STARLIGHT_PANEL_NETWORK);
        if (panelNetIp) {
          cached.upstreamHost = panelNetIp;
          cached.upstreamPort = IDE_INTERNAL_PORT;
          cached.hostPort = IDE_INTERNAL_PORT;
          return cached;
        }
      }
      const port = extractHostPort(quickInfo);
      if (port) {
        cached.upstreamHost = "127.0.0.1";
        cached.hostPort = port;
        cached.upstreamPort = port;
        return cached;
      }
    }
    activeTargets.delete(spec.id);
  }

  const pending = ensuringTargets.get(spec.id);
  if (pending) return pending;

  const healthTimeoutMs = ideType === "theia" ? 60_000 : 25_000;

  const task = (async (): Promise<IdeAppContainerTarget> => {
    if (ideType === "theia") {
      await ensureTheiaImageBuilt();
    } else {
      await ensureIdeImageBuilt();
    }

    await fsp.mkdir(spec.workDir, { recursive: true });
    if (ideType === "starlight") {
      await fsp.mkdir(workspaceLspDir, { recursive: true });
      await fsp.mkdir(defaultLspDir, { recursive: true });
      await fsp.mkdir(themesDir, { recursive: true });

      // Migra legado db/ide-themes.json para data/ide-themes/ide-themes.json se ainda não existir
      const themesStoreFile = path.join(themesDir, "ide-themes.json");
      const legacyThemesFile = path.join(ROOT_DIR, "db", "ide-themes.json");
      if (!fs.existsSync(themesStoreFile) && fs.existsSync(legacyThemesFile)) {
        await fsp.copyFile(legacyThemesFile, themesStoreFile).catch(() => {});
      }
    }

    const existing = await inspectContainerOptional(cName);
    if (existing) {
      const existingHash = existing.Config?.Labels?.["starlight.ideAppConfigHash"] || "";
      const existingToken = extractEnvVar(existing.Config?.Env, "IDE_INTERNAL_TOKEN");
      const existingBridgeToken = extractEnvVar(
        existing.Config?.Env,
        "IDE_TERMINAL_BRIDGE_TOKEN"
      );

      if (
        existingHash === expectedHash &&
        existingToken &&
        (ideType !== "theia" || existingBridgeToken)
      ) {
        if (ideType === "theia") {
          await ensureIdeTerminalBridge(spec.id, existingBridgeToken);
        }
        if (!existing.State?.Running) {
          await docker.getContainer(cName).start();
        }
        const startedInfo = await docker.getContainer(cName).inspect();
        const panelNetIp = extractNetworkIp(startedInfo, STARLIGHT_PANEL_NETWORK);
        const usePanelNet = Boolean(panelNetIp);
        const hostPort = extractHostPort(startedInfo);
        const upstreamHost = panelNetIp || "127.0.0.1";
        const upstreamPort = usePanelNet ? IDE_INTERNAL_PORT : hostPort || 0;
        if (upstreamPort > 0) {
          await waitForIdeHealth(upstreamHost, upstreamPort, healthTimeoutMs);
          watchdogWatch(cName);
          const target: IdeAppContainerTarget = {
            serviceId: spec.id,
            workspaceId: spec.workspaceId,
            ideType,
            containerName: cName,
            upstreamHost,
            upstreamPort,
            hostPort: upstreamPort,
            internalToken: existingToken,
            configHash: expectedHash,
          };
          activeTargets.set(spec.id, target);
          return target;
        }
      }

      // Hash mudou (ex.: trocou Starlight IDE <-> Theia IDE ou versão sem docker.sock) ou porta não alocada: recria o container
      await docker.getContainer(cName).remove({ force: true }).catch(() => {});
    }

    const internalToken = crypto.randomBytes(32).toString("hex");
    const containerWorkDir = spec.containerWorkDir || "/home/container";
    const containerDefaultLspDir = "/opt/starlight-lsp/default";
    const containerWorkspaceLspDir = "/opt/starlight-lsp/workspace";
    const containerThemesDir = "/opt/starlight-ide/data/ide-themes";
    const containerThemesStoreFile = `${containerThemesDir}/ide-themes.json`;

    // NUNCA monta /var/run/docker.sock dentro dos containers das IDEs.
    // - Starlight IDE: o terminal WebSocket (/ws/ide/:serviceId/terminal) é atendido diretamente pelo painel.
    // - Theia IDE: recebe apenas um Unix socket dedicado de leitura/escrita PTY mediado pelo painel.
    const theiaBridge =
      ideType === "theia" ? await ensureIdeTerminalBridge(spec.id) : null;

    const binds =
      ideType === "theia"
        ? [
            `${theiaBridge!.hostSocketDir}:${theiaBridge!.containerSocketDir}`,
            `${spec.workDir}:${containerWorkDir}`,
          ]
        : [
            `${spec.workDir}:${containerWorkDir}`,
            `${workspaceLspDir}:${containerWorkspaceLspDir}`,
            `${defaultLspDir}:${containerDefaultLspDir}:ro`,
            `${themesDir}:${containerThemesDir}`,
          ];

    const containerSpec: AppServiceContainerSpec = {
      ...spec,
      workDir: containerWorkDir,
      containerWorkDir,
    };

    const userEnvList = (Array.isArray(spec.env) ? spec.env : [])
      .filter((e) => {
        if (!e.key || e.key.startsWith("IDE_")) return false;
        if (ideType === "theia" && (e.key === "SHELL" || e.key.startsWith("THEIA_"))) {
          return false;
        }
        return true;
      })
      .map((e) => `${e.key}=${e.value}`);

    const envList = [
      ...userEnvList,
      "IDE_RUNNING_IN_CONTAINER=1",
      `IDE_PORT=${IDE_INTERNAL_PORT}`,
      `IDE_INTERNAL_TOKEN=${internalToken}`,
      `IDE_SERVICE_SPEC_JSON=${JSON.stringify(containerSpec)}`,
      ...(ideType === "theia" && theiaBridge
        ? [
            `IDE_TERMINAL_BRIDGE_SOCK=${theiaBridge.containerSocketPath}`,
            `IDE_TERMINAL_BRIDGE_TOKEN=${theiaBridge.token}`,
          ]
        : []),
      ...(ideType === "starlight"
        ? [
            `IDE_DEFAULT_LSP_DIR=${containerDefaultLspDir}`,
            `IDE_WORKSPACE_LSP_DIR=${containerWorkspaceLspDir}`,
            `IDE_THEMES_STORE_PATH=${containerThemesStoreFile}`,
          ]
        : []),
    ];
    if (idleTimeoutMs) {
      envList.push(`IDE_IDLE_TIMEOUT_MS=${idleTimeoutMs}`);
    }

    const hasWorkspaceNet = await networkExists(spec.networkName);
    const hasPanelNet = Boolean(STARLIGHT_PANEL_NETWORK) && (await networkExists(STARLIGHT_PANEL_NETWORK));

    const hostConfig: Record<string, any> = {
      Init: true,
      Binds: binds,
      RestartPolicy: { Name: "no" },
    };
    if (!hasPanelNet) {
      hostConfig.PortBindings = {
        [`${IDE_INTERNAL_PORT}/tcp`]: [{ HostIp: "127.0.0.1", HostPort: "" }],
      };
    }

    const createOpts: Record<string, any> = {
      name: cName,
      Image: targetImage,
      Env: envList,
      ExposedPorts: { [`${IDE_INTERNAL_PORT}/tcp`]: {} },
      Labels: {
        "starlight.role": "ide-server",
        "starlight.ideType": ideType,
        "starlight.workspace": spec.workspaceId,
        "starlight.service": spec.id,
        "starlight.ideAppConfigHash": expectedHash,
      },
      HostConfig: hostConfig,
    };

    const primaryNet = hasPanelNet
      ? STARLIGHT_PANEL_NETWORK
      : hasWorkspaceNet
        ? spec.networkName
        : "";
    const shortDnsAlias = `ide-${spec.id.slice(0, 16)}`;
    if (primaryNet) {
      createOpts.NetworkingConfig = {
        EndpointsConfig: {
          [primaryNet]: {
            Aliases: [shortDnsAlias],
          },
        },
      };
    }

    const container = await docker.createContainer(createOpts);
    await container.start();

    if (hasPanelNet && hasWorkspaceNet && spec.networkName !== STARLIGHT_PANEL_NETWORK) {
      await docker.getNetwork(spec.networkName).connect({ Container: cName }).catch(() => {});
    }

    const startedInfo = await container.inspect();
    const panelNetIp = extractNetworkIp(startedInfo, STARLIGHT_PANEL_NETWORK);
    const usePanelNet = hasPanelNet && Boolean(panelNetIp);
    const hostPort = extractHostPort(startedInfo);
    const upstreamHost = panelNetIp || "127.0.0.1";
    const upstreamPort = usePanelNet ? IDE_INTERNAL_PORT : hostPort || 0;
    if (!upstreamPort) {
      await container.remove({ force: true }).catch(() => {});
      throw new RouteError(500, "Falha ao obter porta interna do container da IDE.");
    }

    try {
      await waitForIdeHealth(upstreamHost, upstreamPort, healthTimeoutMs);
    } catch (err) {
      const logs = await container
        .logs({ stdout: true, stderr: true, tail: 30 })
        .then((b: Buffer) => b.toString("utf8").replace(/[^\x20-\x7E\n\r\t]/g, ""))
        .catch(() => "");
      console.error(`[ide-proxy] Container ${cName} falhou no healthcheck:\n${logs}`);
      throw err;
    }

    watchdogWatch(cName);
    const target: IdeAppContainerTarget = {
      serviceId: spec.id,
      workspaceId: spec.workspaceId,
      ideType,
      containerName: cName,
      upstreamHost,
      upstreamPort,
      hostPort: upstreamPort,
      internalToken,
      configHash: expectedHash,
    };
    activeTargets.set(spec.id, target);
    return target;
  })().finally(() => {
    ensuringTargets.delete(spec.id);
  });

  ensuringTargets.set(spec.id, task);
  return task;
}

export async function stopAllIdeContainers(): Promise<void> {
  disarmProxyWatchdog();
  activeTargets.clear();
  await closeAllIdeTerminalBridges().catch(() => {});
  try {
    const running = await docker.listContainers({
      filters: {
        status: ["running"],
      },
    });
    const targets = running.filter(
      (c) =>
        c.Labels?.["starlight.role"] === "ide-server" ||
        c.Labels?.["starlight.role"] === "ide-terminal"
    );
    await Promise.all(
      targets.map((c) => docker.getContainer(c.Id).stop({ t: 3 }).catch(() => {}))
    );
  } catch {
    // ignore
  }
}

registerShutdownHook(async () => {
  await stopAllIdeContainers();
});

function extractServiceIdFromIdePath(urlPath: string): string | null {
  const m = /^\/(?:api\/|ws\/)?ide\/([^/?#]+)/i.exec(urlPath);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return m[1];
  }
}

async function proxyHttpRequest(
  req: Request,
  res: Response,
  serviceId: string
): Promise<void> {
  let target: IdeAppContainerTarget;
  try {
    target = await ensureIdeAppContainer(serviceId);
  } catch (err: any) {
    const status = err instanceof RouteError ? err.status : 502;
    if (req.path.startsWith("/api/")) {
      res.status(status).json({
        ok: false,
        error: err?.message || "Falha ao iniciar o container da IDE.",
      });
    } else {
      res
        .status(status)
        .type("text/plain")
        .send(err?.message || "Falha ao iniciar o container da IDE.");
    }
    return;
  }

  const headers: Record<string, string | string[] | undefined> = { ...req.headers };
  delete headers["connection"];
  delete headers["cookie"];
  delete headers["authorization"];
  const safeCookie = filterSafeIdeCookieHeader(req.headers["cookie"], target.ideType);
  if (safeCookie) {
    headers["cookie"] = safeCookie;
  }
  headers["host"] = `${target.upstreamHost}:${target.upstreamPort}`;
  headers["x-starlight-ide-token"] = target.internalToken;
  headers["x-starlight-ide-user"] = String(req.session?.user || "admin");

  await new Promise<void>((resolve) => {
    const upstreamReq = http.request(
      {
        hostname: target.upstreamHost,
        port: target.upstreamPort,
        path: req.originalUrl,
        method: req.method,
        headers,
      },
      (upstreamRes) => {
        res.status(upstreamRes.statusCode || 502);
        for (const [k, v] of Object.entries(upstreamRes.headers)) {
          if (v === undefined) continue;
          const lowerK = k.toLowerCase();
          if (lowerK === "transfer-encoding") continue;
          if (lowerK === "set-cookie") {
            const safeSetCookie = filterSafeIdeSetCookieHeaders(v);
            if (safeSetCookie) {
              res.setHeader(k, safeSetCookie);
            }
            continue;
          }
          res.setHeader(k, v);
        }
        upstreamRes.pipe(res);
        upstreamRes.on("end", () => resolve());
        upstreamRes.on("error", () => {
          if (!res.headersSent) res.status(502).end();
          resolve();
        });
      }
    );

    upstreamReq.on("error", (err) => {
      activeTargets.delete(serviceId);
      if (!res.headersSent) {
        if (req.path.startsWith("/api/")) {
          res.status(502).json({
            ok: false,
            error: `Erro de comunicação com container IDE: ${err.message}`,
          });
        } else {
          res.status(502).type("text/plain").send(`Erro de proxy IDE: ${err.message}`);
        }
      }
      resolve();
    });

    req.on("aborted", () => {
      upstreamReq.destroy();
      resolve();
    });

    req.pipe(upstreamReq);
  });
}

function writeWsReject(socket: Duplex, statusCode: number, text: string): void {
  try {
    socket.write(
      `HTTP/1.1 ${statusCode} ${text}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(
        text
      )}\r\n\r\n${text}`
    );
  } catch {
    // ignore
  }
  try {
    socket.destroy();
  } catch {
    // ignore
  }
}

/**
 * Monta o proxy HTTP autenticado (/ide/:serviceId* e /api/ide/:serviceId*) no Express do painel.
 * Deve ser chamado APÓS o sessionMiddleware e ANTES de express.json() para streaming transparente.
 */
export function mountIdeHttpProxy(app: ExpressApp): void {
  // Páginas e assets estáticos da IDE (/ide/:serviceId, /ide/:serviceId/assets/*, /ide/:serviceId/vendor/*)
  app.use("/ide", requireAuthPage, (req: Request, res: Response, next) => {
    const serviceId = extractServiceIdFromIdePath(req.originalUrl);
    if (!serviceId) {
      next();
      return;
    }
    void proxyHttpRequest(req, res, serviceId);
  });

  // Todas as APIs da IDE (/api/ide/:serviceId, /api/ide/:serviceId/*)
  app.use("/api/ide", requireAuthApi, (req: Request, res: Response, next) => {
    const serviceId = extractServiceIdFromIdePath(req.originalUrl);
    if (!serviceId) {
      next();
      return;
    }
    void proxyHttpRequest(req, res, serviceId);
  });
}

const PANEL_TERMINAL_WS_REGEX = /^\/ws\/ide\/([^/?#]+)\/terminal$/i;

/**
 * Monta o proxy WebSocket autenticado (/ws/ide/:serviceId/*) no servidor HTTPS do painel.
 * - `/ws/ide/:serviceId/terminal` é atendido DIRETAMENTE pelo painel (sem montar docker.sock na IDE).
 * - Os demais WebSockets são encaminhados ao container da IDE com cookies de sessão do painel removidos.
 */
export function attachIdeWebSocketProxy(
  server: http.Server | https.Server,
  sessionMiddleware: RequestHandler
): void {
  const panelTerminalHandler = createPanelTerminalUpgradeHandler();
  server.on("close", () => panelTerminalHandler.close());

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const rawUrl = req.url || "";
    if (!rawUrl.startsWith("/ws/ide/") && !rawUrl.startsWith("/ide/")) {
      return;
    }

    const serviceId = extractServiceIdFromIdePath(rawUrl);
    if (!serviceId) {
      writeWsReject(socket, 400, "Invalid IDE serviceId");
      return;
    }

    const originCheck = validateWebSocketOrigin(req, { trustForwardedHost: false });
    if (!originCheck.ok) {
      writeWsReject(socket, 403, "Forbidden: invalid WebSocket Origin");
      return;
    }

    let pathname = rawUrl;
    try {
      pathname = new URL(rawUrl, "https://localhost").pathname;
    } catch {
      pathname = rawUrl.split("?")[0];
    }

    const originalHost = Array.isArray(req.headers.host)
      ? req.headers.host[0]
      : req.headers.host || "";
    const originalProto = (req.socket as any)?.encrypted ? "https" : "http";

    const fakeRes = {
      getHeader: () => undefined,
      setHeader: () => undefined,
      end: () => undefined,
    } as any;

    sessionMiddleware(req as any, fakeRes, () => {
      if (!isAuthenticated(req as any)) {
        writeWsReject(socket, 401, "Unauthorized");
        return;
      }

      // Terminal da Starlight IDE: gerenciado diretamente no processo do painel (apenas I/O via WS)
      if (PANEL_TERMINAL_WS_REGEX.test(pathname)) {
        panelTerminalHandler.handleUpgrade(req, socket, head, serviceId);
        return;
      }

      const user = String((req as any).session?.user || "admin");

      void ensureIdeAppContainer(serviceId)
        .then((target) => {
          const safeCookie = filterSafeIdeCookieHeader(req.headers["cookie"], target.ideType);

          const upstream = net.connect(target.upstreamPort, target.upstreamHost, () => {
            const lines: string[] = [`${req.method || "GET"} ${rawUrl} HTTP/1.1`];
            const rawHeaders = req.rawHeaders || [];
            for (let i = 0; i < rawHeaders.length; i += 2) {
              const name = rawHeaders[i];
              const value = rawHeaders[i + 1];
              const lower = name.toLowerCase();
              if (
                lower === "host" ||
                lower === "cookie" ||
                lower === "authorization" ||
                lower === "x-forwarded-host" ||
                lower === "x-forwarded-proto" ||
                lower === "x-starlight-ide-token" ||
                lower === "x-starlight-ide-user"
              ) {
                continue;
              }
              lines.push(`${name}: ${value}`);
            }
            if (safeCookie) {
              lines.push(`Cookie: ${safeCookie}`);
            }
            lines.push(`Host: ${target.upstreamHost}:${target.upstreamPort}`);
            if (originalHost) {
              lines.push(`X-Forwarded-Host: ${originalHost}`);
            }
            lines.push(`X-Forwarded-Proto: ${originalProto}`);
            lines.push(`X-Starlight-Ide-Token: ${target.internalToken}`);
            lines.push(`X-Starlight-Ide-User: ${user}`);
            lines.push("", "");

            upstream.write(lines.join("\r\n"));
            if (head && head.length > 0) {
              upstream.write(head);
            }

            upstream.pipe(socket);
            socket.pipe(upstream);
          });

          upstream.on("error", () => {
            activeTargets.delete(serviceId);
            writeWsReject(socket, 502, "Bad Gateway");
          });
          socket.on("error", () => upstream.destroy());
          socket.on("close", () => upstream.destroy());
          upstream.on("close", () => socket.destroy());
        })
        .catch((err) => {
          writeWsReject(socket, 502, err?.message || "IDE container unavailable");
        });
    });
  });
}
