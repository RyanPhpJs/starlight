import React, { useEffect, useRef, useState } from "react";
import { api, isAbortError } from "../lib/api";
import type { ApiEnvelope } from "../pages/workspaces/types";
import type { IdeOpenFileForChat } from "./IdeChatPanel";

export interface IdeAcpAgentPreset {
  id: string;
  name: string;
  command: string;
  description: string;
}

export interface IdeAcpConfig {
  selectedPresetId: string;
  command: string;
  envVars: Record<string, string>;
  autoApproveReadFs: boolean;
}

export interface IdeAcpToolCallItem {
  toolCallId: string;
  title: string;
  kind: string;
  status: string;
  locations?: Array<{ path: string; line?: number }>;
  rawInput?: unknown;
  rawOutput?: unknown;
  contentText?: string;
}

export interface IdeAcpPlanEntry {
  content: string;
  priority: string;
  status: string;
}

export interface IdeAcpPermissionRequestItem {
  requestId: string;
  sessionId: string;
  acpSessionId: string;
  toolCallId: string;
  title: string;
  kind: string;
  rawInput?: unknown;
  options: Array<{
    optionId: string;
    name: string;
    kind: string;
  }>;
  status: "pending" | "resolved" | "cancelled";
  selectedOptionId?: string;
  createdAt: number;
}

export interface IdeAcpMessage {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  thought?: string;
  attachedFiles?: Array<{ relativePath: string; name: string }>;
  toolCalls?: IdeAcpToolCallItem[];
  plan?: IdeAcpPlanEntry[];
  stopReason?: string;
  createdAt: number;
}

export interface IdeAcpSessionRecord {
  id: string;
  acpSessionId?: string;
  title: string;
  agentName?: string;
  agentVersion?: string;
  command: string;
  createdAt: number;
  updatedAt: number;
  messages: IdeAcpMessage[];
}

export interface IdeAcpRuntimeStatus {
  state: "disconnected" | "connecting" | "ready" | "busy" | "error";
  agentName: string | null;
  agentVersion: string | null;
  command: string;
  error: string | null;
  stderrTail: string;
  activeLocalSessionId: string | null;
  pendingPermissions: IdeAcpPermissionRequestItem[];
}

interface IdeAcpPanelProps {
  serviceId: string;
  openTextFiles: IdeOpenFileForChat[];
  activeFilePath: string | null;
  onFilesMutated: (paths: string[]) => void;
  onNotice?: (msg: string) => void;
}

var DEFAULT_ACP_CFG: IdeAcpConfig = {
  selectedPresetId: "antigravity",
  command: "agy acp",
  envVars: {},
  autoApproveReadFs: true,
};

var DEFAULT_ACP_STATUS: IdeAcpRuntimeStatus = {
  state: "disconnected",
  agentName: null,
  agentVersion: null,
  command: "agy acp",
  error: null,
  stderrTail: "",
  activeLocalSessionId: null,
  pendingPermissions: [],
};

function envMapToLines(map: Record<string, string>): string {
  var ks = Object.keys(map || {});
  var lines: string[] = [];
  for (var i = 0; i < ks.length; i++) {
    lines.push(ks[i] + "=" + map[ks[i]]);
  }
  return lines.join("\n");
}

function linesToEnvMap(text: string): Record<string, string> {
  var out: Record<string, string> = {};
  var lines = (text || "").split(/\r?\n/);
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i].trim();
    if (!line || line.charAt(0) === "#") continue;
    var eq = line.indexOf("=");
    if (eq <= 0) continue;
    var k = line.slice(0, eq).trim();
    var v = line.slice(eq + 1).trim();
    if (/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(k)) {
      out[k] = v;
    }
  }
  return out;
}

function acpToolStatusLabel(status: string): string {
  if (status === "pending") return "Pendente";
  if (status === "in_progress") return "Executando...";
  if (status === "completed") return "Concluído";
  if (status === "failed") return "Falhou";
  return status || "Pendente";
}

function acpStateLabel(status: IdeAcpRuntimeStatus): string {
  if (status.state === "ready") {
    return status.agentName ? "Conectado: " + status.agentName : "Conectado";
  }
  if (status.state === "busy") return "Executando...";
  if (status.state === "connecting") return "Conectando...";
  if (status.state === "error") return "Erro";
  return "Desconectado";
}

export function IdeAcpPanel(props: IdeAcpPanelProps) {
  const [presets, setPresets] = useState<IdeAcpAgentPreset[]>([]);
  const [config, setConfig] = useState<IdeAcpConfig>(DEFAULT_ACP_CFG);
  const [configDraft, setConfigDraft] = useState<IdeAcpConfig>(DEFAULT_ACP_CFG);
  const [envDraftText, setEnvDraftText] = useState("");
  const [showSettings, setShowSettings] = useState(false);
  const [savingConfig, setSavingConfig] = useState(false);

  const [status, setStatus] = useState<IdeAcpRuntimeStatus>(DEFAULT_ACP_STATUS);
  const [sessions, setSessions] = useState<IdeAcpSessionRecord[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [loadingInit, setLoadingInit] = useState(true);
  const [renaming, setRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState("");

  const [selectedFileMap, setSelectedFileMap] = useState<Record<string, boolean>>({});
  const [inputText, setInputText] = useState("");
  const [sending, setSending] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [decidingPermId, setDecidingPermId] = useState<string | null>(null);
  const [acpError, setAcpError] = useState<string | null>(null);

  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const onFilesMutatedRef = useRef(props.onFilesMutated);
  onFilesMutatedRef.current = props.onFilesMutated;

  // Carrega config, presets, sessões e status inicial
  useEffect(
    function () {
      var cancelled = false;
      setLoadingInit(true);
      setAcpError(null);

      api
        .get<
          ApiEnvelope<{
            config: IdeAcpConfig;
            presets: IdeAcpAgentPreset[];
            sessions: IdeAcpSessionRecord[];
            status: IdeAcpRuntimeStatus;
          }>
        >("/ide/" + encodeURIComponent(props.serviceId) + "/acp")
        .then(function (res) {
          if (cancelled) return;
          var data = res && res.data ? res.data : null;
          if (data) {
            if (Array.isArray(data.presets)) setPresets(data.presets);
            if (data.config) {
              setConfig(data.config);
              setConfigDraft(data.config);
              setEnvDraftText(envMapToLines(data.config.envVars || {}));
            }
            var list = Array.isArray(data.sessions) ? data.sessions : [];
            setSessions(list);
            setActiveSessionId(list.length > 0 ? list[0].id : null);
            if (data.status) setStatus(data.status);
          }
          setLoadingInit(false);
        })
        .catch(function (err) {
          if (cancelled || isAbortError(err)) return;
          setAcpError(err && err.message ? err.message : "Erro ao carregar módulo ACP.");
          setLoadingInit(false);
        });

      return function () {
        cancelled = true;
      };
    },
    [props.serviceId]
  );

  // WebSocket de streaming em tempo real (/ws/ide/:serviceId/acp)
  useEffect(
    function () {
      var disposed = false;
      var ws: WebSocket | null = null;
      var reconnectTimer: number | null = null;

      function connectWs() {
        if (disposed) return;
        var proto = window.location.protocol === "https:" ? "wss:" : "ws:";
        var url =
          proto +
          "//" +
          window.location.host +
          "/ws/ide/" +
          encodeURIComponent(props.serviceId) +
          "/acp";
        try {
          ws = new WebSocket(url);
        } catch (_e) {
          scheduleReconnect();
          return;
        }

        ws.onmessage = function (ev) {
          if (disposed || typeof ev.data !== "string") return;
          var msg: any;
          try {
            msg = JSON.parse(ev.data);
          } catch (_e) {
            return;
          }
          if (!msg || typeof msg !== "object") return;

          if (msg.status) {
            setStatus(msg.status);
          }

          if (msg.type === "turn_started" && msg.session) {
            var startedSess: IdeAcpSessionRecord = msg.session;
            setSessions(function (prev) {
              var exists = prev.some(function (s) {
                return s.id === startedSess.id;
              });
              if (!exists) return [startedSess].concat(prev);
              return prev.map(function (s) {
                return s.id === startedSess.id ? startedSess : s;
              });
            });
            setActiveSessionId(startedSess.id);
          } else if (msg.type === "session_update" && msg.sessionId && msg.message) {
            var targetSid: string = msg.sessionId;
            var updatedMsg: IdeAcpMessage = msg.message;
            setSessions(function (prev) {
              return prev.map(function (s) {
                if (s.id !== targetSid) return s;
                var found = false;
                var nextMsgs = s.messages.map(function (m) {
                  if (m.id === updatedMsg.id) {
                    found = true;
                    return updatedMsg;
                  }
                  return m;
                });
                if (!found) nextMsgs.push(updatedMsg);
                return { ...s, messages: nextMsgs, updatedAt: Date.now() };
              });
            });
          } else if (msg.type === "turn_completed" && msg.session) {
            var doneSess: IdeAcpSessionRecord = msg.session;
            setSessions(function (prev) {
              return prev.map(function (s) {
                return s.id === doneSess.id ? doneSess : s;
              });
            });
            setSending(false);
          } else if (msg.type === "files_mutated" && Array.isArray(msg.paths)) {
            onFilesMutatedRef.current(msg.paths);
          } else if (msg.type === "error" && typeof msg.message === "string") {
            setAcpError(msg.message);
            setSending(false);
          }
        };

        ws.onclose = function () {
          ws = null;
          if (!disposed) scheduleReconnect();
        };
        ws.onerror = function () {
          // onclose reconecta
        };
      }

      function scheduleReconnect() {
        if (disposed || reconnectTimer !== null) return;
        reconnectTimer = window.setTimeout(function () {
          reconnectTimer = null;
          connectWs();
        }, 2500);
      }

      connectWs();

      return function () {
        disposed = true;
        if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
        if (ws) {
          try {
            ws.close(1000, "Painel ACP fechado");
          } catch (_e) {
            // ignora
          }
        }
      };
    },
    [props.serviceId]
  );

  // Limpa anexos de arquivos fechados
  useEffect(
    function () {
      var openSet: Record<string, boolean> = {};
      for (var i = 0; i < props.openTextFiles.length; i++) {
        openSet[props.openTextFiles[i].relativePath] = true;
      }
      setSelectedFileMap(function (prev) {
        var ks = Object.keys(prev);
        var changed = false;
        var next: Record<string, boolean> = {};
        for (var j = 0; j < ks.length; j++) {
          if (prev[ks[j]] && openSet[ks[j]]) next[ks[j]] = true;
          else if (prev[ks[j]]) changed = true;
        }
        return changed ? next : prev;
      });
    },
    [props.openTextFiles]
  );

  var activeSession: IdeAcpSessionRecord | null = null;
  for (var si = 0; si < sessions.length; si++) {
    if (sessions[si].id === activeSessionId) {
      activeSession = sessions[si];
      break;
    }
  }

  var visibleMessages = activeSession ? activeSession.messages : [];
  var pendingPermissions = status.pendingPermissions || [];

  useEffect(
    function () {
      if (messagesEndRef.current && typeof messagesEndRef.current.scrollIntoView === "function") {
        messagesEndRef.current.scrollIntoView({ behavior: "auto" });
      }
    },
    [activeSessionId, visibleMessages.length, pendingPermissions.length, status.state]
  );

  function handleSelectPreset(presetId: string) {
    var preset = presets.find(function (p) {
      return p.id === presetId;
    });
    setConfigDraft(function (prev) {
      return {
        ...prev,
        selectedPresetId: presetId,
        command: preset && preset.command ? preset.command : prev.command,
      };
    });
  }

  function handleSaveConfig(reconnect: boolean) {
    setSavingConfig(true);
    setAcpError(null);
    var nextCfg: IdeAcpConfig = {
      ...configDraft,
      envVars: linesToEnvMap(envDraftText),
    };
    api
      .put<
        ApiEnvelope<{
          config: IdeAcpConfig;
          sessions: IdeAcpSessionRecord[];
          status: IdeAcpRuntimeStatus;
        }>
      >("/ide/" + encodeURIComponent(props.serviceId) + "/acp", {
        config: nextCfg,
        reconnect: reconnect,
      })
      .then(function (res) {
        var data = res && res.data ? res.data : null;
        if (data) {
          if (data.config) {
            setConfig(data.config);
            setConfigDraft(data.config);
            setEnvDraftText(envMapToLines(data.config.envVars || {}));
          }
          if (Array.isArray(data.sessions)) setSessions(data.sessions);
          if (data.status) setStatus(data.status);
        }
        setShowSettings(false);
        if (props.onNotice) {
          props.onNotice(
            reconnect
              ? "Agente ACP conectado no container."
              : "Configuração do agente ACP salva."
          );
        }
      })
      .catch(function (err) {
        if (!isAbortError(err)) {
          setAcpError(
            err && err.message ? err.message : "Erro ao salvar/conectar agente ACP."
          );
        }
      })
      .then(function () {
        setSavingConfig(false);
      });
  }

  function handleRestartAgent() {
    if (restarting || sending) return;
    setRestarting(true);
    setAcpError(null);
    api
      .post<ApiEnvelope<{ status: IdeAcpRuntimeStatus; sessions: IdeAcpSessionRecord[] }>>(
        "/ide/" + encodeURIComponent(props.serviceId) + "/acp",
        { action: "restart" }
      )
      .then(function (res) {
        var data = res && res.data ? res.data : null;
        if (data) {
          if (data.status) setStatus(data.status);
          if (Array.isArray(data.sessions)) setSessions(data.sessions);
        }
        if (props.onNotice) props.onNotice("Agente ACP iniciado no container.");
      })
      .catch(function (err) {
        if (!isAbortError(err)) {
          setAcpError(err && err.message ? err.message : "Erro ao iniciar agente ACP.");
        }
      })
      .then(function () {
        setRestarting(false);
      });
  }

  function handleStopAgent() {
    api
      .post<ApiEnvelope<{ status: IdeAcpRuntimeStatus }>>(
        "/ide/" + encodeURIComponent(props.serviceId) + "/acp",
        { action: "stop" }
      )
      .then(function (res) {
        if (res && res.data && res.data.status) setStatus(res.data.status);
        setSending(false);
        if (props.onNotice) props.onNotice("Agente ACP encerrado.");
      })
      .catch(function () {
        // ignora
      });
  }

  function handleCreateSession() {
    if (sending) return;
    setAcpError(null);
    setRenaming(false);
    api
      .post<ApiEnvelope<{ session: IdeAcpSessionRecord; sessions: IdeAcpSessionRecord[] }>>(
        "/ide/" + encodeURIComponent(props.serviceId) + "/acp",
        { action: "create" }
      )
      .then(function (res) {
        var data = res && res.data ? res.data : null;
        if (data && data.session) {
          setSessions(Array.isArray(data.sessions) ? data.sessions : [data.session]);
          setActiveSessionId(data.session.id);
        }
      })
      .catch(function (err) {
        if (!isAbortError(err)) {
          setAcpError(err && err.message ? err.message : "Erro ao criar sessão ACP.");
        }
      });
  }

  function handleDeleteSession() {
    if (!activeSession || sending) return;
    var delId = activeSession.id;
    setRenaming(false);
    api
      .delete<ApiEnvelope<{ sessions: IdeAcpSessionRecord[] }>>(
        "/ide/" + encodeURIComponent(props.serviceId) + "/acp",
        { sessionId: delId }
      )
      .then(function (res) {
        var next = res && res.data && Array.isArray(res.data.sessions) ? res.data.sessions : [];
        setSessions(next);
        setActiveSessionId(next.length > 0 ? next[0].id : null);
      })
      .catch(function (err) {
        if (!isAbortError(err)) {
          setAcpError(err && err.message ? err.message : "Erro ao excluir sessão ACP.");
        }
      });
  }

  function handleConfirmRename(e: React.FormEvent) {
    e.preventDefault();
    if (!activeSession) return;
    var trimmed = renameValue.trim();
    if (!trimmed) {
      setRenaming(false);
      return;
    }
    api
      .put<ApiEnvelope<{ sessions: IdeAcpSessionRecord[] }>>(
        "/ide/" + encodeURIComponent(props.serviceId) + "/acp",
        { sessionId: activeSession.id, title: trimmed }
      )
      .then(function (res) {
        if (res && res.data && Array.isArray(res.data.sessions)) {
          setSessions(res.data.sessions);
        }
        setRenaming(false);
      })
      .catch(function (err) {
        if (!isAbortError(err)) {
          setAcpError(err && err.message ? err.message : "Erro ao renomear sessão.");
        }
      });
  }

  function toggleAttachFile(relPath: string) {
    setSelectedFileMap(function (prev) {
      var next: Record<string, boolean> = {};
      var ks = Object.keys(prev);
      for (var i = 0; i < ks.length; i++) next[ks[i]] = prev[ks[i]];
      next[relPath] = !prev[relPath];
      return next;
    });
  }

  function attachAllOpenFiles() {
    var next: Record<string, boolean> = {};
    for (var i = 0; i < props.openTextFiles.length; i++) {
      next[props.openTextFiles[i].relativePath] = true;
    }
    setSelectedFileMap(next);
  }

  function handleSendPrompt() {
    var trimmed = inputText.trim();
    if (!trimmed || sending || status.state === "busy") return;

    var attachedFiles: IdeOpenFileForChat[] = [];
    for (var i = 0; i < props.openTextFiles.length; i++) {
      var f = props.openTextFiles[i];
      if (selectedFileMap[f.relativePath]) attachedFiles.push(f);
    }

    setSending(true);
    setAcpError(null);
    setInputText("");

    api
      .post<
        ApiEnvelope<{
          session: IdeAcpSessionRecord;
          sessions: IdeAcpSessionRecord[];
          status: IdeAcpRuntimeStatus;
        }>
      >("/ide/" + encodeURIComponent(props.serviceId) + "/acp/prompt", {
        sessionId: activeSession ? activeSession.id : undefined,
        message: trimmed,
        attachedFiles: attachedFiles,
      })
      .then(function (res) {
        var data = res && res.data ? res.data : null;
        if (data) {
          if (Array.isArray(data.sessions)) setSessions(data.sessions);
          if (data.session) setActiveSessionId(data.session.id);
          if (data.status) setStatus(data.status);
        }
      })
      .catch(function (err) {
        if (!isAbortError(err)) {
          setInputText(trimmed);
          setAcpError(
            err && err.message ? err.message : "Erro ao enviar prompt ao agente ACP."
          );
        }
      })
      .then(function () {
        setSending(false);
      });
  }

  function handleCancelTurn() {
    api
      .post("/ide/" + encodeURIComponent(props.serviceId) + "/acp/cancel", {
        sessionId: activeSession ? activeSession.id : undefined,
      })
      .catch(function () {
        // ignora
      });
  }

  function handlePermissionDecision(
    requestId: string,
    optionId?: string,
    cancelled?: boolean
  ) {
    if (decidingPermId) return;
    setDecidingPermId(requestId);
    api
      .post<ApiEnvelope<{ ok: true; status: IdeAcpRuntimeStatus }>>(
        "/ide/" + encodeURIComponent(props.serviceId) + "/acp/permission",
        {
          requestId: requestId,
          optionId: optionId,
          cancelled: Boolean(cancelled),
        }
      )
      .then(function (res) {
        if (res && res.data && res.data.status) {
          setStatus(res.data.status);
        }
      })
      .catch(function (err) {
        if (!isAbortError(err)) {
          setAcpError(
            err && err.message ? err.message : "Erro ao enviar resposta de permissão ACP."
          );
        }
      })
      .then(function () {
        setDecidingPermId(null);
      });
  }

  var attachedCount = 0;
  for (var fi = 0; fi < props.openTextFiles.length; fi++) {
    if (selectedFileMap[props.openTextFiles[fi].relativePath]) attachedCount++;
  }

  var isBusy = sending || status.state === "busy";
  var dotClass =
    status.state === "ready" || status.state === "busy"
      ? " is-online"
      : status.state === "error"
        ? " is-offline"
        : "";

  return (
    <div className="ide-chat-root">
      <div className="ide-sidebar-header clearfix">
        <span className="ide-sidebar-title">
          AGENTES (ACP){" "}
          <span className={"ide-chat-dot" + dotClass} title={acpStateLabel(status)}>
            ●
          </span>
        </span>
        <div className="ide-sidebar-actions">
          <button
            type="button"
            className="ide-icon-btn"
            title="Nova sessão ACP"
            disabled={isBusy}
            onClick={handleCreateSession}
          >
            +Novo
          </button>
          <button
            type="button"
            className="ide-icon-btn"
            title="Conectar / Reiniciar agente ACP no container"
            disabled={restarting || isBusy}
            onClick={handleRestartAgent}
          >
            {restarting ? "..." : "↻"}
          </button>
          <button
            type="button"
            className={"ide-icon-btn" + (showSettings ? " is-active" : "")}
            title="Configurar agente ACP (Antigravity, Claude, Gemini, Local)"
            onClick={function () {
              setShowSettings(!showSettings);
            }}
          >
            ⚙
          </button>
        </div>
      </div>

      {/* Seletor de múltiplas sessões ACP */}
      <div className="ide-chat-switcher clearfix">
        {renaming && activeSession ? (
          <form className="ide-chat-rename-form clearfix" onSubmit={handleConfirmRename}>
            <input
              type="text"
              className="ide-panel-input ide-chat-rename-input"
              value={renameValue}
              autoFocus
              onChange={function (e) {
                setRenameValue(e.target.value);
              }}
            />
            <button type="submit" className="ide-icon-btn">
              OK
            </button>
            <button
              type="button"
              className="ide-icon-btn"
              onClick={function () {
                setRenaming(false);
              }}
            >
              ✕
            </button>
          </form>
        ) : (
          <>
            <select
              className="ide-panel-select ide-chat-select"
              value={activeSession ? activeSession.id : ""}
              disabled={sessions.length === 0}
              onChange={function (e) {
                setActiveSessionId(e.target.value || null);
                setAcpError(null);
              }}
            >
              {sessions.length === 0 ? (
                <option value="">Nenhuma sessão ACP</option>
              ) : (
                sessions.map(function (s) {
                  return (
                    <option key={s.id} value={s.id}>
                      {s.title} ({s.messages.length})
                    </option>
                  );
                })
              )}
            </select>
            <div className="ide-chat-switcher-btns">
              {activeSession ? (
                <>
                  <button
                    type="button"
                    className="ide-icon-btn"
                    title="Renomear sessão"
                    onClick={function () {
                      setRenameValue(activeSession!.title);
                      setRenaming(true);
                    }}
                  >
                    ✎
                  </button>
                  <button
                    type="button"
                    className="ide-icon-btn"
                    title="Excluir sessão"
                    disabled={isBusy}
                    onClick={handleDeleteSession}
                  >
                    ✕
                  </button>
                </>
              ) : null}
            </div>
          </>
        )}
      </div>

      {/* Gaveta de configuração do agente ACP */}
      {showSettings ? (
        <div className="ide-chat-settings">
          <div className="ide-setting-group">
            <label className="ide-setting-label">Agente ACP (executa no container)</label>
            <select
              className="ide-panel-select"
              value={configDraft.selectedPresetId}
              onChange={function (e) {
                handleSelectPreset(e.target.value);
              }}
            >
              {presets.map(function (p) {
                return (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                );
              })}
            </select>
          </div>

          <div className="ide-setting-group">
            <label className="ide-setting-label">Comando ACP (stdio no container)</label>
            <input
              type="text"
              className="ide-panel-input"
              value={configDraft.command}
              onChange={function (e) {
                setConfigDraft({ ...configDraft, command: e.target.value });
              }}
              placeholder="Ex: agy acp"
            />
          </div>

          <div className="ide-setting-group">
            <label className="ide-setting-label">
              Variáveis de ambiente (CHAVE=VALOR por linha)
            </label>
            <textarea
              className="ide-chat-textarea"
              rows={3}
              value={envDraftText}
              onChange={function (e) {
                setEnvDraftText(e.target.value);
              }}
              placeholder={"ACP_LLM_BASE_URL=http://127.0.0.1:8080/v1\nANTHROPIC_API_KEY=..."}
            />
          </div>

          <div className="ide-chat-settings-actions clearfix">
            <button
              type="button"
              className="ide-btn ide-btn-danger"
              disabled={status.state === "disconnected"}
              onClick={handleStopAgent}
            >
              Parar
            </button>
            <button
              type="button"
              className="ide-btn ide-btn-primary"
              style={{ float: "right", marginLeft: "4px" }}
              disabled={savingConfig}
              onClick={function () {
                handleSaveConfig(true);
              }}
            >
              {savingConfig ? "Conectando..." : "Salvar e Conectar"}
            </button>
            <button
              type="button"
              className="ide-btn ide-btn-ghost"
              style={{ float: "right" }}
              disabled={savingConfig}
              onClick={function () {
                handleSaveConfig(false);
              }}
            >
              Salvar
            </button>
          </div>
        </div>
      ) : null}

      {/* Área de mensagens + permissões ACP */}
      <div className="ide-chat-messages">
        {acpError ? <div className="ide-modal-error">{acpError}</div> : null}

        {loadingInit ? (
          <div className="ide-panel-hint">Carregando módulo ACP...</div>
        ) : visibleMessages.length === 0 ? (
          <div className="ide-chat-empty">
            <div className="ide-chat-empty-title">Agentes de Código via ACP</div>
            <div className="ide-chat-empty-sub">
              Status: <strong>{acpStateLabel(status)}</strong>
              <br />
              Comando: <code>{config.command}</code>
            </div>
            <div className="ide-chat-empty-hint">
              Compatível com <strong>Antigravity (agy acp)</strong>, Claude Code ACP,
              Gemini CLI, OpenCode, Codex e o agente ACP local embutido. O agente roda
              isolado dentro do container da IDE usando o protocolo oficial{" "}
              <code>Agent Client Protocol (v1)</code>.
            </div>
          </div>
        ) : (
          visibleMessages.map(function (msg) {
            return (
              <div
                key={msg.id}
                className={
                  "ide-chat-msg " +
                  (msg.role === "user" ? "is-user" : "is-assistant")
                }
              >
                <div className="ide-chat-msg-role">
                  {msg.role === "user"
                    ? "Você"
                    : activeSession?.agentName || status.agentName || "Agente ACP"}
                </div>

                {msg.attachedFiles && msg.attachedFiles.length > 0 ? (
                  <div className="ide-chat-msg-files">
                    {msg.attachedFiles.map(function (af) {
                      return (
                        <span
                          key={af.relativePath}
                          className="ide-chat-file-tag"
                          title={af.relativePath}
                        >
                          {af.name}
                        </span>
                      );
                    })}
                  </div>
                ) : null}

                {msg.thought ? (
                  <details className="ide-acp-thought">
                    <summary>Pensamento do agente</summary>
                    <pre className="ide-chat-tool-code">{msg.thought}</pre>
                  </details>
                ) : null}

                {msg.plan && msg.plan.length > 0 ? (
                  <div className="ide-acp-plan">
                    <div className="ide-acp-plan-title">Plano de execução</div>
                    {msg.plan.map(function (entry, idx) {
                      var icon =
                        entry.status === "completed"
                          ? "✓"
                          : entry.status === "in_progress"
                            ? "▸"
                            : "○";
                      return (
                        <div key={idx} className="ide-acp-plan-item">
                          <span className="ide-acp-plan-icon">{icon}</span>{" "}
                          <span>{entry.content}</span>
                        </div>
                      );
                    })}
                  </div>
                ) : null}

                {msg.content ? (
                  <div className="ide-chat-msg-body">{msg.content}</div>
                ) : isBusy &&
                  msg.role === "assistant" &&
                  (!msg.toolCalls || msg.toolCalls.length === 0) ? (
                  <div className="ide-chat-msg-body">Processando no container...</div>
                ) : null}

                {msg.toolCalls && msg.toolCalls.length > 0 ? (
                  <div className="ide-chat-tools-list">
                    {msg.toolCalls.map(function (tc) {
                      var cardCls =
                        tc.status === "completed"
                          ? " is-done"
                          : tc.status === "failed"
                            ? " is-denied"
                            : " is-pending";
                      return (
                        <div key={tc.toolCallId} className={"ide-chat-tool-card" + cardCls}>
                          <div className="ide-chat-tool-head clearfix">
                            <span className="ide-chat-tool-name">{tc.title}</span>
                            <span className="ide-chat-tool-status">
                              {acpToolStatusLabel(tc.status)}
                            </span>
                          </div>
                          {tc.locations && tc.locations.length > 0 ? (
                            <div className="ide-chat-tool-path">
                              {tc.locations.map(function (loc, li) {
                                return (
                                  <code key={li} style={{ marginRight: "6px" }}>
                                    {loc.path}
                                    {loc.line ? ":" + loc.line : ""}
                                  </code>
                                );
                              })}
                            </div>
                          ) : null}
                          {tc.rawInput !== undefined ? (
                            <pre className="ide-chat-tool-code">
                              {typeof tc.rawInput === "string"
                                ? tc.rawInput.slice(0, 400)
                                : JSON.stringify(tc.rawInput, null, 2).slice(0, 400)}
                            </pre>
                          ) : null}
                          {tc.contentText ? (
                            <pre className="ide-chat-tool-output">
                              {tc.contentText.slice(0, 1200)}
                            </pre>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                ) : null}
              </div>
            );
          })
        )}

        {/* Solicitações de permissão ACP pendentes em tempo real */}
        {pendingPermissions.map(function (perm) {
          var isDeciding = decidingPermId === perm.requestId;
          return (
            <div key={perm.requestId} className="ide-chat-tool-card is-pending">
              <div className="ide-chat-tool-head clearfix">
                <span className="ide-chat-tool-name">{perm.title}</span>
                <span className="ide-chat-tool-status">Permissão ACP</span>
              </div>
              {perm.rawInput !== undefined ? (
                <pre className="ide-chat-tool-code">
                  {typeof perm.rawInput === "string"
                    ? perm.rawInput.slice(0, 500)
                    : JSON.stringify(perm.rawInput, null, 2).slice(0, 500)}
                </pre>
              ) : null}
              <div className="ide-chat-perm-box">
                <div className="ide-chat-perm-text">
                  O agente solicita permissão ({perm.kind}):
                </div>
                <div className="ide-chat-perm-actions">
                  {perm.options.map(function (opt) {
                    var isReject = opt.kind.indexOf("reject") !== -1;
                    return (
                      <button
                        key={opt.optionId}
                        type="button"
                        className={
                          "ide-btn " + (isReject ? "ide-btn-danger" : "ide-btn-primary")
                        }
                        style={{ marginBottom: "4px" }}
                        disabled={Boolean(decidingPermId)}
                        onClick={function () {
                          handlePermissionDecision(perm.requestId, opt.optionId, false);
                        }}
                      >
                        {isDeciding ? "..." : opt.name}
                      </button>
                    );
                  })}
                  <button
                    type="button"
                    className="ide-btn ide-btn-ghost"
                    style={{ marginBottom: "4px" }}
                    disabled={Boolean(decidingPermId)}
                    onClick={function () {
                      handlePermissionDecision(perm.requestId, undefined, true);
                    }}
                  >
                    Cancelar
                  </button>
                </div>
              </div>
            </div>
          );
        })}

        <div ref={messagesEndRef} />
      </div>

      {/* Seletor de arquivos abertos + Composer */}
      <div className="ide-chat-composer">
        <div className="ide-chat-attach-bar">
          <div className="ide-chat-attach-head clearfix">
            <span className="ide-chat-attach-label">
              Arquivos abertos ({attachedCount}/{props.openTextFiles.length})
            </span>
            {props.openTextFiles.length > 0 ? (
              <div className="ide-chat-attach-links">
                <button
                  type="button"
                  className="ide-chat-mini-link"
                  onClick={attachAllOpenFiles}
                >
                  Todos
                </button>
                {attachedCount > 0 ? (
                  <button
                    type="button"
                    className="ide-chat-mini-link"
                    onClick={function () {
                      setSelectedFileMap({});
                    }}
                  >
                    Limpar
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>

          {props.openTextFiles.length === 0 ? (
            <div className="ide-chat-attach-empty">
              Abra arquivos no editor para enviar como contexto ACP.
            </div>
          ) : (
            <div className="ide-chat-attach-chips">
              {props.openTextFiles.map(function (f) {
                var selected = Boolean(selectedFileMap[f.relativePath]);
                return (
                  <button
                    key={f.relativePath}
                    type="button"
                    className={
                      "ide-chat-attach-chip" + (selected ? " is-selected" : "")
                    }
                    title={f.relativePath}
                    onClick={function () {
                      toggleAttachFile(f.relativePath);
                    }}
                  >
                    {selected ? "✓ " : "+ "}
                    {f.name}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <textarea
          className="ide-chat-textarea"
          rows={3}
          value={inputText}
          disabled={isBusy}
          placeholder={
            isBusy
              ? "Agente ACP em execução no container..."
              : "Envie uma tarefa para o agente ACP (Enter envia)..."
          }
          onChange={function (e) {
            setInputText(e.target.value);
          }}
          onKeyDown={function (e) {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              handleSendPrompt();
            }
          }}
        />

        <div className="ide-chat-send-row clearfix">
          <span className="ide-chat-send-hint">{acpStateLabel(status)}</span>
          {isBusy ? (
            <button
              type="button"
              className="ide-btn ide-btn-danger"
              style={{ float: "right" }}
              onClick={handleCancelTurn}
            >
              Parar
            </button>
          ) : (
            <button
              type="button"
              className="ide-btn ide-btn-primary"
              style={{ float: "right" }}
              disabled={!inputText.trim()}
              onClick={handleSendPrompt}
            >
              Enviar
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
