import React, { useRef, useState } from "react";
import { api, isAbortError } from "../../../lib/api";
import { Page } from "../../../lib/page";
import { formatDateTime, type ApiEnvelope } from "../types";
import {
  fetchServiceForModule,
  ServiceModuleHeader,
  type AppServiceDetails,
} from "./types";

type FilePreviewKind = "directory" | "text" | "image" | "video" | "binary";

interface FileManagerEntry {
  name: string;
  relativePath: string;
  displayPath: string;
  isDirectory: boolean;
  size: number;
  mtimeMs: number;
  kind: FilePreviewKind;
}

interface FileListResult {
  serviceId: string;
  serviceName: string;
  displayRoot: string;
  currentRelativePath: string;
  currentDisplayPath: string;
  entries: FileManagerEntry[];
}

interface TextFileContent {
  name: string;
  relativePath: string;
  displayPath: string;
  size: number;
  content: string;
}

interface ClipboardState {
  mode: "copy" | "cut";
  paths: string[];
}

interface PopupState {
  entry: FileManagerEntry;
  loading: boolean;
  textContent: string;
  saving: boolean;
  dirty: boolean;
  error: string | null;
}

function formatFileSize(bytes: number, isDir: boolean): string {
  if (isDir) return "-";
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  var units = ["B", "KB", "MB", "GB"];
  var idx = 0;
  var val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val = val / 1024;
    idx++;
  }
  return val.toFixed(idx === 0 ? 0 : 1) + " " + units[idx];
}

function FileEntryIcon(props: { kind: FilePreviewKind }) {
  var svgProps = {
    xmlns: "http://www.w3.org/2000/svg",
    viewBox: "0 0 24 24",
    width: 16,
    height: 16,
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 2,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    className: "fm-row-svg",
  };

  if (props.kind === "directory") {
    return (
      <span className="fm-row-icon fm-icon-dir">
        <svg {...svgProps}>
          <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
        </svg>
      </span>
    );
  }
  if (props.kind === "image") {
    return (
      <span className="fm-row-icon fm-icon-img">
        <svg {...svgProps}>
          <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
          <circle cx="8.5" cy="8.5" r="1.5" />
          <polyline points="21 15 16 10 5 21" />
        </svg>
      </span>
    );
  }
  if (props.kind === "video") {
    return (
      <span className="fm-row-icon fm-icon-vid">
        <svg {...svgProps}>
          <polygon points="23 7 16 12 23 17 23 7" />
          <rect x="1" y="5" width="15" height="14" rx="2" ry="2" />
        </svg>
      </span>
    );
  }
  return (
    <span className="fm-row-icon fm-icon-txt">
      <svg {...svgProps}>
        <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
        <polyline points="14 2 14 8 20 8" />
        <line x1="16" y1="13" x2="8" y2="13" />
        <line x1="16" y1="17" x2="8" y2="17" />
      </svg>
    </span>
  );
}

interface FilesModuleViewProps {
  workspaceId: string;
  serviceId: string;
  initialService: AppServiceDetails | null;
  initialList: FileListResult | null;
  initialError: string | null;
}

function FilesModuleView(props: FilesModuleViewProps) {
  const [listData, setListData] = useState<FileListResult | null>(props.initialList);
  const [loading, setLoading] = useState(false);
  const [busyText, setBusyText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(props.initialError);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);

  // Dois módulos de exibição: "simple" (popup) ou "ide" (/ide/[service_id] em nova guia)
  const [viewMode, setViewMode] = useState<"simple" | "ide">("simple");

  // Seleção múltipla + área de transferência (copiar / cortar / colar)
  const [selectedPaths, setSelectedPaths] = useState<string[]>([]);
  const [clipboard, setClipboard] = useState<ClipboardState | null>(null);

  // Ação inline ativa (nova pasta / novo arquivo / renomear / compactar)
  const [inlineForm, setInlineForm] = useState<
    null | "mkdir" | "touch" | "rename" | "compress"
  >(null);
  const [inlineInput, setInlineInput] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);

  // Popup (Módulo 1: Exibição Simples)
  const [popup, setPopup] = useState<PopupState | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  if (!props.initialService || !listData) {
    return (
      <div className="alert-error" role="alert">
        {error || "Não foi possível carregar o gerenciador de arquivos."}
      </div>
    );
  }

  var apiBase =
    "/workspaces/" + props.workspaceId + "/services/" + props.serviceId + "/files";
  var ideBaseUrl = "/ide/" + props.serviceId;
  var entries = listData.entries;
  var currentRel = listData.currentRelativePath;
  var displayRoot = listData.displayRoot;
  var allSelected = entries.length > 0 && selectedPaths.length === entries.length;

  function loadDirectory(relPath: string) {
    setLoading(true);
    setError(null);
    setSelectedPaths([]);
    setConfirmDelete(false);

    api
      .get<ApiEnvelope<FileListResult>>(apiBase, {
        params: { path: relPath },
      })
      .then(function (res) {
        if (res && res.data) {
          setListData(res.data);
        }
        setLoading(false);
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao listar diretório.");
        setLoading(false);
      });
  }

  function isSelected(relPath: string): boolean {
    return selectedPaths.indexOf(relPath) !== -1;
  }

  function toggleSelect(relPath: string) {
    setConfirmDelete(false);
    setSelectedPaths(function (prev) {
      if (prev.indexOf(relPath) !== -1) {
        return prev.filter(function (p) {
          return p !== relPath;
        });
      }
      return prev.concat([relPath]);
    });
  }

  function toggleSelectAll() {
    setConfirmDelete(false);
    if (allSelected) {
      setSelectedPaths([]);
    } else {
      setSelectedPaths(
        entries.map(function (e) {
          return e.relativePath;
        })
      );
    }
  }

  function handleEntryClick(entry: FileManagerEntry) {
    if (entry.isDirectory) {
      loadDirectory(entry.relativePath);
      return;
    }

    // Módulo 2: IDE — abre /ide/[service_id] na pasta atual com o arquivo selecionado
    if (viewMode === "ide") {
      var ideFileUrl =
        ideBaseUrl +
        (currentRel ? "?path=" + encodeURIComponent(currentRel) + "&file=" : "?file=") +
        encodeURIComponent(entry.displayPath);
      window.open(ideFileUrl, "_blank", "noopener,noreferrer");
      return;
    }

    // Módulo 1: Exibição Simples — abre como popup (texto, imagem, vídeo ou binário)
    if (entry.kind === "text") {
      setPopup({
        entry: entry,
        loading: true,
        textContent: "",
        saving: false,
        dirty: false,
        error: null,
      });

      api
        .get<ApiEnvelope<TextFileContent>>(apiBase + "/content", {
          params: { path: entry.relativePath },
        })
        .then(function (res) {
          setPopup(function (prev) {
            if (!prev || prev.entry.relativePath !== entry.relativePath) return prev;
            return {
              ...prev,
              loading: false,
              textContent: res && res.data ? res.data.content : "",
            };
          });
        })
        .catch(function (err) {
          if (isAbortError(err)) return;
          setPopup(function (prev) {
            if (!prev) return null;
            return {
              ...prev,
              loading: false,
              error: err && err.message ? err.message : "Erro ao abrir arquivo.",
            };
          });
        });
      return;
    }

    // Imagem, vídeo ou binário — abre popup imediatamente
    setPopup({
      entry: entry,
      loading: false,
      textContent: "",
      saving: false,
      dirty: false,
      error: null,
    });
  }

  function handleSavePopupText() {
    if (!popup) return;
    setPopup({ ...popup, saving: true, error: null });

    api
      .put(apiBase + "/content", {
        path: popup.entry.relativePath,
        content: popup.textContent,
      })
      .then(function () {
        setPopup(function (prev) {
          return prev ? { ...prev, saving: false, dirty: false } : null;
        });
        setInfoMsg('Arquivo "' + popup.entry.name + '" salvo com sucesso.');
        loadDirectory(currentRel);
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setPopup(function (prev) {
          return prev
            ? {
                ...prev,
                saving: false,
                error: err && err.message ? err.message : "Erro ao salvar arquivo.",
              }
            : null;
        });
      });
  }

  function handleCopy() {
    if (selectedPaths.length === 0) return;
    setClipboard({ mode: "copy", paths: selectedPaths.slice() });
    setInfoMsg(
      selectedPaths.length +
        " item(ns) copiado(s). Navegue até a pasta destino e clique em Colar."
    );
  }

  function handleCut() {
    if (selectedPaths.length === 0) return;
    setClipboard({ mode: "cut", paths: selectedPaths.slice() });
    setInfoMsg(
      selectedPaths.length +
        " item(ns) cortado(s). Navegue até a pasta destino e clique em Colar."
    );
  }

  function handlePaste() {
    if (!clipboard || clipboard.paths.length === 0) return;
    var action = clipboard.mode === "copy" ? "copy" : "move";
    setBusyText(action === "copy" ? "Copiando..." : "Movendo...");
    setError(null);
    setInfoMsg(null);

    api
      .post<ApiEnvelope<{ message: string }>>(apiBase + "/action", {
        action: action,
        paths: clipboard.paths,
        destination: currentRel,
      })
      .then(function (res) {
        if (clipboard.mode === "cut") {
          setClipboard(null);
        }
        setInfoMsg(res && res.data ? res.data.message : "Operação concluída.");
        loadDirectory(currentRel);
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao colar itens.");
      })
      .then(function () {
        setBusyText(null);
      });
  }

  function handleDownload(pathsToDownload?: string[]) {
    var targets = pathsToDownload || selectedPaths;
    if (targets.length === 0) return;
    var downloadUrl =
      "/api" +
      apiBase +
      "/download?paths=" +
      encodeURIComponent(JSON.stringify(targets));
    window.location.href = downloadUrl;
  }

  function handleUploadFiles(event: React.ChangeEvent<HTMLInputElement>) {
    var files = event.target.files;
    if (!files || files.length === 0) return;

    var fileArray: File[] = [];
    for (var i = 0; i < files.length; i++) {
      fileArray.push(files[i]);
    }
    event.target.value = "";

    setError(null);
    setInfoMsg(null);

    var index = 0;
    function uploadNext() {
      if (index >= fileArray.length) {
        setBusyText(null);
        setInfoMsg(fileArray.length + " arquivo(s) enviado(s) com sucesso.");
        loadDirectory(currentRel);
        return;
      }

      var file = fileArray[index];
      setBusyText(
        "Enviando " + (index + 1) + "/" + fileArray.length + ": " + file.name + "..."
      );

      var url =
        "/api" +
        apiBase +
        "/upload?path=" +
        encodeURIComponent(currentRel) +
        "&filename=" +
        encodeURIComponent(file.name);

      fetch(url, {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/octet-stream",
        },
        body: file,
      })
        .then(function (resp) {
          return resp.json().then(function (json) {
            if (!resp.ok) {
              throw new Error(
                json && json.error
                  ? json.error
                  : "Falha ao enviar " + file.name
              );
            }
          });
        })
        .then(function () {
          index++;
          uploadNext();
        })
        .catch(function (err) {
          setBusyText(null);
          setError(err && err.message ? err.message : "Erro durante o upload.");
          loadDirectory(currentRel);
        });
    }

    uploadNext();
  }

  function handleDeleteSelected() {
    if (selectedPaths.length === 0) return;
    setBusyText("Removendo...");
    setError(null);
    setInfoMsg(null);

    api
      .post<ApiEnvelope<{ message: string }>>(apiBase + "/action", {
        action: "delete",
        paths: selectedPaths,
      })
      .then(function (res) {
        setConfirmDelete(false);
        setSelectedPaths([]);
        setInfoMsg(res && res.data ? res.data.message : "Itens removidos.");
        loadDirectory(currentRel);
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao remover itens.");
      })
      .then(function () {
        setBusyText(null);
      });
  }

  function openInlineForm(mode: "mkdir" | "touch" | "rename" | "compress") {
    setError(null);
    setInfoMsg(null);
    setInlineForm(mode);
    if (mode === "rename" && selectedPaths.length === 1) {
      var parts = selectedPaths[0].split("/");
      setInlineInput(parts[parts.length - 1] || "");
    } else if (mode === "compress") {
      setInlineInput("arquivos.zip");
    } else {
      setInlineInput("");
    }
  }

  function handleInlineFormSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!inlineForm) return;
    var val = inlineInput.trim();
    if (!val && inlineForm !== "compress") return;

    setBusyText("Processando...");
    setError(null);
    setInfoMsg(null);

    var body: Record<string, unknown> = { action: inlineForm };
    if (inlineForm === "mkdir" || inlineForm === "touch") {
      body.path = currentRel;
      body.name = val;
    } else if (inlineForm === "rename") {
      body.path = selectedPaths[0];
      body.name = val;
    } else if (inlineForm === "compress") {
      body.path = currentRel;
      body.paths = selectedPaths;
      body.name = val || "arquivos.zip";
    }

    api
      .post<ApiEnvelope<{ message: string }>>(apiBase + "/action", body)
      .then(function (res) {
        setInlineForm(null);
        setInlineInput("");
        setInfoMsg(res && res.data ? res.data.message : "Ação concluída.");
        loadDirectory(currentRel);
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro na operação.");
      })
      .then(function () {
        setBusyText(null);
      });
  }

  // Breadcrumbs baseados apenas no workdir virtual do container (ex.: /home/container)
  var relSegments = currentRel ? currentRel.split("/").filter(Boolean) : [];
  var parentRel =
    relSegments.length > 1
      ? relSegments.slice(0, relSegments.length - 1).join("/")
      : "";

  return (
    <div>
      <ServiceModuleHeader
        workspaceId={props.workspaceId}
        serviceId={props.serviceId}
        serviceName={props.initialService.name}
        moduleTitle="Editor de Arquivos"
        moduleSubtitle={
          "Gerenciador restrito ao workdir do container (" + displayRoot + ")."
        }
        activeSlug="files"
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
      {busyText ? (
        <div className="alert-warn" role="status">
          {busyText}
        </div>
      ) : null}

      {/* Seletor dos 2 Módulos de Exibição: Exibição Simples vs IDE */}
      <div className="panel-card fm-mode-bar clearfix">
        <div className="fm-mode-left">
          <span className="fm-mode-label">Modo de Exibição:</span>
          <button
            type="button"
            className={
              "btn btn-sm " +
              (viewMode === "simple" ? "btn-primary" : "btn-secondary")
            }
            onClick={function () {
              setViewMode("simple");
            }}
          >
            Exibição Simples (Popup)
          </button>
          <button
            type="button"
            className={
              "btn btn-sm " +
              (viewMode === "ide" ? "btn-primary" : "btn-secondary")
            }
            onClick={function () {
              setViewMode("ide");
            }}
          >
            IDE (Nova Guia)
          </button>
        </div>

        <div className="fm-mode-right">
          <a
            href={
              currentRel
                ? ideBaseUrl + "?path=" + encodeURIComponent(currentRel)
                : ideBaseUrl
            }
            target="_blank"
            rel="noopener noreferrer"
            className="btn btn-primary btn-sm"
          >
            Abrir IDE ↗
          </a>
        </div>
      </div>

      {/* Caminho virtual dentro do container (/home/container/...) */}
      <div className="panel-card fm-shell">
        <div className="fm-path-bar clearfix">
          <div className="fm-path-crumbs">
            <button
              type="button"
              className="fm-crumb-root"
              onClick={function () {
                loadDirectory("");
              }}
            >
              {displayRoot}
            </button>
            {relSegments.map(function (seg, idx) {
              var targetRel = relSegments.slice(0, idx + 1).join("/");
              var isLast = idx === relSegments.length - 1;
              return (
                <span key={targetRel}>
                  <span className="fm-crumb-slash">/</span>
                  {isLast ? (
                    <strong className="fm-crumb-current">{seg}</strong>
                  ) : (
                    <button
                      type="button"
                      className="dbm-crumb-link"
                      onClick={function () {
                        loadDirectory(targetRel);
                      }}
                    >
                      {seg}
                    </button>
                  )}
                </span>
              );
            })}
          </div>

          <div className="fm-path-right">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={loading}
              onClick={function () {
                loadDirectory(currentRel);
              }}
            >
              {loading ? "Carregando..." : "Atualizar"}
            </button>
          </div>
        </div>

        {/* Barra de Ferramentas (Upload, Nova Pasta, Novo Arquivo, Copiar, Cortar, Colar, Download, Compactar, Renomear, Excluir) */}
        <div className="fm-toolbar clearfix">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="fm-hidden-input"
            onChange={handleUploadFiles}
          />

          <div className="fm-toolbar-group">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={Boolean(busyText)}
              onClick={function () {
                if (fileInputRef.current) fileInputRef.current.click();
              }}
            >
              Upload
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={Boolean(busyText)}
              onClick={function () {
                openInlineForm("mkdir");
              }}
            >
              + Pasta
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={Boolean(busyText)}
              onClick={function () {
                openInlineForm("touch");
              }}
            >
              + Arquivo
            </button>
          </div>

          <div className="fm-toolbar-group">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={selectedPaths.length === 0 || Boolean(busyText)}
              onClick={handleCopy}
            >
              Copiar
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={selectedPaths.length === 0 || Boolean(busyText)}
              onClick={handleCut}
            >
              Cortar
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={!clipboard || Boolean(busyText)}
              onClick={handlePaste}
            >
              Colar{clipboard ? " (" + clipboard.paths.length + ")" : ""}
            </button>
          </div>

          <div className="fm-toolbar-group">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={selectedPaths.length === 0 || Boolean(busyText)}
              onClick={function () {
                handleDownload();
              }}
            >
              {selectedPaths.length > 1
                ? "Download (.zip)"
                : "Download"}
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={selectedPaths.length === 0 || Boolean(busyText)}
              onClick={function () {
                openInlineForm("compress");
              }}
            >
              Compactar (.zip)
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={selectedPaths.length !== 1 || Boolean(busyText)}
              onClick={function () {
                openInlineForm("rename");
              }}
            >
              Renomear
            </button>
            {confirmDelete ? (
              <span>
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  disabled={Boolean(busyText)}
                  onClick={handleDeleteSelected}
                >
                  Confirmar Exclusão ({selectedPaths.length})
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={function () {
                    setConfirmDelete(false);
                  }}
                >
                  Cancelar
                </button>
              </span>
            ) : (
              <button
                type="button"
                className="btn btn-danger-outline btn-sm"
                disabled={selectedPaths.length === 0 || Boolean(busyText)}
                onClick={function () {
                  setConfirmDelete(true);
                }}
              >
                Excluir
              </button>
            )}
          </div>
        </div>

        {/* Banner da área de transferência */}
        {clipboard ? (
          <div className="fm-clipboard-bar clearfix">
            <span className="fm-clipboard-text">
              Área de transferência ({clipboard.mode === "copy" ? "Copiar" : "Cortar"}):{" "}
              <strong>{clipboard.paths.length} item(ns)</strong>
            </span>
            <div className="fm-clipboard-actions">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={Boolean(busyText)}
                onClick={handlePaste}
              >
                Colar aqui
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={function () {
                  setClipboard(null);
                }}
              >
                Limpar
              </button>
            </div>
          </div>
        ) : null}

        {/* Formulário inline (Nova pasta / Novo arquivo / Renomear / Compactar) */}
        {inlineForm ? (
          <form
            className="dbm-inline-bar fm-inline-form clearfix"
            onSubmit={handleInlineFormSubmit}
          >
            <input
              type="text"
              className="form-input dbm-inline-input"
              placeholder={
                inlineForm === "mkdir"
                  ? "Nome da nova pasta..."
                  : inlineForm === "touch"
                    ? "Nome do novo arquivo (ex.: index.js)..."
                    : inlineForm === "rename"
                      ? "Novo nome..."
                      : "Nome do arquivo ZIP (ex.: backup.zip)..."
              }
              value={inlineInput}
              onChange={function (e) {
                setInlineInput(e.target.value);
              }}
              autoFocus
            />
            <div className="fm-inline-btns">
              <button
                type="submit"
                className="btn btn-primary btn-sm"
                disabled={Boolean(busyText)}
              >
                {inlineForm === "mkdir"
                  ? "Criar Pasta"
                  : inlineForm === "touch"
                    ? "Criar Arquivo"
                    : inlineForm === "rename"
                      ? "Renomear"
                      : "Compactar"}
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={function () {
                  setInlineForm(null);
                }}
              >
                Cancelar
              </button>
            </div>
          </form>
        ) : null}

        {/* Tabela de Arquivos */}
        <div className="table-scroll">
          <table className="stats-table fm-table">
            <thead>
              <tr>
                <th className="fm-col-check">
                  <input
                    type="checkbox"
                    checked={allSelected}
                    onChange={toggleSelectAll}
                    aria-label="Selecionar todos"
                  />
                </th>
                <th>Nome</th>
                <th>Tipo</th>
                <th>Tamanho</th>
                <th>Modificado em</th>
                <th className="ws-col-actions">Ações</th>
              </tr>
            </thead>
            <tbody>
              {currentRel ? (
                <tr>
                  <td className="fm-col-check" />
                  <td colSpan={5}>
                    <button
                      type="button"
                      className="fm-entry-btn"
                      onClick={function () {
                        loadDirectory(parentRel);
                      }}
                    >
                      <FileEntryIcon kind="directory" />
                      <strong>.. (Voltar)</strong>
                    </button>
                  </td>
                </tr>
              ) : null}

              {entries.length === 0 ? (
                <tr>
                  <td colSpan={6}>
                    <div className="ws-service-empty">
                      Diretório vazio em <code>{listData.currentDisplayPath}</code>.
                    </div>
                  </td>
                </tr>
              ) : (
                entries.map(function (entry) {
                  var checked = isSelected(entry.relativePath);
                  return (
                    <tr
                      key={entry.relativePath}
                      className={checked ? "img-row-selected" : ""}
                    >
                      <td className="fm-col-check">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={function () {
                            toggleSelect(entry.relativePath);
                          }}
                          aria-label={"Selecionar " + entry.name}
                        />
                      </td>
                      <td>
                        <button
                          type="button"
                          className="fm-entry-btn"
                          onClick={function () {
                            handleEntryClick(entry);
                          }}
                        >
                          <FileEntryIcon kind={entry.kind} />
                          <span className="fm-entry-name">{entry.name}</span>
                        </button>
                      </td>
                      <td>
                        <span className="ws-desc-inline">
                          {entry.kind === "directory"
                            ? "Pasta"
                            : entry.kind === "image"
                              ? "Imagem"
                              : entry.kind === "video"
                                ? "Vídeo"
                                : entry.kind === "text"
                                  ? "Texto"
                                  : "Arquivo"}
                        </span>
                      </td>
                      <td>{formatFileSize(entry.size, entry.isDirectory)}</td>
                      <td>{formatDateTime(entry.mtimeMs)}</td>
                      <td className="ws-col-actions">
                        <div className="ws-actions-inline">
                          {!entry.isDirectory ? (
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              onClick={function () {
                                handleEntryClick(entry);
                              }}
                            >
                              {viewMode === "ide" ? "Abrir IDE ↗" : "Abrir"}
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={function () {
                              handleDownload([entry.relativePath]);
                            }}
                          >
                            Download
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Popup Modal (Módulo 1: Exibição Simples para Texto, Imagem e Vídeo) */}
      {popup ? (
        <div
          className="fm-modal-backdrop"
          role="dialog"
          aria-modal="true"
          onClick={function (e) {
            if (e.target === e.currentTarget) {
              setPopup(null);
            }
          }}
        >
          <div className="fm-modal-dialog">
            <div className="fm-modal-header clearfix">
              <div className="fm-modal-title-wrap">
                <h2 className="fm-modal-title">{popup.entry.name}</h2>
                <code className="fm-modal-path">{popup.entry.displayPath}</code>
              </div>
              <div className="fm-modal-actions">
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={function () {
                    handleDownload([popup.entry.relativePath]);
                  }}
                >
                  Download
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={function () {
                    setPopup(null);
                  }}
                >
                  Fechar ×
                </button>
              </div>
            </div>

            <div className="fm-modal-body">
              {popup.error ? (
                <div className="alert-error" role="alert">
                  {popup.error}
                </div>
              ) : null}

              {popup.loading ? (
                <div className="ws-service-empty">Carregando arquivo...</div>
              ) : popup.entry.kind === "text" ? (
                <div>
                  <textarea
                    className="form-input form-textarea form-code-editor fm-modal-editor"
                    rows={18}
                    value={popup.textContent}
                    onChange={function (e) {
                      var val = e.target.value;
                      setPopup(function (prev) {
                        return prev
                          ? { ...prev, textContent: val, dirty: true }
                          : null;
                      });
                    }}
                    disabled={popup.saving}
                    spellCheck={false}
                  />
                  <div className="ws-form-actions">
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={popup.saving || !popup.dirty}
                      onClick={handleSavePopupText}
                    >
                      {popup.saving ? "Salvando..." : "Salvar Alterações"}
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={function () {
                        setPopup(null);
                      }}
                    >
                      Fechar
                    </button>
                  </div>
                </div>
              ) : popup.entry.kind === "image" ? (
                <div className="fm-media-box">
                  <img
                    src={
                      "/api" +
                      apiBase +
                      "/raw?path=" +
                      encodeURIComponent(popup.entry.relativePath)
                    }
                    alt={popup.entry.name}
                    className="fm-preview-img"
                  />
                </div>
              ) : popup.entry.kind === "video" ? (
                <div className="fm-media-box">
                  <video
                    controls
                    src={
                      "/api" +
                      apiBase +
                      "/raw?path=" +
                      encodeURIComponent(popup.entry.relativePath)
                    }
                    className="fm-preview-video"
                  />
                </div>
              ) : (
                <div className="ws-service-empty">
                  Pré-visualização não disponível para este tipo binário. Clique em{" "}
                  <strong>Download</strong> para baixar o arquivo.
                </div>
              )}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export default (
  <Page
    url="/workspaces/:id/services/:serviceId/files"
    route={async (params) => {
      var loaded = await fetchServiceForModule(params.id, params.serviceId);
      var initialList: FileListResult | null = null;
      var initialError = loaded.error;

      if (loaded.service) {
        try {
          var res = await api.get<ApiEnvelope<FileListResult>>(
            "/workspaces/" +
              params.id +
              "/services/" +
              params.serviceId +
              "/files"
          );
          if (res && res.data) initialList = res.data;
        } catch (err: any) {
          if (!isAbortError(err)) {
            initialError =
              err && err.message ? err.message : "Erro ao listar arquivos.";
          }
        }
      }

      return function ServiceFilesPage() {
        return (
          <FilesModuleView
            workspaceId={params.id}
            serviceId={params.serviceId}
            initialService={loaded.service}
            initialList={initialList}
            initialError={initialError}
          />
        );
      };
    }}
  />
);
