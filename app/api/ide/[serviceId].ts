import { route, z } from "@app/router";
import fsp from "node:fs/promises";
import { resolveIdeServiceContext } from "../../../src/sys/fileManager";
import {
  ensureIdeShellContainer,
  ideShellContainerName,
  touchIdeSessionActivity,
} from "../../../src/sys/ideTerminal";
import { listInstalledIdeThemes } from "../../../src/sys/ideThemes";
import { getWorkspaceFormattingConfig } from "../../../src/sys/ideFormatting";
import {
  getLspCapabilitiesSummary,
  getWorkspaceLspCatalog,
} from "../../../src/sys/lspManager";
import { getWorkspaceLspDir } from "../../../src/sys/workspaces";

export const get = route(
  {
    params: ["serviceId"],
    body: {
      path: z.string().max(1000).optional(),
    },
  },
  async ({ params, body }) => {
    const context = await resolveIdeServiceContext(params.serviceId, body.path);

    // Garante a pasta workspaces/[workspaceId]/lsp
    await fsp.mkdir(getWorkspaceLspDir(context.workspaceId), { recursive: true });

    // Registra atividade da IDE e inicia/garante o container shell da IDE em paralelo
    touchIdeSessionActivity(context.id);
    void ensureIdeShellContainer(context.id).catch((err) => {
      console.error(
        `[ide] Falha ao preparar container shell da IDE para ${context.id}:`,
        err?.message || err
      );
    });

    return {
      ...context,
      ideContainerName: ideShellContainerName(context.workspaceId, context.id),
      lspServers: getLspCapabilitiesSummary(context.workspaceId),
      lspCatalog: getWorkspaceLspCatalog(context.workspaceId),
      installedThemes: listInstalledIdeThemes(),
      formattingConfig: getWorkspaceFormattingConfig(context.workspaceId),
    };
  }
);
