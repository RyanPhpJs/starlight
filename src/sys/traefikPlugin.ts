import fs from "node:fs";
import path from "node:path";
import { ROOT_DIR } from "./config";
import { docker } from "./workspaces";

export const TRAEFIK_CONTAINER_NAME = "traefik";
export const TRAEFIK_PLUGINS_LOCAL_DIR = path.join(ROOT_DIR, "conf", "traefik", "plugins-local");
export const TRAEFIK_CF_PLUGIN_NAME = "cloudflareipallowlist";
export const TRAEFIK_CF_PLUGIN_MODULE = "github.com/starlight-panel/cloudflare-ip-allowlist";

export interface TraefikPluginStatus {
  pluginFilesExist: boolean;
  traefikFound: boolean;
  traefikRunning: boolean;
  pluginMounted: boolean;
  pluginFlagEnabled: boolean;
  ready: boolean;
}

function getExpectedPluginFlag(): string {
  return `--experimental.localPlugins.${TRAEFIK_CF_PLUGIN_NAME}.moduleName=${TRAEFIK_CF_PLUGIN_MODULE}`;
}

function getExpectedPluginBind(): string {
  return `${TRAEFIK_PLUGINS_LOCAL_DIR}:/plugins-local:ro`;
}

export function checkLocalPluginFilesExist(): boolean {
  const pluginDir = path.join(
    TRAEFIK_PLUGINS_LOCAL_DIR,
    "src",
    ...TRAEFIK_CF_PLUGIN_MODULE.split("/")
  );
  return (
    fs.existsSync(path.join(pluginDir, ".traefik.yml")) &&
    fs.existsSync(path.join(pluginDir, "go.mod")) &&
    fs.existsSync(path.join(pluginDir, "cloudflare_ip_allowlist.go"))
  );
}

export async function getTraefikCloudflarePluginStatus(): Promise<TraefikPluginStatus> {
  const pluginFilesExist = checkLocalPluginFilesExist();
  try {
    const info = await docker.getContainer(TRAEFIK_CONTAINER_NAME).inspect();
    const cmd: string[] = Array.isArray(info?.Config?.Cmd) ? info.Config.Cmd : [];
    const mounts: Array<{ Destination?: string; Source?: string }> = Array.isArray(info?.Mounts)
      ? info.Mounts
      : [];
    const expectedFlag = getExpectedPluginFlag();
    const pluginFlagEnabled = cmd.some((arg) => arg === expectedFlag);
    const pluginMounted = mounts.some(
      (m) => m.Destination === "/plugins-local" && m.Source === TRAEFIK_PLUGINS_LOCAL_DIR
    );
    const traefikRunning = Boolean(info?.State?.Running);

    return {
      pluginFilesExist,
      traefikFound: true,
      traefikRunning,
      pluginMounted,
      pluginFlagEnabled,
      ready: pluginFilesExist && traefikRunning && pluginMounted && pluginFlagEnabled,
    };
  } catch {
    return {
      pluginFilesExist,
      traefikFound: false,
      traefikRunning: false,
      pluginMounted: false,
      pluginFlagEnabled: false,
      ready: false,
    };
  }
}

/**
 * Garante que o container /traefik tenha o diretório /plugins-local montado e a flag
 * --experimental.localPlugins.cloudflareIpAllowList.moduleName configurada.
 * Preserva integralmente a imagem, binds, flags, rede e restart policy existentes.
 */
export async function ensureTraefikCloudflarePluginEnabled(): Promise<{
  recreated: boolean;
  status: TraefikPluginStatus;
}> {
  const current = await getTraefikCloudflarePluginStatus();
  if (!current.pluginFilesExist || !current.traefikFound) {
    return { recreated: false, status: current };
  }
  if (current.ready) {
    return { recreated: false, status: current };
  }

  const container = docker.getContainer(TRAEFIK_CONTAINER_NAME);
  const info = await container.inspect();

  const existingCmd: string[] = Array.isArray(info.Config?.Cmd) ? [...info.Config.Cmd] : [];
  const expectedFlag = getExpectedPluginFlag();
  const nextCmd = existingCmd.filter(
    (arg) =>
      !arg.toLowerCase().startsWith(`--experimental.localplugins.${TRAEFIK_CF_PLUGIN_NAME}.`)
  );
  nextCmd.push(expectedFlag);

  const existingBinds: string[] = Array.isArray(info.HostConfig?.Binds)
    ? [...info.HostConfig.Binds]
    : [];
  const nextBinds = existingBinds.filter((b) => !b.includes(":/plugins-local"));
  nextBinds.push(getExpectedPluginBind());

  const existingNetworkMode = info.HostConfig?.NetworkMode || "bridge";
  const extraNetworks = Object.keys(info.NetworkSettings?.Networks || {}).filter(
    (n) => n && n !== existingNetworkMode && n !== "host" && n !== "none"
  );

  const createOpts: Record<string, any> = {
    name: TRAEFIK_CONTAINER_NAME,
    Image: info.Config.Image,
    Cmd: nextCmd,
    Env: info.Config.Env,
    Labels: info.Config.Labels,
    ExposedPorts: info.Config.ExposedPorts,
    HostConfig: {
      Binds: nextBinds,
      NetworkMode: existingNetworkMode,
      RestartPolicy: info.HostConfig?.RestartPolicy || { Name: "unless-stopped" },
      PortBindings: info.HostConfig?.PortBindings,
      CapDrop: info.HostConfig?.CapDrop,
      CapAdd: info.HostConfig?.CapAdd,
      SecurityOpt: info.HostConfig?.SecurityOpt,
    },
  };

  if (info.State?.Running) {
    await container.stop({ t: 5 }).catch(() => {});
  }
  await container.remove({ force: true });

  const recreated = await docker.createContainer(createOpts);
  await recreated.start();

  for (const netName of extraNetworks) {
    await docker.getNetwork(netName).connect({ Container: TRAEFIK_CONTAINER_NAME }).catch(() => {});
  }

  // Breve pausa para o Traefik inicializar o plugin Yaegi
  await new Promise((r) => setTimeout(r, 800));

  const nextStatus = await getTraefikCloudflarePluginStatus();
  return { recreated: true, status: nextStatus };
}
