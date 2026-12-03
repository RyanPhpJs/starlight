import React, { useState } from "react";
import { api, isAbortError } from "../../../lib/api";
import { renderDiscordInline, renderDiscordMarkdown } from "../../../lib/discordMarkdown";
import { Page } from "../../../lib/page";
import { formatDateTime, type ApiEnvelope } from "../types";
import {
  fetchServiceForModule,
  ServiceModuleHeader,
  type AppServiceDetails,
  type AppServiceWebhook,
  type WebhookEventType,
} from "./types";

interface WebhookEventOption {
  value: WebhookEventType;
  label: string;
}

var WEBHOOK_EVENT_OPTIONS: WebhookEventOption[] = [
  { value: "service.start", label: "Iniciar serviço" },
  { value: "service.stop", label: "Parar serviço" },
  { value: "service.restart", label: "Reiniciar / Recriar" },
  { value: "service.update", label: "Alterar configurações" },
  { value: "service.git", label: "Ações Git" },
  { value: "service.cron", label: "Execução de Cron" },
  { value: "service.backup", label: "Backup concluído" },
];

var ALL_DEFAULT_EVENTS: WebhookEventType[] = WEBHOOK_EVENT_OPTIONS.map(function (o) {
  return o.value;
});

var DEFAULT_DISCORD_TITLE = "{{service}} — {{eventLabel}}";
var DEFAULT_DISCORD_DESC =
  "Evento **{{eventLabel}}** no serviço **{{service}}** (workspace `{{workspace}}`).\n{{details}}";

interface WebhookDeliveryResponse {
  webhook: AppServiceWebhook;
  delivery: {
    overallStatus: "success" | "partial" | "error";
    summary: string;
    results: Array<{
      url: string;
      ok: boolean;
      status: number | null;
      error?: string;
    }>;
  };
}

interface WebhookModuleViewProps {
  workspaceId: string;
  serviceId: string;
  initialService: AppServiceDetails | null;
  initialError: string | null;
}

function parseUrlsText(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map(function (line) {
      return line.trim();
    })
    .filter(function (line) {
      return line.length > 0;
    });
}

function renderPreviewText(
  template: string,
  serviceName: string,
  workspaceName: string
): string {
  return (template || "")
    .replace(/\{\{\s*service\s*\}\}/gi, serviceName || "meu-servico")
    .replace(/\{\{\s*workspace\s*\}\}/gi, workspaceName || "workspace")
    .replace(/\{\{\s*event\s*\}\}/gi, "service.start")
    .replace(/\{\{\s*eventLabel\s*\}\}/gi, "Serviço iniciado")
    .replace(/\{\{\s*details\s*\}\}/gi, 'Serviço "' + (serviceName || "meu-servico") + '" iniciado.')
    .replace(/\{\{\s*timestamp\s*\}\}/gi, new Date().toISOString());
}

function isSafePreviewImageUrl(raw: string): boolean {
  var trimmed = (raw || "").trim();
  return /^https?:\/\/.+/i.test(trimmed);
}

function WebhookModuleView(props: WebhookModuleViewProps) {
  const [webhooks, setWebhooks] = useState<AppServiceWebhook[]>(
    props.initialService && Array.isArray(props.initialService.webhooks)
      ? props.initialService.webhooks
      : []
  );

  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [urlsText, setUrlsText] = useState("");
  const [events, setEvents] = useState<WebhookEventType[]>(ALL_DEFAULT_EVENTS);
  const [discordMode, setDiscordMode] = useState<boolean>(false);
  const [discordTitle, setDiscordTitle] = useState(DEFAULT_DISCORD_TITLE);
  const [discordDescription, setDiscordDescription] = useState(DEFAULT_DISCORD_DESC);
  const [discordImageUrl, setDiscordImageUrl] = useState("");
  const [discordColor, setDiscordColor] = useState("#5865F2");

  const [busy, setBusy] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(props.initialError);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);

  if (!props.initialService) {
    return (
      <div className="alert-error" role="alert">
        {error || "Serviço não encontrado."}
      </div>
    );
  }

  var service = props.initialService;
  var apiBase =
    "/workspaces/" + props.workspaceId + "/services/" + props.serviceId + "/webhooks";

  var parsedUrls = parseUrlsText(urlsText);

  function resetForm() {
    setEditingId(null);
    setName("");
    setUrlsText("");
    setEvents(ALL_DEFAULT_EVENTS);
    setDiscordMode(false);
    setDiscordTitle(DEFAULT_DISCORD_TITLE);
    setDiscordDescription(DEFAULT_DISCORD_DESC);
    setDiscordImageUrl("");
    setDiscordColor("#5865F2");
  }

  function startEdit(wh: AppServiceWebhook) {
    setEditingId(wh.id);
    setName(wh.name);
    setUrlsText((wh.urls || []).join("\n"));
    setEvents(Array.isArray(wh.events) && wh.events.length > 0 ? wh.events : ALL_DEFAULT_EVENTS);
    setDiscordMode(Boolean(wh.discordMode));
    setDiscordTitle(
      wh.discord && wh.discord.title ? wh.discord.title : DEFAULT_DISCORD_TITLE
    );
    setDiscordDescription(
      wh.discord && typeof wh.discord.description === "string"
        ? wh.discord.description
        : DEFAULT_DISCORD_DESC
    );
    setDiscordImageUrl(wh.discord && wh.discord.imageUrl ? wh.discord.imageUrl : "");
    setDiscordColor(wh.discord && wh.discord.color ? wh.discord.color : "#5865F2");
    setError(null);
    setInfoMsg(null);
  }

  function toggleEvent(ev: WebhookEventType) {
    setEvents(function (prev) {
      if (prev.indexOf(ev) !== -1) {
        return prev.filter(function (item) {
          return item !== ev;
        });
      }
      return prev.concat([ev]);
    });
  }

  function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    var urls = parseUrlsText(urlsText);
    if (!name.trim()) {
      setError("Informe um nome para o webhook.");
      return;
    }
    if (urls.length === 0) {
      setError("Informe ao menos uma URL HTTP(S) de destino (uma por linha).");
      return;
    }
    if (events.length === 0) {
      setError("Selecione ao menos um evento para disparar o webhook.");
      return;
    }

    setBusy(true);
    setError(null);
    setInfoMsg(null);

    var payload = {
      name: name.trim(),
      urls: urls,
      events: events,
      discordMode: discordMode,
      discord: {
        title: discordTitle.trim() || DEFAULT_DISCORD_TITLE,
        description: discordDescription.trim(),
        imageUrl: discordImageUrl.trim(),
        color: discordColor.trim() || "#5865F2",
      },
    };

    var reqPromise = editingId
      ? api.put<ApiEnvelope<AppServiceWebhook>>(apiBase, {
          webhookId: editingId,
          name: payload.name,
          urls: payload.urls,
          events: payload.events,
          discordMode: payload.discordMode,
          discord: payload.discord,
        })
      : api.post<ApiEnvelope<AppServiceWebhook>>(apiBase, {
          name: payload.name,
          urls: payload.urls,
          enabled: true,
          events: payload.events,
          discordMode: payload.discordMode,
          discord: payload.discord,
        });

    reqPromise
      .then(function (res) {
        if (res && res.data) {
          var saved = res.data;
          if (editingId) {
            setWebhooks(function (prev) {
              return prev.map(function (item) {
                return item.id === saved.id ? saved : item;
              });
            });
            setInfoMsg('Webhook "' + saved.name + '" atualizado com sucesso.');
          } else {
            setWebhooks(function (prev) {
              return [saved].concat(prev);
            });
            setInfoMsg('Webhook "' + saved.name + '" criado com sucesso.');
          }
          resetForm();
        }
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao salvar webhook.");
      })
      .then(function () {
        setBusy(false);
      });
  }

  function handleToggle(wh: AppServiceWebhook) {
    setBusy(true);
    setError(null);
    setInfoMsg(null);
    api
      .put<ApiEnvelope<AppServiceWebhook>>(apiBase, {
        webhookId: wh.id,
        enabled: !wh.enabled,
      })
      .then(function (res) {
        if (res && res.data) {
          var updated = res.data;
          setWebhooks(function (prev) {
            return prev.map(function (item) {
              return item.id === updated.id ? updated : item;
            });
          });
        }
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao alternar status do webhook.");
      })
      .then(function () {
        setBusy(false);
      });
  }

  function handleTest(wh: AppServiceWebhook) {
    setTestingId(wh.id);
    setError(null);
    setInfoMsg(null);
    api
      .post<ApiEnvelope<WebhookDeliveryResponse>>(apiBase + "/test", {
        webhookId: wh.id,
      })
      .then(function (res) {
        if (res && res.data) {
          var updated = res.data.webhook;
          var delivery = res.data.delivery;
          setWebhooks(function (prev) {
            return prev.map(function (item) {
              return item.id === updated.id ? updated : item;
            });
          });
          if (delivery.overallStatus === "error") {
            setError('Falha ao enviar "' + wh.name + '": ' + delivery.summary);
          } else {
            setInfoMsg('Notificação enviada para "' + wh.name + '": ' + delivery.summary);
          }
        }
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao testar webhook.");
      })
      .then(function () {
        setTestingId(null);
      });
  }

  function handleDelete(wh: AppServiceWebhook) {
    if (!window.confirm('Remover o webhook "' + wh.name + '"?')) return;
    setBusy(true);
    setError(null);
    setInfoMsg(null);
    api
      .delete<ApiEnvelope<{ id: string; deleted: true }>>(apiBase, {
        webhookId: wh.id,
      })
      .then(function () {
        setWebhooks(function (prev) {
          return prev.filter(function (item) {
            return item.id !== wh.id;
          });
        });
        if (editingId === wh.id) {
          resetForm();
        }
        setInfoMsg('Webhook "' + wh.name + '" removido.');
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao remover webhook.");
      })
      .then(function () {
        setBusy(false);
      });
  }

  var previewTitle = renderPreviewText(
    discordTitle || DEFAULT_DISCORD_TITLE,
    service.name,
    service.workspaceName
  );
  var previewDesc = renderPreviewText(
    discordDescription,
    service.name,
    service.workspaceName
  );
  var previewBorderColor = /^#[0-9a-fA-F]{6}$/.test(discordColor)
    ? discordColor
    : "#5865F2";

  return (
    <div>
      <ServiceModuleHeader
        workspaceId={props.workspaceId}
        serviceId={props.serviceId}
        serviceName={service.name}
        moduleTitle="Webhook"
        moduleSubtitle="Dispare notificações HTTP para múltiplas URLs e envie embeds personalizados para o Discord."
        activeSlug="webhooks"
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

      <div className="panel-card">
        <div className="module-header clearfix">
          <div className="dbm-head-left">
            <h2 className="module-title">
              {editingId ? "Editar Webhook" : "Novo Webhook"}
            </h2>
            <p className="module-desc">
              Todas as URLs listadas recebem a notificação em paralelo sempre que um dos eventos
              marcados ocorrer (ou ao clicar em Testar).
            </p>
          </div>
          {editingId ? (
            <div className="dbm-toolbar-right">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={busy}
                onClick={resetForm}
              >
                Cancelar Edição
              </button>
            </div>
          ) : null}
        </div>

        <form onSubmit={handleSubmit}>
          <div className="form-group">
            <label className="form-label" htmlFor="wh-name">
              Nome do Webhook
            </label>
            <input
              id="wh-name"
              type="text"
              className="form-input"
              placeholder="Ex.: Alertas Discord Produção"
              value={name}
              onChange={function (e) {
                setName(e.target.value);
              }}
              disabled={busy}
            />
          </div>

          <div className="form-group">
            <label className="form-label" htmlFor="wh-urls">
              URLs de Destino ({parsedUrls.length}{" "}
              {parsedUrls.length === 1 ? "URL" : "URLs"}) — uma URL por linha
            </label>
            <textarea
              id="wh-urls"
              className="form-input wh-urls-textarea"
              rows={4}
              placeholder={
                "https://discord.com/api/webhooks/123456/abcdef...\nhttps://meu-sistema.com/api/notify"
              }
              value={urlsText}
              onChange={function (e) {
                setUrlsText(e.target.value);
              }}
              disabled={busy}
            />
            <p className="form-hint">
              Adicione quantas URLs precisar (até 25 por webhook). Cada evento dispara um{" "}
              <code>POST application/json</code> para todas as URLs listadas.
            </p>
          </div>

          <div className="form-group">
            <label className="form-label">Eventos que disparam este Webhook</label>
            <div className="wh-events-box">
              {WEBHOOK_EVENT_OPTIONS.map(function (opt) {
                var checked = events.indexOf(opt.value) !== -1;
                return (
                  <label key={opt.value} className="wh-event-chip">
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={busy}
                      onChange={function () {
                        toggleEvent(opt.value);
                      }}
                    />{" "}
                    <span>{opt.label}</span>
                  </label>
                );
              })}
            </div>
          </div>

          <div className="wh-discord-toggle-box">
            <label className="wh-checkbox-label">
              <input
                type="checkbox"
                checked={discordMode}
                disabled={busy}
                onChange={function (e) {
                  setDiscordMode(e.target.checked);
                }}
              />{" "}
              <strong>Integração Discord (enviar no formato de mensagem Embed do Discord)</strong>
            </label>
            <p className="form-hint">
              Ative esta opção para enviar o payload compatível com Discord Webhooks (
              <code>embeds</code> com título, descrição e imagem personalizada).
            </p>
          </div>

          {discordMode ? (
            <div className="wh-discord-editor">
              <h3 className="dbm-editor-title">Editor de Mensagem Discord</h3>
              <p className="form-hint">
                Variáveis disponíveis: <code>{"{{service}}"}</code>,{" "}
                <code>{"{{workspace}}"}</code>, <code>{"{{event}}"}</code>,{" "}
                <code>{"{{eventLabel}}"}</code>, <code>{"{{details}}"}</code>,{" "}
                <code>{"{{timestamp}}"}</code>.
              </p>

              <div className="row clearfix">
                <div className="col-2">
                  <div className="form-group">
                    <label className="form-label" htmlFor="wh-discord-title">
                      Title (Título do Embed)
                    </label>
                    <input
                      id="wh-discord-title"
                      type="text"
                      className="form-input"
                      placeholder="{{service}} — {{eventLabel}}"
                      value={discordTitle}
                      onChange={function (e) {
                        setDiscordTitle(e.target.value);
                      }}
                      disabled={busy}
                    />
                  </div>
                </div>
                <div className="col-2">
                  <div className="form-group">
                    <label className="form-label" htmlFor="wh-discord-image">
                      URL Image (Imagem do Embed)
                    </label>
                    <input
                      id="wh-discord-image"
                      type="url"
                      className="form-input"
                      placeholder="https://exemplo.com/banner.png (opcional)"
                      value={discordImageUrl}
                      onChange={function (e) {
                        setDiscordImageUrl(e.target.value);
                      }}
                      disabled={busy}
                    />
                  </div>
                </div>
              </div>

              <div className="form-group">
                <label className="form-label" htmlFor="wh-discord-desc">
                  Description (Descrição do Embed — aceita Markdown do Discord)
                </label>
                <textarea
                  id="wh-discord-desc"
                  className="form-input"
                  rows={4}
                  placeholder="Descreva a notificação enviada ao Discord..."
                  value={discordDescription}
                  onChange={function (e) {
                    setDiscordDescription(e.target.value);
                  }}
                  disabled={busy}
                />
              </div>

              <div className="form-group">
                <label className="form-label" htmlFor="wh-discord-color">
                  Cor lateral do Embed (Hex)
                </label>
                <div className="wh-color-row">
                  <input
                    id="wh-discord-color"
                    type="color"
                    className="wh-color-picker"
                    value={previewBorderColor}
                    onChange={function (e) {
                      setDiscordColor(e.target.value.toUpperCase());
                    }}
                    disabled={busy}
                  />
                  <input
                    type="text"
                    className="form-input wh-color-input"
                    value={discordColor}
                    onChange={function (e) {
                      setDiscordColor(e.target.value);
                    }}
                    maxLength={7}
                    disabled={busy}
                  />
                </div>
              </div>

              {/* Pré-visualização ao vivo estilo Discord */}
              <div className="wh-discord-preview-wrap">
                <span className="wh-discord-preview-label">Pré-visualização no Discord</span>
                <div className="wh-discord-preview-msg">
                  <div className="wh-discord-preview-author">
                    <strong>Starlight Panel</strong>{" "}
                    <span className="wh-discord-bot-tag">APP</span>
                  </div>
                  <div
                    className="wh-discord-embed"
                    style={{ borderLeftColor: previewBorderColor }}
                  >
                    <div className="wh-discord-embed-title">
                      {previewTitle
                        ? renderDiscordInline(previewTitle, "dc-title")
                        : "(Sem título)"}
                    </div>
                    {previewDesc ? (
                      <div className="wh-discord-embed-desc">
                        {renderDiscordMarkdown(previewDesc)}
                      </div>
                    ) : null}
                    {isSafePreviewImageUrl(discordImageUrl) ? (
                      <div className="wh-discord-embed-img-wrap">
                        <img
                          src={discordImageUrl.trim()}
                          alt="Preview do embed Discord"
                          className="wh-discord-embed-img"
                        />
                      </div>
                    ) : null}
                    <div className="wh-discord-embed-footer">
                      Starlight Panel • {service.name}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          ) : null}

          <div className="ws-actions-inline">
            <button type="submit" className="btn btn-primary" disabled={busy}>
              {busy
                ? "Salvando..."
                : editingId
                  ? "Salvar Alterações"
                  : "Criar Webhook"}
            </button>
          </div>
        </form>
      </div>

      <div className="panel-card">
        <div className="module-header clearfix">
          <h2 className="module-title">
            Webhooks Configurados ({webhooks.length})
          </h2>
        </div>

        {webhooks.length === 0 ? (
          <p className="module-desc">
            Nenhum webhook configurado para este serviço ainda. Crie um acima para receber
            notificações automáticas ou no Discord.
          </p>
        ) : (
          <div className="wh-list">
            {webhooks.map(function (wh) {
              var isTesting = testingId === wh.id;
              return (
                <div key={wh.id} className="wh-item-card">
                  <div className="wh-item-head clearfix">
                    <div className="wh-item-title-wrap">
                      <strong>{wh.name}</strong>{" "}
                      <span
                        className={
                          wh.enabled
                            ? "live-badge live-badge-online"
                            : "live-badge live-badge-warn"
                        }
                      >
                        {wh.enabled ? "Ativo" : "Pausado"}
                      </span>{" "}
                      {wh.discordMode ? (
                        <span className="wh-badge-discord">Discord Embed</span>
                      ) : (
                        <span className="wh-badge-json">JSON Padrão</span>
                      )}
                    </div>
                    <div className="wh-item-actions ws-actions-inline">
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={busy || isTesting}
                        onClick={function () {
                          handleTest(wh);
                        }}
                      >
                        {isTesting ? "Enviando..." : "Testar / Enviar"}
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={busy}
                        onClick={function () {
                          startEdit(wh);
                        }}
                      >
                        Editar
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={busy}
                        onClick={function () {
                          handleToggle(wh);
                        }}
                      >
                        {wh.enabled ? "Pausar" : "Ativar"}
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger-outline btn-sm"
                        disabled={busy}
                        onClick={function () {
                          handleDelete(wh);
                        }}
                      >
                        Remover
                      </button>
                    </div>
                  </div>

                  <div className="wh-item-meta">
                    <div>
                      <strong>URLs ({wh.urls.length}):</strong>
                      <ul className="wh-url-list">
                        {wh.urls.map(function (u, idx) {
                          return (
                            <li key={idx}>
                              <code>{u}</code>
                            </li>
                          );
                        })}
                      </ul>
                    </div>

                    {wh.discordMode && wh.discord ? (
                      <div className="wh-discord-summary">
                        <span>
                          <strong>Title:</strong> <code>{wh.discord.title}</code>
                        </span>
                        {wh.discord.imageUrl ? (
                          <span>
                            {" "}
                            • <strong>Image:</strong> <code>{wh.discord.imageUrl}</code>
                          </span>
                        ) : null}
                      </div>
                    ) : null}

                    <div className="wh-last-status">
                      <strong>Último envio:</strong>{" "}
                      {wh.lastSentAt ? formatDateTime(wh.lastSentAt) : "Nunca enviado"}{" "}
                      {wh.lastStatus !== "never" ? (
                        <span
                          className={
                            wh.lastStatus === "success"
                              ? "live-badge live-badge-online"
                              : wh.lastStatus === "partial"
                                ? "live-badge live-badge-warn"
                                : "live-badge live-badge-offline"
                          }
                        >
                          {wh.lastStatus === "success"
                            ? "Entregue"
                            : wh.lastStatus === "partial"
                              ? "Parcial"
                              : "Falhou"}
                        </span>
                      ) : null}
                      {wh.lastResult ? (
                        <div className="wh-last-result">
                          <code>{wh.lastResult}</code>
                        </div>
                      ) : null}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

export default (
  <Page
    url="/workspaces/:id/services/:serviceId/webhooks"
    route={async (params) => {
      var loaded = await fetchServiceForModule(params.id, params.serviceId);
      return function ServiceWebhooksPage() {
        return (
          <WebhookModuleView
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
