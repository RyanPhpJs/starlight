import React, { useEffect, useRef, useState } from "react";
import { api, isAbortError } from "../lib/api";
import type { ApiEnvelope } from "../pages/workspaces/types";

export type IdeChatToolName =
  | "list_files"
  | "read_file"
  | "search_files"
  | "write_file"
  | "edit_file"
  | "delete_file"
  | "run_command";

export type IdeChatToolStatus =
  | "pending_approval"
  | "running"
  | "completed"
  | "denied"
  | "error";

export interface IdeChatToolCall {
  id: string;
  name: IdeChatToolName;
  arguments: Record<string, any>;
  requiresPermission: boolean;
  status: IdeChatToolStatus;
  result?: string;
  error?: string;
  executedAt?: number;
}

export interface IdeChatMessage {
  id: string;
  role: "user" | "assistant" | "tool";
  content: string;
  attachedFiles?: Array<{ relativePath: string; name: string }>;
  toolCalls?: IdeChatToolCall[];
  toolCallId?: string;
  toolName?: IdeChatToolName;
  createdAt: number;
}

export interface IdeChatSession {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messages: IdeChatMessage[];
}

export interface IdeLlmConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  temperature: number;
  maxTokens: number;
  systemPrompt: string;
  requirePermissionForRead: boolean;
}

export interface IdeOpenFileForChat {
  relativePath: string;
  name: string;
  content: string;
}

interface IdeChatPanelProps {
  serviceId: string;
  openTextFiles: IdeOpenFileForChat[];
  activeFilePath: string | null;
  onFilesMutated: (paths: string[]) => void;
  onOpenFilePath?: (relativePath: string) => void;
  onNotice?: (msg: string) => void;
}

var DEFAULT_LLM_CFG: IdeLlmConfig = {
  baseUrl: "http://127.0.0.1:8080/v1",
  apiKey: "",
  model: "",
  temperature: 0.3,
  maxTokens: 1024,
  systemPrompt: "",
  requirePermissionForRead: false,
};

function toolLabel(name: IdeChatToolName): string {
  var map: Record<IdeChatToolName, string> = {
    list_files: "Listar arquivos",
    read_file: "Ler arquivo",
    search_files: "Pesquisar arquivos",
    write_file: "Escrever arquivo",
    edit_file: "Editar arquivo",
    delete_file: "Excluir arquivo",
    run_command: "Executar comando",
  };
  return map[name] || name;
}

function toolStatusLabel(status: IdeChatToolStatus): string {
  if (status === "pending_approval") return "Aguardando permissão";
  if (status === "running") return "Executando...";
  if (status === "completed") return "Executado";
  if (status === "denied") return "Negado";
  return "Erro";
}

export function IdeChatPanel(props: IdeChatPanelProps) {
  const [config, setConfig] = useState<IdeLlmConfig>(DEFAULT_LLM_CFG);
  const [configDraft, setConfigDraft] = useState<IdeLlmConfig>(DEFAULT_LLM_CFG);
  const [showSettings, setShowSettings] = useState(false);
  const [savingConfig, setSavingConfig] = useState(false);

  const [probing, setProbing] = useState(false);
  const [probeOnline, setProbeOnline] = useState<boolean | null>(null);
  const [availableModels, setAvailableModels] = useState<string[]>([]);
  const [probeError, setProbeError] = useState<string | null>(null);

  const [chats, setChats] = useState<IdeChatSession[]>([]);
  const [activeChatId, setActiveChatId] = useState<string | null>(null);
  const [loadingInit, setLoadingInit] = useState(true);
  const [renamingChat, setRenamingChat] = useState(false);
  const [renameValue, setRenameValue] = useState("");

  const [selectedFileMap, setSelectedFileMap] = useState<Record<string, boolean>>({});
  const [inputText, setInputText] = useState("");
  const [sending, setSending] = useState(false);
  const [decidingToolId, setDecidingToolId] = useState<string | null>(null);
  const [chatError, setChatError] = useState<string | null>(null);
  const [lastUsedModel, setLastUsedModel] = useState<string>("");

  const messagesEndRef = useRef<HTMLDivElement | null>(null);

  // Carrega chats e config ao montar ou trocar de serviço
  useEffect(
    function () {
      var cancelled = false;
      setLoadingInit(true);
      setChatError(null);
      api
        .get<
          ApiEnvelope<{
            config: IdeLlmConfig;
            chats: IdeChatSession[];
            probe?: { online: boolean; models: string[]; error: string | null };
          }>
        >("/ide/" + encodeURIComponent(props.serviceId) + "/chat", {
          params: { probe: "1" },
        })
        .then(function (res) {
          if (cancelled) return;
          var data = res && res.data ? res.data : null;
          if (data) {
            if (data.config) {
              setConfig(data.config);
              setConfigDraft(data.config);
            }
            var loadedChats = Array.isArray(data.chats) ? data.chats : [];
            setChats(loadedChats);
            setActiveChatId(loadedChats.length > 0 ? loadedChats[0].id : null);
            if (data.probe) {
              setProbeOnline(Boolean(data.probe.online));
              setAvailableModels(Array.isArray(data.probe.models) ? data.probe.models : []);
              setProbeError(data.probe.error || null);
            }
          }
          setLoadingInit(false);
        })
        .catch(function (err) {
          if (cancelled || isAbortError(err)) return;
          setChatError(err && err.message ? err.message : "Erro ao carregar chats LLM.");
          setLoadingInit(false);
        });

      return function () {
        cancelled = true;
      };
    },
    [props.serviceId]
  );

  var activeChat: IdeChatSession | null = null;
  for (var ci = 0; ci < chats.length; ci++) {
    if (chats[ci].id === activeChatId) {
      activeChat = chats[ci];
      break;
    }
  }

  var visibleMessages = activeChat
    ? activeChat.messages.filter(function (m) {
        return m.role === "user" || m.role === "assistant";
      })
    : [];

  // Auto-scroll para a última mensagem
  useEffect(
    function () {
      if (messagesEndRef.current && typeof messagesEndRef.current.scrollIntoView === "function") {
        messagesEndRef.current.scrollIntoView({ behavior: "auto" });
      }
    },
    [activeChatId, visibleMessages.length, sending, decidingToolId]
  );

  // Remove da seleção arquivos que foram fechados no editor
  useEffect(
    function () {
      var openSet: Record<string, boolean> = {};
      for (var i = 0; i < props.openTextFiles.length; i++) {
        openSet[props.openTextFiles[i].relativePath] = true;
      }
      setSelectedFileMap(function (prev) {
        var keys = Object.keys(prev);
        var changed = false;
        var next: Record<string, boolean> = {};
        for (var j = 0; j < keys.length; j++) {
          if (prev[keys[j]] && openSet[keys[j]]) {
            next[keys[j]] = true;
          } else if (prev[keys[j]]) {
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    },
    [props.openTextFiles]
  );

  function handleProbeModels(customBaseUrl?: string) {
    setProbing(true);
    setProbeError(null);
    var urlToProbe = customBaseUrl !== undefined ? customBaseUrl : configDraft.baseUrl;
    api
      .get<
        ApiEnvelope<{
          probe?: { online: boolean; models: string[]; error: string | null };
        }>
      >("/ide/" + encodeURIComponent(props.serviceId) + "/chat", {
        params: { probe: "1", baseUrl: urlToProbe },
      })
      .then(function (res) {
        var probe = res && res.data ? res.data.probe : null;
        if (probe) {
          setProbeOnline(Boolean(probe.online));
          setAvailableModels(Array.isArray(probe.models) ? probe.models : []);
          setProbeError(probe.error || null);
          if (probe.online && probe.models.length > 0 && !configDraft.model) {
            var firstModel = probe.models[0];
            setConfigDraft(function (prev) {
              return { ...prev, model: firstModel };
            });
          }
        }
      })
      .catch(function (err) {
        if (!isAbortError(err)) {
          setProbeOnline(false);
          setProbeError(err && err.message ? err.message : "Erro ao testar endpoint LLM.");
        }
      })
      .then(function () {
        setProbing(false);
      });
  }

  function handleSaveConfig(e: React.FormEvent) {
    e.preventDefault();
    setSavingConfig(true);
    setChatError(null);
    api
      .put<ApiEnvelope<{ config: IdeLlmConfig }>>(
        "/ide/" + encodeURIComponent(props.serviceId) + "/chat",
        { config: configDraft }
      )
      .then(function (res) {
        var saved = res && res.data && res.data.config ? res.data.config : configDraft;
        setConfig(saved);
        setConfigDraft(saved);
        setShowSettings(false);
        if (props.onNotice) props.onNotice("Configuração do LLM salva.");
        handleProbeModels(saved.baseUrl);
      })
      .catch(function (err) {
        if (!isAbortError(err)) {
          setChatError(err && err.message ? err.message : "Erro ao salvar config LLM.");
        }
      })
      .then(function () {
        setSavingConfig(false);
      });
  }

  function handleCreateChat() {
    if (sending) return;
    setChatError(null);
    setRenamingChat(false);
    api
      .post<ApiEnvelope<{ chat: IdeChatSession; chats: IdeChatSession[] }>>(
        "/ide/" + encodeURIComponent(props.serviceId) + "/chat",
        {}
      )
      .then(function (res) {
        var data = res && res.data ? res.data : null;
        if (data && data.chat) {
          setChats(Array.isArray(data.chats) ? data.chats : [data.chat]);
          setActiveChatId(data.chat.id);
        }
      })
      .catch(function (err) {
        if (!isAbortError(err)) {
          setChatError(err && err.message ? err.message : "Erro ao criar novo bate-papo.");
        }
      });
  }

  function handleDeleteActiveChat() {
    if (!activeChat || sending) return;
    var deletingId = activeChat.id;
    setChatError(null);
    setRenamingChat(false);
    api
      .delete<ApiEnvelope<{ chats: IdeChatSession[] }>>(
        "/ide/" + encodeURIComponent(props.serviceId) + "/chat",
        { chatId: deletingId }
      )
      .then(function (res) {
        var nextList = res && res.data && Array.isArray(res.data.chats) ? res.data.chats : [];
        setChats(nextList);
        setActiveChatId(nextList.length > 0 ? nextList[0].id : null);
      })
      .catch(function (err) {
        if (!isAbortError(err)) {
          setChatError(err && err.message ? err.message : "Erro ao excluir bate-papo.");
        }
      });
  }

  function handleConfirmRename(e: React.FormEvent) {
    e.preventDefault();
    if (!activeChat) return;
    var trimmed = renameValue.trim();
    if (!trimmed) {
      setRenamingChat(false);
      return;
    }
    api
      .put<ApiEnvelope<{ chat: IdeChatSession; chats: IdeChatSession[] }>>(
        "/ide/" + encodeURIComponent(props.serviceId) + "/chat",
        { chatId: activeChat.id, title: trimmed }
      )
      .then(function (res) {
        if (res && res.data && Array.isArray(res.data.chats)) {
          setChats(res.data.chats);
        }
        setRenamingChat(false);
      })
      .catch(function (err) {
        if (!isAbortError(err)) {
          setChatError(err && err.message ? err.message : "Erro ao renomear bate-papo.");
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

  function clearAttachedFiles() {
    setSelectedFileMap({});
  }

  function handleSendMessage() {
    var trimmed = inputText.trim();
    if (!trimmed || sending || decidingToolId) return;

    var attachedFiles: IdeOpenFileForChat[] = [];
    for (var i = 0; i < props.openTextFiles.length; i++) {
      var f = props.openTextFiles[i];
      if (selectedFileMap[f.relativePath]) {
        attachedFiles.push(f);
      }
    }

    setSending(true);
    setChatError(null);
    setInputText("");

    api
      .post<
        ApiEnvelope<{
          chat: IdeChatSession;
          chats: IdeChatSession[];
          pendingApproval: boolean;
          mutatedFiles: string[];
          usedModel: string;
        }>
      >("/ide/" + encodeURIComponent(props.serviceId) + "/chat/send", {
        chatId: activeChat ? activeChat.id : undefined,
        message: trimmed,
        attachedFiles: attachedFiles,
      })
      .then(function (res) {
        var data = res && res.data ? res.data : null;
        if (data) {
          if (Array.isArray(data.chats)) setChats(data.chats);
          if (data.chat) setActiveChatId(data.chat.id);
          if (data.usedModel) setLastUsedModel(data.usedModel);
          if (Array.isArray(data.mutatedFiles) && data.mutatedFiles.length > 0) {
            props.onFilesMutated(data.mutatedFiles);
          }
          setProbeOnline(true);
        }
      })
      .catch(function (err) {
        if (!isAbortError(err)) {
          setInputText(trimmed);
          setChatError(err && err.message ? err.message : "Erro ao enviar mensagem ao LLM.");
        }
      })
      .then(function () {
        setSending(false);
      });
  }

  function handleToolDecision(messageId: string, toolCallId: string, approved: boolean) {
    if (!activeChat || decidingToolId || sending) return;
    setDecidingToolId(toolCallId);
    setChatError(null);

    api
      .post<
        ApiEnvelope<{
          chat: IdeChatSession;
          chats: IdeChatSession[];
          pendingApproval: boolean;
          mutatedFiles: string[];
          usedModel: string;
        }>
      >("/ide/" + encodeURIComponent(props.serviceId) + "/chat/approve", {
        chatId: activeChat.id,
        messageId: messageId,
        toolCallId: toolCallId,
        approved: approved,
      })
      .then(function (res) {
        var data = res && res.data ? res.data : null;
        if (data) {
          if (Array.isArray(data.chats)) setChats(data.chats);
          if (data.chat) setActiveChatId(data.chat.id);
          if (data.usedModel) setLastUsedModel(data.usedModel);
          if (Array.isArray(data.mutatedFiles) && data.mutatedFiles.length > 0) {
            props.onFilesMutated(data.mutatedFiles);
          }
        }
      })
      .catch(function (err) {
        if (!isAbortError(err)) {
          setChatError(
            err && err.message ? err.message : "Erro ao processar decisão de permissão."
          );
        }
      })
      .then(function () {
        setDecidingToolId(null);
      });
  }

  var attachedCount = 0;
  for (var fi = 0; fi < props.openTextFiles.length; fi++) {
    if (selectedFileMap[props.openTextFiles[fi].relativePath]) attachedCount++;
  }

  var hasPendingApproval = Boolean(
    activeChat &&
      activeChat.messages.some(function (m) {
        return Boolean(
          m.toolCalls &&
            m.toolCalls.some(function (tc) {
              return tc.status === "pending_approval";
            })
        );
      })
  );

  return (
    <div className="ide-chat-root">
      <div className="ide-sidebar-header clearfix">
        <span className="ide-sidebar-title">
          CHAT LLM{" "}
          <span
            className={
              "ide-chat-dot" +
              (probeOnline === true
                ? " is-online"
                : probeOnline === false
                  ? " is-offline"
                  : "")
            }
            title={
              probeOnline === true
                ? "Servidor LLM online (" + config.baseUrl + ")"
                : probeOnline === false
                  ? "Servidor LLM offline (" + config.baseUrl + ")"
                  : "Status não verificado"
            }
          >
            ●
          </span>
        </span>
        <div className="ide-sidebar-actions">
          <button
            type="button"
            className="ide-icon-btn"
            title="Novo bate-papo"
            disabled={sending}
            onClick={handleCreateChat}
          >
            +Novo
          </button>
          <button
            type="button"
            className={"ide-icon-btn" + (showSettings ? " is-active" : "")}
            title="Configurar API / Modelo LLM (llama.cpp / Ollama / OpenAI)"
            onClick={function () {
              setShowSettings(!showSettings);
            }}
          >
            ⚙
          </button>
        </div>
      </div>

      {/* Barra de seleção de múltiplos bate-papos */}
      <div className="ide-chat-switcher clearfix">
        {renamingChat && activeChat ? (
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
                setRenamingChat(false);
              }}
            >
              ✕
            </button>
          </form>
        ) : (
          <>
            <select
              className="ide-panel-select ide-chat-select"
              value={activeChat ? activeChat.id : ""}
              disabled={chats.length === 0}
              onChange={function (e) {
                setActiveChatId(e.target.value || null);
                setChatError(null);
              }}
            >
              {chats.length === 0 ? (
                <option value="">Nenhum bate-papo ainda</option>
              ) : (
                chats.map(function (c) {
                  var msgCount = c.messages.filter(function (m) {
                    return m.role === "user" || m.role === "assistant";
                  }).length;
                  return (
                    <option key={c.id} value={c.id}>
                      {c.title} ({msgCount})
                    </option>
                  );
                })
              )}
            </select>
            <div className="ide-chat-switcher-btns">
              {activeChat ? (
                <>
                  <button
                    type="button"
                    className="ide-icon-btn"
                    title="Renomear bate-papo"
                    onClick={function () {
                      setRenameValue(activeChat!.title);
                      setRenamingChat(true);
                    }}
                  >
                    ✎
                  </button>
                  <button
                    type="button"
                    className="ide-icon-btn"
                    title="Excluir bate-papo atual"
                    disabled={sending}
                    onClick={handleDeleteActiveChat}
                  >
                    ✕
                  </button>
                </>
              ) : null}
            </div>
          </>
        )}
      </div>

      {/* Painel expansível de configuração do LLM */}
      {showSettings ? (
        <form className="ide-chat-settings" onSubmit={handleSaveConfig}>
          <div className="ide-setting-group">
            <label className="ide-setting-label">API Base URL (OpenAI / llama serve)</label>
            <input
              type="text"
              className="ide-panel-input"
              value={configDraft.baseUrl}
              onChange={function (e) {
                setConfigDraft({ ...configDraft, baseUrl: e.target.value });
              }}
              placeholder="http://127.0.0.1:8080/v1"
            />
          </div>

          <div className="ide-setting-group">
            <label className="ide-setting-label">Modelo (vazio = auto)</label>
            <input
              type="text"
              className="ide-panel-input"
              value={configDraft.model}
              onChange={function (e) {
                setConfigDraft({ ...configDraft, model: e.target.value });
              }}
              placeholder="Ex: LiquidAI/LFM2-350M-GGUF"
            />
            {availableModels.length > 0 ? (
              <select
                className="ide-panel-select"
                style={{ marginTop: "4px" }}
                value={configDraft.model}
                onChange={function (e) {
                  setConfigDraft({ ...configDraft, model: e.target.value });
                }}
              >
                <option value="">(Selecionar modelo detectado)</option>
                {availableModels.map(function (m) {
                  return (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  );
                })}
              </select>
            ) : null}
          </div>

          <div className="ide-setting-group">
            <label className="ide-setting-label">API Key (opcional)</label>
            <input
              type="password"
              className="ide-panel-input"
              value={configDraft.apiKey}
              onChange={function (e) {
                setConfigDraft({ ...configDraft, apiKey: e.target.value });
              }}
              placeholder="Opcional para llama.cpp local"
            />
          </div>

          <div className="ide-setting-group clearfix">
            <div style={{ float: "left", width: "48%" }}>
              <label className="ide-setting-label">Temperatura</label>
              <input
                type="number"
                step="0.1"
                min="0"
                max="2"
                className="ide-panel-input"
                value={String(configDraft.temperature)}
                onChange={function (e) {
                  setConfigDraft({
                    ...configDraft,
                    temperature: Number(e.target.value),
                  });
                }}
              />
            </div>
            <div style={{ float: "right", width: "48%" }}>
              <label className="ide-setting-label">Max Tokens</label>
              <input
                type="number"
                step="64"
                min="64"
                max="16384"
                className="ide-panel-input"
                value={String(configDraft.maxTokens)}
                onChange={function (e) {
                  setConfigDraft({
                    ...configDraft,
                    maxTokens: Number(e.target.value) || 1024,
                  });
                }}
              />
            </div>
          </div>

          <div className="ide-setting-group">
            <label className="ide-setting-check">
              <input
                type="checkbox"
                checked={configDraft.requirePermissionForRead}
                onChange={function (e) {
                  setConfigDraft({
                    ...configDraft,
                    requirePermissionForRead: e.target.checked,
                  });
                }}
              />{" "}
              Pedir permissão também para leitura de arquivos
            </label>
          </div>

          {probeError ? <div className="ide-modal-error">{probeError}</div> : null}

          <div className="ide-chat-settings-actions clearfix">
            <button
              type="button"
              className="ide-btn ide-btn-ghost"
              disabled={probing}
              onClick={function () {
                handleProbeModels(configDraft.baseUrl);
              }}
            >
              {probing ? "Testando..." : "Detectar modelos"}
            </button>
            <button
              type="submit"
              className="ide-btn ide-btn-primary"
              disabled={savingConfig}
              style={{ float: "right" }}
            >
              {savingConfig ? "Salvando..." : "Salvar"}
            </button>
          </div>
        </form>
      ) : null}

      {/* Área de mensagens */}
      <div className="ide-chat-messages">
        {chatError ? <div className="ide-modal-error">{chatError}</div> : null}

        {loadingInit ? (
          <div className="ide-panel-hint">Carregando bate-papos...</div>
        ) : visibleMessages.length === 0 ? (
          <div className="ide-chat-empty">
            <div className="ide-chat-empty-title">Assistente LLM da IDE</div>
            <div className="ide-chat-empty-sub">
              Endpoint: <code>{config.baseUrl}</code>
              {lastUsedModel || config.model || availableModels[0] ? (
                <>
                  <br />
                  Modelo: <code>{config.model || lastUsedModel || availableModels[0]}</code>
                </>
              ) : null}
            </div>
            <div className="ide-chat-empty-hint">
              Anexe arquivos abertos abaixo ou peça para ler/editar arquivos e executar
              comandos no container. Ações de escrita e comandos sempre pedem sua
              permissão antes de executar.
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
                  {msg.role === "user" ? "Você" : "LLM"}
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

                {msg.content ? (
                  <div className="ide-chat-msg-body">{msg.content}</div>
                ) : null}

                {msg.toolCalls && msg.toolCalls.length > 0 ? (
                  <div className="ide-chat-tools-list">
                    {msg.toolCalls.map(function (tc) {
                      var isPending = tc.status === "pending_approval";
                      var isDeciding = decidingToolId === tc.id;
                      var args = tc.arguments || {};

                      return (
                        <div
                          key={tc.id}
                          className={
                            "ide-chat-tool-card" +
                            (isPending
                              ? " is-pending"
                              : tc.status === "completed"
                                ? " is-done"
                                : tc.status === "denied" || tc.status === "error"
                                  ? " is-denied"
                                  : "")
                          }
                        >
                          <div className="ide-chat-tool-head clearfix">
                            <span className="ide-chat-tool-name">
                              {toolLabel(tc.name)}
                            </span>
                            <span className="ide-chat-tool-status">
                              {toolStatusLabel(tc.status)}
                            </span>
                          </div>

                          <div className="ide-chat-tool-args">
                            {tc.name === "run_command" ? (
                              <pre className="ide-chat-tool-code">
                                $ {String(args.command || "")}
                                {args.cwd ? "\n(cwd: " + String(args.cwd) + ")" : ""}
                              </pre>
                            ) : tc.name === "write_file" ? (
                              <>
                                <div className="ide-chat-tool-path">
                                  Arquivo: <code>{String(args.path || "")}</code>
                                </div>
                                <pre className="ide-chat-tool-code">
                                  {String(args.content || "").slice(0, 600)}
                                  {String(args.content || "").length > 600
                                    ? "\n... (truncado)"
                                    : ""}
                                </pre>
                              </>
                            ) : tc.name === "edit_file" ? (
                              <>
                                <div className="ide-chat-tool-path">
                                  Arquivo: <code>{String(args.path || "")}</code>
                                </div>
                                <pre className="ide-chat-tool-code">
                                  - {String(args.target || "").slice(0, 260)}
                                  {"\n"}+ {String(args.replacement || "").slice(0, 260)}
                                </pre>
                              </>
                            ) : (
                              <div className="ide-chat-tool-path">
                                {args.path !== undefined ? (
                                  <>
                                    Caminho: <code>{String(args.path || "/")}</code>
                                  </>
                                ) : null}
                                {args.query !== undefined ? (
                                  <>
                                    Busca: <code>{String(args.query)}</code>
                                  </>
                                ) : null}
                              </div>
                            )}
                          </div>

                          {isPending ? (
                            <div className="ide-chat-perm-box">
                              <div className="ide-chat-perm-text">
                                O LLM solicita permissão para executar esta ação.
                              </div>
                              <div className="ide-chat-perm-actions">
                                <button
                                  type="button"
                                  className="ide-btn ide-btn-primary"
                                  disabled={Boolean(decidingToolId) || sending}
                                  onClick={function () {
                                    handleToolDecision(msg.id, tc.id, true);
                                  }}
                                >
                                  {isDeciding ? "Executando..." : "Permitir"}
                                </button>
                                <button
                                  type="button"
                                  className="ide-btn ide-btn-danger"
                                  disabled={Boolean(decidingToolId) || sending}
                                  onClick={function () {
                                    handleToolDecision(msg.id, tc.id, false);
                                  }}
                                >
                                  Negar
                                </button>
                              </div>
                            </div>
                          ) : null}

                          {tc.result ? (
                            <pre className="ide-chat-tool-output">
                              {tc.result.slice(0, 1200)}
                              {tc.result.length > 1200 ? "\n... (truncado)" : ""}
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

        {sending ? (
          <div className="ide-chat-msg is-assistant">
            <div className="ide-chat-msg-role">LLM</div>
            <div className="ide-chat-msg-body">Pensando...</div>
          </div>
        ) : null}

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
                    onClick={clearAttachedFiles}
                  >
                    Limpar
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>

          {props.openTextFiles.length === 0 ? (
            <div className="ide-chat-attach-empty">
              Abra arquivos no editor para anexá-los à conversa.
            </div>
          ) : (
            <div className="ide-chat-attach-chips">
              {props.openTextFiles.map(function (f) {
                var selected = Boolean(selectedFileMap[f.relativePath]);
                var isActive = props.activeFilePath === f.relativePath;
                return (
                  <button
                    key={f.relativePath}
                    type="button"
                    className={
                      "ide-chat-attach-chip" +
                      (selected ? " is-selected" : "") +
                      (isActive ? " is-current" : "")
                    }
                    title={
                      (selected ? "Remover anexo: " : "Anexar arquivo aberto: ") +
                      f.relativePath
                    }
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
          disabled={sending || hasPendingApproval}
          placeholder={
            hasPendingApproval
              ? "Responda à solicitação de permissão acima para continuar..."
              : "Pergunte ao LLM ou peça para ler/editar arquivos e rodar comandos... (Enter envia)"
          }
          onChange={function (e) {
            setInputText(e.target.value);
          }}
          onKeyDown={function (e) {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              handleSendMessage();
            }
          }}
        />
        <div className="ide-chat-send-row clearfix">
          <span className="ide-chat-send-hint">
            {attachedCount > 0
              ? attachedCount + " arquivo(s) anexado(s)"
              : "Shift+Enter: nova linha"}
          </span>
          <button
            type="button"
            className="ide-btn ide-btn-primary"
            style={{ float: "right" }}
            disabled={sending || hasPendingApproval || !inputText.trim()}
            onClick={handleSendMessage}
          >
            {sending ? "Enviando..." : "Enviar"}
          </button>
        </div>
      </div>
    </div>
  );
}
