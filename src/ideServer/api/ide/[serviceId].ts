import { route, z } from "@app/router";
import fsp from "node:fs/promises";
import { resolveIdeServiceContext } from "../../../sys/fileManager";
import {
  ideShellContainerName,
  touchIdeSessionActivity,
} from "../../../sys/ideTerminal";
import { listInstalledIdeThemes } from "../../../sys/ideThemes";
import { getWorkspaceFormattingConfig } from "../../../sys/ideFormatting";
import {
  getLspCapabilitiesSummary,
  getWorkspaceLspCatalog,
} from "../../../sys/lspManager";
import { getWorkspaceLspDir } from "../../../sys/workspaces";

export const get = route(
  {
    params: ["serviceId"],
    body: {
      path: z.string().max(1000).optional(),
    },
  },
  async ({ params, body }) => {
    const context = await resolveIdeServiceContext(params.serviceId, body.path);

    // Garante a pasta de LSP do workspace
    await fsp.mkdir(getWorkspaceLspDir(context.workspaceId), { recursive: true });

    // Registra atividade da IDE (o container cópia do serviço só é criado sob demanda ao abrir o Terminal)
    touchIdeSessionActivity(context.id);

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
