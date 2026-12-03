import { RouteError } from "@app/router";

export type WebhookEventType =
  | "service.start"
  | "service.stop"
  | "service.restart"
  | "service.update"
  | "service.git"
  | "service.cron"
  | "service.backup"
  | "service.test";

export const ALL_WEBHOOK_EVENTS: readonly WebhookEventType[] = [
  "service.start",
  "service.stop",
  "service.restart",
  "service.update",
  "service.git",
  "service.cron",
  "service.backup",
];

export const WEBHOOK_EVENT_LABELS: Record<WebhookEventType, string> = {
  "service.start": "Serviço iniciado",
  "service.stop": "Serviço parado",
  "service.restart": "Serviço reiniciado / recriado",
  "service.update": "Configuração atualizada",
  "service.git": "Ação Git executada",
  "service.cron": "Tarefa Cron executada",
  "service.backup": "Backup concluído",
  "service.test": "Notificação de teste",
};

export interface DiscordWebhookConfig {
  title: string;
  description: string;
  imageUrl: string;
  color: string;
}

export interface AppServiceWebhook {
  id: string;
  name: string;
  urls: string[];
  enabled: boolean;
  events: WebhookEventType[];
  discordMode: boolean;
  discord: DiscordWebhookConfig;
  lastSentAt: number | null;
  lastStatus: "never" | "success" | "partial" | "error";
  lastResult: string;
  createdAt: number;
  updatedAt: number;
}

export interface WebhookDispatchContext {
  event: WebhookEventType;
  workspaceId: string;
  workspaceName: string;
  serviceId: string;
  serviceName: string;
  serviceSlug: string;
  serviceImage: string;
  details?: string;
  timestamp?: string;
}

export interface WebhookUrlDeliveryResult {
  url: string;
  ok: boolean;
  status: number | null;
  error?: string;
}

export interface WebhookDeliverySummary {
  overallStatus: "success" | "partial" | "error";
  summary: string;
  results: WebhookUrlDeliveryResult[];
}

export const DEFAULT_DISCORD_WEBHOOK_CONFIG: DiscordWebhookConfig = {
  title: "{{service}} — {{eventLabel}}",
  description:
    "Evento **{{eventLabel}}** no serviço **{{service}}** (workspace `{{workspace}}`).\n{{details}}",
  imageUrl: "",
  color: "#5865F2",
};

function assertValidHttpUrl(raw: string, fieldLabel: string): string {
  const trimmed = (raw || "").trim();
  if (!trimmed || trimmed.length > 2000 || /[\r\n\0]/.test(trimmed)) {
    throw new RouteError(400, `${fieldLabel} inválida.`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new RouteError(400, `${fieldLabel} inválida: "${trimmed.slice(0, 80)}".`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new RouteError(
      400,
      `${fieldLabel} deve usar protocolo http:// ou https:// (recebido: ${parsed.protocol}).`
    );
  }
  if (!parsed.hostname) {
    throw new RouteError(400, `${fieldLabel} sem host válido.`);
  }
  return trimmed;
}

export function normalizeWebhookUrls(rawUrls: string[]): string[] {
  if (!Array.isArray(rawUrls)) {
    throw new RouteError(400, "Informe ao menos uma URL de destino para o webhook.");
  }
  const unique: string[] = [];
  const seen = new Set<string>();

  for (const item of rawUrls) {
    const trimmed = String(item || "").trim();
    if (!trimmed) continue;
    const valid = assertValidHttpUrl(trimmed, "URL do webhook");
    if (!seen.has(valid)) {
      seen.add(valid);
      unique.push(valid);
    }
  }

  if (unique.length === 0) {
    throw new RouteError(400, "Informe ao menos uma URL HTTP(S) válida para o webhook.");
  }
  if (unique.length > 25) {
    throw new RouteError(400, "Limite máximo de 25 URLs por webhook.");
  }
  return unique;
}

export function normalizeWebhookEvents(rawEvents?: string[]): WebhookEventType[] {
  if (!Array.isArray(rawEvents) || rawEvents.length === 0) {
    return [...ALL_WEBHOOK_EVENTS];
  }
  const allowed = new Set<string>(ALL_WEBHOOK_EVENTS);
  const out: WebhookEventType[] = [];
  for (const ev of rawEvents) {
    const clean = String(ev || "").trim();
    if (allowed.has(clean) && !out.includes(clean as WebhookEventType)) {
      out.push(clean as WebhookEventType);
    }
  }
  return out.length > 0 ? out : [...ALL_WEBHOOK_EVENTS];
}

export function normalizeDiscordWebhookConfig(
  raw?: Partial<DiscordWebhookConfig>,
  fallback?: DiscordWebhookConfig
): DiscordWebhookConfig {
  const base = fallback || DEFAULT_DISCORD_WEBHOOK_CONFIG;
  const title =
    raw?.title !== undefined ? String(raw.title).trim().slice(0, 256) : base.title;
  const description =
    raw?.description !== undefined
      ? String(raw.description).trim().slice(0, 4000)
      : base.description;

  let imageUrl =
    raw?.imageUrl !== undefined ? String(raw.imageUrl).trim().slice(0, 2000) : base.imageUrl;
  if (imageUrl) {
    imageUrl = assertValidHttpUrl(imageUrl, "URL da imagem do Discord");
  }

  const rawColor = raw?.color !== undefined ? String(raw.color).trim() : base.color || "#5865F2";
  const color = /^#[0-9a-fA-F]{6}$/.test(rawColor) ? rawColor.toUpperCase() : "#5865F2";

  return {
    title: title || DEFAULT_DISCORD_WEBHOOK_CONFIG.title,
    description,
    imageUrl,
    color,
  };
}

function renderTemplate(template: string, ctx: WebhookDispatchContext): string {
  const eventLabel = WEBHOOK_EVENT_LABELS[ctx.event] || ctx.event;
  const ts = ctx.timestamp || new Date().toISOString();
  const details = (ctx.details || "").trim();

  return template
    .replace(/\{\{\s*service\s*\}\}/gi, ctx.serviceName)
    .replace(/\{\{\s*slug\s*\}\}/gi, ctx.serviceSlug)
    .replace(/\{\{\s*image\s*\}\}/gi, ctx.serviceImage)
    .replace(/\{\{\s*workspace\s*\}\}/gi, ctx.workspaceName)
    .replace(/\{\{\s*event\s*\}\}/gi, ctx.event)
    .replace(/\{\{\s*eventLabel\s*\}\}/gi, eventLabel)
    .replace(/\{\{\s*details\s*\}\}/gi, details)
    .replace(/\{\{\s*timestamp\s*\}\}/gi, ts)
    .trim();
}

function hexColorToDiscordInt(hex: string): number {
  const clean = (hex || "").replace(/^#/, "");
  const parsed = parseInt(clean, 16);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 0xffffff ? parsed : 0x5865f2;
}

export function buildWebhookPayload(
  webhook: Pick<AppServiceWebhook, "id" | "name" | "discordMode" | "discord">,
  ctx: WebhookDispatchContext
): Record<string, unknown> {
  const timestamp = ctx.timestamp || new Date().toISOString();
  const eventLabel = WEBHOOK_EVENT_LABELS[ctx.event] || ctx.event;
  const fullCtx: WebhookDispatchContext = { ...ctx, timestamp };

  if (webhook.discordMode) {
    const discordCfg = normalizeDiscordWebhookConfig(webhook.discord);
    const renderedTitle = renderTemplate(discordCfg.title, fullCtx).slice(0, 256);
    const renderedDescription = renderTemplate(discordCfg.description, fullCtx).slice(0, 4096);

    const embed: Record<string, unknown> = {
      title: renderedTitle || `${ctx.serviceName} — ${eventLabel}`,
      color: hexColorToDiscordInt(discordCfg.color),
      footer: {
        text: `Starlight Panel • ${ctx.serviceName}`,
      },
      timestamp,
    };

    if (renderedDescription) {
      embed.description = renderedDescription;
    }
    if (discordCfg.imageUrl) {
      embed.image = { url: discordCfg.imageUrl };
    }

    return {
      username: "Starlight Panel",
      embeds: [embed],
    };
  }

  return {
    event: ctx.event,
    eventLabel,
    timestamp,
    webhook: {
      id: webhook.id,
      name: webhook.name,
    },
    workspace: {
      id: ctx.workspaceId,
      name: ctx.workspaceName,
    },
    service: {
      id: ctx.serviceId,
      name: ctx.serviceName,
      slug: ctx.serviceSlug,
      image: ctx.serviceImage,
    },
    details: (ctx.details || "").trim(),
  };
}

const WEBHOOK_TIMEOUT_MS = 10_000;

export async function deliverWebhookToUrls(
  webhook: Pick<AppServiceWebhook, "id" | "name" | "urls" | "discordMode" | "discord">,
  ctx: WebhookDispatchContext
): Promise<WebhookDeliverySummary> {
  const payload = buildWebhookPayload(webhook, ctx);
  const bodyStr = JSON.stringify(payload);

  const results: WebhookUrlDeliveryResult[] = await Promise.all(
    webhook.urls.map(async (url): Promise<WebhookUrlDeliveryResult> => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), WEBHOOK_TIMEOUT_MS);
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "User-Agent": "Starlight-Panel-Webhook/1.0",
            "X-Starlight-Event": ctx.event,
          },
          body: bodyStr,
          signal: controller.signal,
        });
        // Consome corpo pequeno para liberar conexão
        const errText = res.ok ? "" : (await res.text().catch(() => "")).slice(0, 200);
        if (res.ok) {
          return { url, ok: true, status: res.status };
        }
        return {
          url,
          ok: false,
          status: res.status,
          error: errText ? `HTTP ${res.status}: ${errText}` : `HTTP ${res.status}`,
        };
      } catch (err: any) {
        const msg =
          err?.name === "AbortError"
            ? `Timeout após ${WEBHOOK_TIMEOUT_MS / 1000}s`
            : err?.message || "Falha de rede";
        return { url, ok: false, status: null, error: msg };
      } finally {
        clearTimeout(timer);
      }
    })
  );

  const okCount = results.filter((r) => r.ok).length;
  const total = results.length;
  const overallStatus: "success" | "partial" | "error" =
    okCount === total ? "success" : okCount > 0 ? "partial" : "error";

  const detailLines = results.map((r) =>
    r.ok ? `OK (${r.status}) ${r.url}` : `ERRO (${r.error || "falha"}) ${r.url}`
  );
  const summary = `${okCount}/${total} entregues — ${detailLines.join(" | ")}`.slice(0, 1500);

  return { overallStatus, summary, results };
}
