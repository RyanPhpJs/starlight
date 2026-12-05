import React, { useEffect, useRef, useState } from "react";
import { api, isAbortError } from "../lib/api";
import type { ApiEnvelope } from "../pages/workspaces/types";

export type IdeNoteKind = "block" | "text";
export type IdeTaskStatus = "pending" | "in_progress" | "done";
export type IdeTaskPriority = "low" | "medium" | "high";
export type IdeNoteColor = "default" | "blue" | "green" | "amber" | "purple" | "red";

export interface IdeNoteTask {
  id: string;
  title: string;
  details: string;
  status: IdeTaskStatus;
  priority: IdeTaskPriority;
  createdAt: number;
  updatedAt: number;
}

export interface IdeNoteItem {
  id: string;
  kind: IdeNoteKind;
  title: string;
  content: string;
  tasks: IdeNoteTask[];
  pinned: boolean;
  color: IdeNoteColor;
  createdAt: number;
  updatedAt: number;
}

interface IdeNotesPanelProps {
  serviceId: string;
  onExportedFile?: (relativePath: string) => void;
  onNotice: (type: "ok" | "err", text: string) => void;
}

var NOTE_COLORS: Array<{ id: IdeNoteColor; label: string; hex: string }> = [
  { id: "default", label: "Padrão", hex: "#64748b" },
  { id: "blue", label: "Azul", hex: "#3b82f6" },
  { id: "green", label: "Verde", hex: "#22c55e" },
  { id: "amber", label: "Amarelo", hex: "#f59e0b" },
  { id: "purple", label: "Roxo", hex: "#a855f7" },
  { id: "red", label: "Vermelho", hex: "#ef4444" },
];

function getColorHex(color: IdeNoteColor): string {
  for (var i = 0; i < NOTE_COLORS.length; i++) {
    if (NOTE_COLORS[i].id === color) return NOTE_COLORS[i].hex;
  }
  return "#64748b";
}

function getStatusLabel(status: IdeTaskStatus): string {
  if (status === "in_progress") return "Andamento";
  if (status === "done") return "Concluída";
  return "Pendente";
}

function getNextStatus(status: IdeTaskStatus): IdeTaskStatus {
  if (status === "pending") return "in_progress";
  if (status === "in_progress") return "done";
  return "pending";
}

function getPriorityLabel(priority: IdeTaskPriority): string {
  if (priority === "high") return "Alta";
  if (priority === "low") return "Baixa";
  return "Média";
}

function sanitizeExportFileName(title: string, fallbackExt: string): string {
  var cleaned = (title || "")
    .trim()
    .replace(/[\\/:*?"<>|\0]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!cleaned) cleaned = "nota";
  if (cleaned.indexOf(".") === -1) {
    cleaned = cleaned + fallbackExt;
  }
  return cleaned;
}

function serializeBlockAsMarkdown(note: IdeNoteItem): string {
  var lines: string[] = [];
  lines.push("# " + note.title);
  lines.push("");
  if (note.content && note.content.trim()) {
    lines.push(note.content.trim());
    lines.push("");
  }
  if (note.tasks.length > 0) {
    lines.push("## Tarefas");
    lines.push("");
    for (var i = 0; i < note.tasks.length; i++) {
      var t = note.tasks[i];
      var mark = t.status === "done" ? "x" : t.status === "in_progress" ? "~" : " ";
      var statusTag =
        t.status === "in_progress"
          ? " [Em andamento]"
          : t.status === "pending"
            ? " [Pendente]"
            : "";
      var prioTag = t.priority === "high" ? " (Alta)" : t.priority === "low" ? " (Baixa)" : "";
      lines.push("- [" + mark + "] " + t.title + statusTag + prioTag);
      if (t.details && t.details.trim()) {
        lines.push("  > " + t.details.trim().replace(/\n/g, "\n  > "));
      }
    }
    lines.push("");
  }
  return lines.join("\n");
}

function countLines(text: string): number {
  if (!text) return 0;
  return text.split("\n").length;
}

function getPreviewSnippet(text: string): string {
  if (!text) return "";
  var lines = text.split("\n");
  for (var i = 0; i < lines.length; i++) {
    var trimmed = lines[i].trim();
    if (trimmed) {
      return trimmed.length > 90 ? trimmed.slice(0, 90) + "..." : trimmed;
    }
  }
  return "";
}

export function IdeNotesPanel(props: IdeNotesPanelProps) {
  var [notes, setNotes] = useState<IdeNoteItem[]>([]);
  var [loading, setLoading] = useState(true);
  var [activeNoteId, setActiveNoteId] = useState<string>("");

  // Filtros da lista principal
  var [kindFilter, setKindFilter] = useState<"all" | "block" | "text">("all");
  var [searchQuery, setSearchQuery] = useState("");

  // Criação rápida inline
  var [creatingKind, setCreatingKind] = useState<IdeNoteKind | null>(null);
  var [newNoteTitle, setNewNoteTitle] = useState("");
  var [newNoteColor, setNewNoteColor] = useState<IdeNoteColor>("blue");
  var [savingAction, setSavingAction] = useState(false);

  // Edição do item aberto
  var [renamingTitle, setRenamingTitle] = useState(false);
  var [renameDraft, setRenameDraft] = useState("");
  var [contentDraft, setContentDraft] = useState("");
  var [contentSaveState, setContentSaveState] = useState<"saved" | "dirty" | "saving">("saved");
  var [showColorPicker, setShowColorPicker] = useState(false);
  var [showBlockInfoBox, setShowBlockInfoBox] = useState(false);

  // Formulário de nova tarefa (kind === "block")
  var [newTaskTitle, setNewTaskTitle] = useState("");
  var [newTaskDetails, setNewTaskDetails] = useState("");
  var [showNewTaskDetails, setShowNewTaskDetails] = useState(false);
  var [newTaskStatus, setNewTaskStatus] = useState<IdeTaskStatus>("pending");
  var [newTaskPriority, setNewTaskPriority] = useState<IdeTaskPriority>("medium");
  var [taskStatusFilter, setTaskStatusFilter] = useState<"all" | IdeTaskStatus>("all");

  // Edição inline de tarefa
  var [editingTaskId, setEditingTaskId] = useState<string | null>(null);
  var [editTaskTitle, setEditTaskTitle] = useState("");
  var [editTaskDetails, setEditTaskDetails] = useState("");
  var [editTaskStatus, setEditTaskStatus] = useState<IdeTaskStatus>("pending");
  var [editTaskPriority, setEditTaskPriority] = useState<IdeTaskPriority>("medium");

  // Exportar para arquivo do projeto
  var [exporting, setExporting] = useState(false);

  var autosaveTimerRef = useRef<number | null>(null);
  var activeNoteIdRef = useRef<string>("");
  var contentDraftRef = useRef<string>("");
  var lastSyncedContentRef = useRef<string>("");

  var apiBase = "/ide/" + encodeURIComponent(props.serviceId) + "/notes";

  var activeNote: IdeNoteItem | null = null;
  for (var ni = 0; ni < notes.length; ni++) {
    if (notes[ni].id === activeNoteId) {
      activeNote = notes[ni];
      break;
    }
  }

  // Carrega notas do serviço
  useEffect(
    function () {
      var cancelled = false;
      setLoading(true);
      setActiveNoteId("");
      api
        .get<ApiEnvelope<{ notes: IdeNoteItem[] }>>(apiBase)
        .then(function (res) {
          if (cancelled) return;
          var list = res && res.data && Array.isArray(res.data.notes) ? res.data.notes : [];
          setNotes(list);
        })
        .catch(function (err) {
          if (cancelled || isAbortError(err)) return;
          props.onNotice("err", (err && err.message) || "Falha ao carregar Note Block.");
        })
        .finally(function () {
          if (!cancelled) setLoading(false);
        });

      return function () {
        cancelled = true;
      };
    },
    [props.serviceId]
  );

  // Sincroniza rascunho ao trocar de nota ativa
  useEffect(
    function () {
      activeNoteIdRef.current = activeNoteId;
      if (autosaveTimerRef.current !== null) {
        window.clearTimeout(autosaveTimerRef.current);
        autosaveTimerRef.current = null;
      }
      setRenamingTitle(false);
      setShowColorPicker(false);
      setEditingTaskId(null);
      setTaskStatusFilter("all");
      if (activeNote) {
        setContentDraft(activeNote.content || "");
        contentDraftRef.current = activeNote.content || "";
        lastSyncedContentRef.current = activeNote.content || "";
        setContentSaveState("saved");
        setShowBlockInfoBox(
          activeNote.kind === "block" && Boolean(activeNote.content && activeNote.content.trim())
        );
      } else {
        setContentDraft("");
        contentDraftRef.current = "";
        lastSyncedContentRef.current = "";
        setContentSaveState("saved");
      }
    },
    [activeNoteId]
  );

  // Limpa timer pendente ao desmontar
  useEffect(function () {
    return function () {
      if (autosaveTimerRef.current !== null) {
        window.clearTimeout(autosaveTimerRef.current);
        autosaveTimerRef.current = null;
      }
    };
  }, []);

  function flushContentSave(targetId: string, nextContent: string): Promise<void> {
    if (!targetId) return Promise.resolve();
    if (nextContent === lastSyncedContentRef.current) {
      setContentSaveState("saved");
      return Promise.resolve();
    }
    setContentSaveState("saving");
    return api
      .put<ApiEnvelope<{ note: IdeNoteItem; notes: IdeNoteItem[] }>>(apiBase, {
        noteId: targetId,
        content: nextContent,
      })
      .then(function (res) {
        if (res && res.data && Array.isArray(res.data.notes)) {
          setNotes(res.data.notes);
        }
        if (activeNoteIdRef.current === targetId) {
          lastSyncedContentRef.current = nextContent;
          if (contentDraftRef.current === nextContent) {
            setContentSaveState("saved");
          }
        }
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setContentSaveState("dirty");
        props.onNotice("err", (err && err.message) || "Erro ao salvar conteúdo.");
      });
  }

  function handleContentChange(val: string) {
    setContentDraft(val);
    contentDraftRef.current = val;
    setContentSaveState("dirty");
    if (autosaveTimerRef.current !== null) {
      window.clearTimeout(autosaveTimerRef.current);
    }
    var targetId = activeNoteIdRef.current;
    autosaveTimerRef.current = window.setTimeout(function () {
      autosaveTimerRef.current = null;
      void flushContentSave(targetId, contentDraftRef.current);
    }, 550);
  }

  function handleBackToList() {
    if (autosaveTimerRef.current !== null) {
      window.clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = null;
    }
    if (activeNoteIdRef.current && contentDraftRef.current !== lastSyncedContentRef.current) {
      void flushContentSave(activeNoteIdRef.current, contentDraftRef.current);
    }
    setActiveNoteId("");
  }

  function handleCreateNote(e: React.FormEvent) {
    e.preventDefault();
    if (!creatingKind || savingAction) return;
    setSavingAction(true);
    var desiredKind = creatingKind;
    api
      .post<ApiEnvelope<{ note: IdeNoteItem; notes: IdeNoteItem[] }>>(apiBase, {
        kind: desiredKind,
        title: newNoteTitle.trim() || undefined,
        color: newNoteColor,
      })
      .then(function (res) {
        if (res && res.data) {
          if (Array.isArray(res.data.notes)) setNotes(res.data.notes);
          if (res.data.note) {
            setActiveNoteId(res.data.note.id);
          }
        }
        setCreatingKind(null);
        setNewNoteTitle("");
        props.onNotice(
          "ok",
          desiredKind === "text" ? "Arquivo de texto criado." : "Bloco criado."
        );
      })
      .catch(function (err) {
        props.onNotice("err", (err && err.message) || "Falha ao criar item.");
      })
      .finally(function () {
        setSavingAction(false);
      });
  }

  function handleRenameSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!activeNote || savingAction) return;
    var trimmed = renameDraft.trim();
    if (!trimmed) return;
    setSavingAction(true);
    api
      .put<ApiEnvelope<{ note: IdeNoteItem; notes: IdeNoteItem[] }>>(apiBase, {
        noteId: activeNote.id,
        title: trimmed,
      })
      .then(function (res) {
        if (res && res.data && Array.isArray(res.data.notes)) {
          setNotes(res.data.notes);
        }
        setRenamingTitle(false);
      })
      .catch(function (err) {
        props.onNotice("err", (err && err.message) || "Erro ao renomear.");
      })
      .finally(function () {
        setSavingAction(false);
      });
  }

  function handleTogglePin(note: IdeNoteItem, e?: React.MouseEvent) {
    if (e) e.stopPropagation();
    api
      .put<ApiEnvelope<{ note: IdeNoteItem; notes: IdeNoteItem[] }>>(apiBase, {
        noteId: note.id,
        pinned: !note.pinned,
      })
      .then(function (res) {
        if (res && res.data && Array.isArray(res.data.notes)) {
          setNotes(res.data.notes);
        }
      })
      .catch(function (err) {
        props.onNotice("err", (err && err.message) || "Erro ao fixar item.");
      });
  }

  function handleChangeColor(color: IdeNoteColor) {
    if (!activeNote) return;
    setShowColorPicker(false);
    api
      .put<ApiEnvelope<{ note: IdeNoteItem; notes: IdeNoteItem[] }>>(apiBase, {
        noteId: activeNote.id,
        color: color,
      })
      .then(function (res) {
        if (res && res.data && Array.isArray(res.data.notes)) {
          setNotes(res.data.notes);
        }
      })
      .catch(function (err) {
        props.onNotice("err", (err && err.message) || "Erro ao atualizar cor.");
      });
  }

  function handleDeleteNote(note: IdeNoteItem, e?: React.MouseEvent) {
    if (e) e.stopPropagation();
    var ok = window.confirm(
      'Excluir "' +
        note.title +
        '" permanentemente do Note Block?'
    );
    if (!ok) return;
    api
      .delete<ApiEnvelope<{ notes: IdeNoteItem[] }>>(apiBase, { noteId: note.id })
      .then(function (res) {
        if (res && res.data && Array.isArray(res.data.notes)) {
          setNotes(res.data.notes);
        }
        if (activeNoteId === note.id) {
          setActiveNoteId("");
        }
        props.onNotice("ok", "Item removido do Note Block.");
      })
      .catch(function (err) {
        props.onNotice("err", (err && err.message) || "Erro ao excluir item.");
      });
  }

  function handleAddTask(e: React.FormEvent) {
    e.preventDefault();
    if (!activeNote || activeNote.kind !== "block" || savingAction) return;
    var title = newTaskTitle.trim();
    if (!title) return;
    setSavingAction(true);
    api
      .put<ApiEnvelope<{ note: IdeNoteItem; notes: IdeNoteItem[] }>>(apiBase, {
        noteId: activeNote.id,
        taskAction: "add",
        task: {
          title: title,
          details: newTaskDetails.trim(),
          status: newTaskStatus,
          priority: newTaskPriority,
        },
      })
      .then(function (res) {
        if (res && res.data && Array.isArray(res.data.notes)) {
          setNotes(res.data.notes);
        }
        setNewTaskTitle("");
        setNewTaskDetails("");
        setShowNewTaskDetails(false);
      })
      .catch(function (err) {
        props.onNotice("err", (err && err.message) || "Erro ao adicionar tarefa.");
      })
      .finally(function () {
        setSavingAction(false);
      });
  }

  function handleUpdateTaskStatus(task: IdeNoteTask, nextStatus: IdeTaskStatus) {
    if (!activeNote) return;
    api
      .put<ApiEnvelope<{ note: IdeNoteItem; notes: IdeNoteItem[] }>>(apiBase, {
        noteId: activeNote.id,
        taskAction: "update",
        task: {
          id: task.id,
          status: nextStatus,
        },
      })
      .then(function (res) {
        if (res && res.data && Array.isArray(res.data.notes)) {
          setNotes(res.data.notes);
        }
      })
      .catch(function (err) {
        props.onNotice("err", (err && err.message) || "Erro ao atualizar status da tarefa.");
      });
  }

  function handleSaveTaskEdit(e: React.FormEvent) {
    e.preventDefault();
    if (!activeNote || !editingTaskId || savingAction) return;
    var trimmed = editTaskTitle.trim();
    if (!trimmed) return;
    setSavingAction(true);
    api
      .put<ApiEnvelope<{ note: IdeNoteItem; notes: IdeNoteItem[] }>>(apiBase, {
        noteId: activeNote.id,
        taskAction: "update",
        task: {
          id: editingTaskId,
          title: trimmed,
          details: editTaskDetails,
          status: editTaskStatus,
          priority: editTaskPriority,
        },
      })
      .then(function (res) {
        if (res && res.data && Array.isArray(res.data.notes)) {
          setNotes(res.data.notes);
        }
        setEditingTaskId(null);
      })
      .catch(function (err) {
        props.onNotice("err", (err && err.message) || "Erro ao editar tarefa.");
      })
      .finally(function () {
        setSavingAction(false);
      });
  }

  function handleDeleteTask(taskId: string) {
    if (!activeNote) return;
    api
      .put<ApiEnvelope<{ note: IdeNoteItem; notes: IdeNoteItem[] }>>(apiBase, {
        noteId: activeNote.id,
        taskAction: "delete",
        task: { id: taskId },
      })
      .then(function (res) {
        if (res && res.data && Array.isArray(res.data.notes)) {
          setNotes(res.data.notes);
        }
        if (editingTaskId === taskId) {
          setEditingTaskId(null);
        }
      })
      .catch(function (err) {
        props.onNotice("err", (err && err.message) || "Erro ao remover tarefa.");
      });
  }

  function handleClearDoneTasks() {
    if (!activeNote) return;
    var ok = window.confirm("Remover todas as tarefas concluídas deste bloco?");
    if (!ok) return;
    api
      .put<ApiEnvelope<{ note: IdeNoteItem; notes: IdeNoteItem[] }>>(apiBase, {
        noteId: activeNote.id,
        taskAction: "clear_done",
      })
      .then(function (res) {
        if (res && res.data && Array.isArray(res.data.notes)) {
          setNotes(res.data.notes);
        }
        props.onNotice("ok", "Tarefas concluídas removidas.");
      })
      .catch(function (err) {
        props.onNotice("err", (err && err.message) || "Erro ao limpar tarefas.");
      });
  }

  function handleCopyNoteContent() {
    if (!activeNote) return;
    var textToCopy =
      activeNote.kind === "text"
        ? contentDraft
        : serializeBlockAsMarkdown({ ...activeNote, content: contentDraft });
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      navigator.clipboard
        .writeText(textToCopy)
        .then(function () {
          props.onNotice("ok", "Conteúdo copiado para a área de transferência.");
        })
        .catch(function () {
          props.onNotice("err", "Não foi possível copiar automaticamente.");
        });
    } else {
      props.onNotice("err", "Clipboard indisponível neste navegador.");
    }
  }

  function handleDownloadNote() {
    if (!activeNote) return;
    var fileName = sanitizeExportFileName(
      activeNote.title,
      activeNote.kind === "text" ? ".txt" : ".md"
    );
    var bodyText =
      activeNote.kind === "text"
        ? contentDraft
        : serializeBlockAsMarkdown({ ...activeNote, content: contentDraft });
    var blob = new Blob([bodyText], { type: "text/plain;charset=utf-8" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  function handleExportToProject() {
    if (!activeNote || exporting) return;
    var suggested = sanitizeExportFileName(
      activeNote.title,
      activeNote.kind === "text" ? ".txt" : ".md"
    );
    var targetRelPath = window.prompt(
      "Salvar no workspace do projeto como (caminho relativo):",
      suggested
    );
    if (!targetRelPath || !targetRelPath.trim()) return;
    var cleanRel = targetRelPath.trim().replace(/^\/+/, "");
    var bodyText =
      activeNote.kind === "text"
        ? contentDraft
        : serializeBlockAsMarkdown({ ...activeNote, content: contentDraft });
    setExporting(true);
    api
      .put<ApiEnvelope<any>>(
        "/ide/" + encodeURIComponent(props.serviceId) + "/files/content",
        { path: cleanRel, content: bodyText }
      )
      .then(function () {
        props.onNotice("ok", 'Arquivo "' + cleanRel + '" salvo no projeto.');
        if (props.onExportedFile) {
          props.onExportedFile(cleanRel);
        }
      })
      .catch(function (err) {
        props.onNotice("err", (err && err.message) || "Erro ao salvar arquivo no projeto.");
      })
      .finally(function () {
        setExporting(false);
      });
  }

  // Estatísticas globais
  var totalPending = 0;
  var totalInProgress = 0;
  var totalDone = 0;
  var totalBlocks = 0;
  var totalTextFiles = 0;
  for (var si = 0; si < notes.length; si++) {
    var nItem = notes[si];
    if (nItem.kind === "text") {
      totalTextFiles++;
    } else {
      totalBlocks++;
      for (var ti = 0; ti < nItem.tasks.length; ti++) {
        var st = nItem.tasks[ti].status;
        if (st === "done") totalDone++;
        else if (st === "in_progress") totalInProgress++;
        else totalPending++;
      }
    }
  }

  // Filtra lista
  var lowerSearch = searchQuery.trim().toLowerCase();
  var filteredNotes = notes.filter(function (item) {
    if (kindFilter !== "all" && item.kind !== kindFilter) return false;
    if (!lowerSearch) return true;
    if (item.title.toLowerCase().indexOf(lowerSearch) !== -1) return true;
    if (item.content && item.content.toLowerCase().indexOf(lowerSearch) !== -1) return true;
    for (var k = 0; k < item.tasks.length; k++) {
      if (item.tasks[k].title.toLowerCase().indexOf(lowerSearch) !== -1) return true;
      if (item.tasks[k].details.toLowerCase().indexOf(lowerSearch) !== -1) return true;
    }
    return false;
  });

  // =========================================================================
  // RENDER: DETALHE / EDITOR DE UM ITEM (BLOCO OU ARQUIVO DE TEXTO)
  // =========================================================================
  if (activeNote) {
    var noteAccent = getColorHex(activeNote.color);
    var blockPending = 0;
    var blockInProgress = 0;
    var blockDone = 0;
    for (var bi = 0; bi < activeNote.tasks.length; bi++) {
      var bst = activeNote.tasks[bi].status;
      if (bst === "done") blockDone++;
      else if (bst === "in_progress") blockInProgress++;
      else blockPending++;
    }
    var blockTotal = activeNote.tasks.length;
    var blockPct = blockTotal > 0 ? Math.round((blockDone / blockTotal) * 100) : 0;
    var visibleTasks = activeNote.tasks.filter(function (t) {
      return taskStatusFilter === "all" || t.status === taskStatusFilter;
    });

    return (
      <div className="ide-notes-root">
        <div
          className="ide-sidebar-header clearfix"
          style={{ borderLeft: "3px solid " + noteAccent }}
        >
          <button
            type="button"
            className="ide-icon-btn ide-notes-back-btn"
            title="Voltar à lista"
            onClick={handleBackToList}
          >
            ←
          </button>
          <span className="ide-sidebar-title ide-notes-detail-heading" title={activeNote.title}>
            {activeNote.kind === "text" ? "TXT" : "BLOCO"} · {activeNote.title}
          </span>
          <div className="ide-sidebar-actions">
            <button
              type="button"
              className={"ide-icon-btn" + (activeNote.pinned ? " is-active" : "")}
              title={activeNote.pinned ? "Desafixar" : "Fixar no topo"}
              onClick={function () {
                handleTogglePin(activeNote!);
              }}
            >
              ★
            </button>
            <button
              type="button"
              className="ide-icon-btn"
              title="Cor do marcador"
              onClick={function () {
                setShowColorPicker(!showColorPicker);
              }}
            >
              ●
            </button>
            <button
              type="button"
              className="ide-icon-btn"
              title="Renomear"
              onClick={function () {
                setRenameDraft(activeNote!.title);
                setRenamingTitle(!renamingTitle);
              }}
            >
              ✎
            </button>
            <button
              type="button"
              className="ide-icon-btn"
              title="Excluir"
              onClick={function () {
                handleDeleteNote(activeNote!);
              }}
            >
              ✕
            </button>
          </div>
        </div>

        {/* Barra de renomear / cor (opcional) */}
        {renamingTitle ? (
          <form className="ide-notes-inline-bar clearfix" onSubmit={handleRenameSubmit}>
            <input
              type="text"
              className="ide-panel-input ide-notes-rename-input"
              value={renameDraft}
              onChange={function (e) {
                setRenameDraft(e.target.value);
              }}
              maxLength={120}
              autoFocus
            />
            <button type="submit" className="ide-icon-btn" title="Confirmar" disabled={savingAction}>
              ✓
            </button>
            <button
              type="button"
              className="ide-icon-btn"
              title="Cancelar"
              onClick={function () {
                setRenamingTitle(false);
              }}
            >
              ✕
            </button>
          </form>
        ) : null}

        {showColorPicker ? (
          <div className="ide-notes-color-bar">
            {NOTE_COLORS.map(function (c) {
              return (
                <button
                  key={c.id}
                  type="button"
                  className={
                    "ide-notes-color-dot" + (activeNote!.color === c.id ? " is-selected" : "")
                  }
                  style={{ backgroundColor: c.hex }}
                  title={c.label}
                  onClick={function () {
                    handleChangeColor(c.id);
                  }}
                />
              );
            })}
          </div>
        ) : null}

        {/* Barra de ações rápidas (Copiar, Baixar, Salvar no projeto, Estado de salvamento) */}
        <div className="ide-notes-action-strip clearfix">
          <div className="ide-notes-action-left">
            <button
              type="button"
              className="ide-notes-mini-btn"
              title="Copiar conteúdo"
              onClick={handleCopyNoteContent}
            >
              Copiar
            </button>
            <button
              type="button"
              className="ide-notes-mini-btn"
              title="Baixar arquivo"
              onClick={handleDownloadNote}
            >
              Baixar
            </button>
            <button
              type="button"
              className="ide-notes-mini-btn"
              title="Exportar para o workspace do serviço"
              disabled={exporting}
              onClick={handleExportToProject}
            >
              {exporting ? "Salvando..." : "Salvar no projeto"}
            </button>
          </div>
          <span
            className={
              "ide-notes-save-pill" +
              (contentSaveState === "saving"
                ? " is-saving"
                : contentSaveState === "dirty"
                  ? " is-dirty"
                  : "")
            }
          >
            {contentSaveState === "saving"
              ? "Salvando..."
              : contentSaveState === "dirty"
                ? "Editando"
                : "Salvo"}
          </span>
        </div>

        {/* MODO 1: ARQUIVO DE TEXTO */}
        {activeNote.kind === "text" ? (
          <div className="ide-notes-text-editor-wrap">
            <textarea
              className="ide-notes-text-area"
              value={contentDraft}
              onChange={function (e) {
                handleContentChange(e.target.value);
              }}
              onKeyDown={function (e) {
                if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
                  e.preventDefault();
                  if (autosaveTimerRef.current !== null) {
                    window.clearTimeout(autosaveTimerRef.current);
                    autosaveTimerRef.current = null;
                  }
                  void flushContentSave(activeNote!.id, contentDraftRef.current);
                }
              }}
              placeholder="Escreva suas anotações, comandos, rascunhos ou texto livre aqui... (salva automaticamente / Ctrl+S)"
              spellCheck={false}
            />
            <div className="ide-notes-text-footer clearfix">
              <span>{countLines(contentDraft)} linha(s)</span>
              <span className="ide-notes-text-footer-right">
                {contentDraft.length} caractere(s)
              </span>
            </div>
          </div>
        ) : (
          /* MODO 2: BLOCO DE TAREFAS E INFORMAÇÕES */
          <div className="ide-notes-block-body">
            {/* Progresso do bloco */}
            <div className="ide-notes-progress-box">
              <div className="ide-notes-progress-meta clearfix">
                <span>
                  {blockDone}/{blockTotal} concluída(s)
                </span>
                <span className="ide-notes-progress-pct">{blockPct}%</span>
              </div>
              <div className="ide-notes-progress-track">
                <div
                  className="ide-notes-progress-fill"
                  style={{ width: blockPct + "%", backgroundColor: noteAccent }}
                />
              </div>
            </div>

            {/* Nota / descrição livre do bloco */}
            <div className="ide-notes-info-section">
              <button
                type="button"
                className="ide-notes-collapse-btn"
                onClick={function () {
                  setShowBlockInfoBox(!showBlockInfoBox);
                }}
              >
                {showBlockInfoBox ? "▾" : "▸"} Informações / Anotações do bloco
              </button>
              {showBlockInfoBox ? (
                <textarea
                  className="ide-panel-input ide-notes-block-memo"
                  rows={4}
                  value={contentDraft}
                  onChange={function (e) {
                    handleContentChange(e.target.value);
                  }}
                  placeholder="Guarde contexto, URLs, comandos ou observações deste bloco..."
                />
              ) : null}
            </div>

            {/* Formulário de nova tarefa */}
            <form className="ide-notes-new-task-form" onSubmit={handleAddTask}>
              <input
                type="text"
                className="ide-panel-input ide-notes-task-input"
                placeholder="Nova tarefa..."
                value={newTaskTitle}
                onChange={function (e) {
                  setNewTaskTitle(e.target.value);
                }}
                maxLength={240}
              />
              {showNewTaskDetails ? (
                <textarea
                  className="ide-panel-input ide-notes-task-details-input"
                  rows={2}
                  placeholder="Detalhes ou anotações da tarefa (opcional)..."
                  value={newTaskDetails}
                  onChange={function (e) {
                    setNewTaskDetails(e.target.value);
                  }}
                  maxLength={4000}
                />
              ) : null}
              <div className="ide-notes-new-task-controls clearfix">
                <select
                  className="ide-panel-input ide-notes-mini-select"
                  value={newTaskStatus}
                  onChange={function (e) {
                    setNewTaskStatus(e.target.value as IdeTaskStatus);
                  }}
                  title="Status inicial"
                >
                  <option value="pending">Pendente</option>
                  <option value="in_progress">Andamento</option>
                  <option value="done">Concluída</option>
                </select>
                <select
                  className="ide-panel-input ide-notes-mini-select"
                  value={newTaskPriority}
                  onChange={function (e) {
                    setNewTaskPriority(e.target.value as IdeTaskPriority);
                  }}
                  title="Prioridade"
                >
                  <option value="low">Baixa</option>
                  <option value="medium">Média</option>
                  <option value="high">Alta</option>
                </select>
                <button
                  type="button"
                  className="ide-notes-mini-btn"
                  title="Adicionar descrição"
                  onClick={function () {
                    setShowNewTaskDetails(!showNewTaskDetails);
                  }}
                >
                  {showNewTaskDetails ? "- Desc" : "+ Desc"}
                </button>
                <button
                  type="submit"
                  className="ide-panel-btn ide-notes-add-task-btn"
                  disabled={savingAction || !newTaskTitle.trim()}
                >
                  + Tarefa
                </button>
              </div>
            </form>

            {/* Filtro por status das tarefas */}
            <div className="ide-notes-status-filters clearfix">
              <button
                type="button"
                className={
                  "ide-notes-filter-pill" + (taskStatusFilter === "all" ? " is-active" : "")
                }
                onClick={function () {
                  setTaskStatusFilter("all");
                }}
              >
                Todas ({blockTotal})
              </button>
              <button
                type="button"
                className={
                  "ide-notes-filter-pill" + (taskStatusFilter === "pending" ? " is-active" : "")
                }
                onClick={function () {
                  setTaskStatusFilter("pending");
                }}
              >
                Pend. ({blockPending})
              </button>
              <button
                type="button"
                className={
                  "ide-notes-filter-pill" +
                  (taskStatusFilter === "in_progress" ? " is-active" : "")
                }
                onClick={function () {
                  setTaskStatusFilter("in_progress");
                }}
              >
                Andam. ({blockInProgress})
              </button>
              <button
                type="button"
                className={
                  "ide-notes-filter-pill" + (taskStatusFilter === "done" ? " is-active" : "")
                }
                onClick={function () {
                  setTaskStatusFilter("done");
                }}
              >
                Feitas ({blockDone})
              </button>
              {blockDone > 0 ? (
                <button
                  type="button"
                  className="ide-notes-clear-done-btn"
                  title="Limpar tarefas concluídas"
                  onClick={handleClearDoneTasks}
                >
                  Limpar feitas
                </button>
              ) : null}
            </div>

            {/* Lista de tarefas */}
            {visibleTasks.length === 0 ? (
              <div className="ide-notes-empty">
                {blockTotal === 0
                  ? "Nenhuma tarefa neste bloco ainda. Adicione a primeira acima."
                  : "Nenhuma tarefa com este filtro."}
              </div>
            ) : (
              <div className="ide-notes-task-list">
                {visibleTasks.map(function (task) {
                  var isEditing = editingTaskId === task.id;
                  if (isEditing) {
                    return (
                      <form
                        key={task.id}
                        className="ide-notes-task-card is-editing"
                        onSubmit={handleSaveTaskEdit}
                      >
                        <input
                          type="text"
                          className="ide-panel-input ide-notes-task-input"
                          value={editTaskTitle}
                          onChange={function (e) {
                            setEditTaskTitle(e.target.value);
                          }}
                          maxLength={240}
                          autoFocus
                        />
                        <textarea
                          className="ide-panel-input ide-notes-task-details-input"
                          rows={2}
                          placeholder="Detalhes..."
                          value={editTaskDetails}
                          onChange={function (e) {
                            setEditTaskDetails(e.target.value);
                          }}
                          maxLength={4000}
                        />
                        <div className="ide-notes-new-task-controls clearfix">
                          <select
                            className="ide-panel-input ide-notes-mini-select"
                            value={editTaskStatus}
                            onChange={function (e) {
                              setEditTaskStatus(e.target.value as IdeTaskStatus);
                            }}
                          >
                            <option value="pending">Pendente</option>
                            <option value="in_progress">Andamento</option>
                            <option value="done">Concluída</option>
                          </select>
                          <select
                            className="ide-panel-input ide-notes-mini-select"
                            value={editTaskPriority}
                            onChange={function (e) {
                              setEditTaskPriority(e.target.value as IdeTaskPriority);
                            }}
                          >
                            <option value="low">Baixa</option>
                            <option value="medium">Média</option>
                            <option value="high">Alta</option>
                          </select>
                          <button
                            type="button"
                            className="ide-notes-mini-btn"
                            onClick={function () {
                              setEditingTaskId(null);
                            }}
                          >
                            Cancelar
                          </button>
                          <button
                            type="submit"
                            className="ide-panel-btn ide-notes-add-task-btn"
                            disabled={savingAction}
                          >
                            Salvar
                          </button>
                        </div>
                      </form>
                    );
                  }

                  return (
                    <div
                      key={task.id}
                      className={
                        "ide-notes-task-card is-status-" + task.status
                      }
                    >
                      <div className="ide-notes-task-head clearfix">
                        <button
                          type="button"
                          className={"ide-notes-status-badge is-" + task.status}
                          title="Clique para alternar o status (Pendente → Andamento → Concluída)"
                          onClick={function () {
                            handleUpdateTaskStatus(task, getNextStatus(task.status));
                          }}
                        >
                          {getStatusLabel(task.status)}
                        </button>
                        <span className={"ide-notes-prio-badge is-" + task.priority}>
                          {getPriorityLabel(task.priority)}
                        </span>
                        <div className="ide-notes-task-btns">
                          <button
                            type="button"
                            className="ide-icon-btn"
                            title="Editar tarefa"
                            onClick={function () {
                              setEditingTaskId(task.id);
                              setEditTaskTitle(task.title);
                              setEditTaskDetails(task.details || "");
                              setEditTaskStatus(task.status);
                              setEditTaskPriority(task.priority);
                            }}
                          >
                            ✎
                          </button>
                          <button
                            type="button"
                            className="ide-icon-btn"
                            title="Remover tarefa"
                            onClick={function () {
                              handleDeleteTask(task.id);
                            }}
                          >
                            ✕
                          </button>
                        </div>
                      </div>
                      <div
                        className={
                          "ide-notes-task-title" + (task.status === "done" ? " is-done" : "")
                        }
                      >
                        {task.title}
                      </div>
                      {task.details ? (
                        <div className="ide-notes-task-details">{task.details}</div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    );
  }

  // =========================================================================
  // RENDER: LISTA PRINCIPAL DE BLOCOS E ARQUIVOS DE TEXTO
  // =========================================================================
  return (
    <div className="ide-notes-root">
      <div className="ide-sidebar-header clearfix">
        <span className="ide-sidebar-title">Note Block</span>
        <div className="ide-sidebar-actions">
          <button
            type="button"
            className="ide-notes-header-cta"
            title="Criar novo Bloco de tarefas e notas"
            onClick={function () {
              setCreatingKind("block");
              setNewNoteTitle("");
              setNewNoteColor("blue");
            }}
          >
            + Bloco
          </button>
          <button
            type="button"
            className="ide-notes-header-cta"
            title="Criar novo Arquivo de Texto"
            onClick={function () {
              setCreatingKind("text");
              setNewNoteTitle("");
              setNewNoteColor("green");
            }}
          >
            + Texto
          </button>
        </div>
      </div>

      <div className="ide-notes-list-body">
        {/* Resumo global */}
        <div className="ide-notes-summary-bar">
          <span className="ide-notes-stat-chip is-pending">
            Pend: <strong>{totalPending}</strong>
          </span>
          <span className="ide-notes-stat-chip is-progress">
            Andam: <strong>{totalInProgress}</strong>
          </span>
          <span className="ide-notes-stat-chip is-done">
            Feitas: <strong>{totalDone}</strong>
          </span>
          <span className="ide-notes-stat-chip">
            Textos: <strong>{totalTextFiles}</strong>
          </span>
        </div>

        {/* Formulário de criação */}
        {creatingKind ? (
          <form className="ide-notes-create-card" onSubmit={handleCreateNote}>
            <div className="ide-notes-create-title">
              {creatingKind === "text" ? "Novo Arquivo de Texto" : "Novo Bloco de Notas/Tarefas"}
            </div>
            <input
              type="text"
              className="ide-panel-input ide-notes-task-input"
              placeholder={
                creatingKind === "text"
                  ? "Ex: anotacoes.txt, comandos.md..."
                  : "Ex: Sprint atual, Bugs, Ideias..."
              }
              value={newNoteTitle}
              onChange={function (e) {
                setNewNoteTitle(e.target.value);
              }}
              maxLength={120}
              autoFocus
            />
            <div className="ide-notes-create-colors">
              {NOTE_COLORS.map(function (c) {
                return (
                  <button
                    key={c.id}
                    type="button"
                    className={
                      "ide-notes-color-dot" + (newNoteColor === c.id ? " is-selected" : "")
                    }
                    style={{ backgroundColor: c.hex }}
                    title={c.label}
                    onClick={function () {
                      setNewNoteColor(c.id);
                    }}
                  />
                );
              })}
            </div>
            <div className="ide-notes-create-actions clearfix">
              <button
                type="button"
                className="ide-notes-mini-btn"
                onClick={function () {
                  setCreatingKind(null);
                }}
              >
                Cancelar
              </button>
              <button
                type="submit"
                className="ide-panel-btn ide-notes-add-task-btn"
                disabled={savingAction}
              >
                {savingAction ? "Criando..." : "Criar"}
              </button>
            </div>
          </form>
        ) : null}

        {/* Filtro de tipo + busca */}
        <div className="ide-ovsx-tabs ide-notes-kind-tabs">
          <button
            type="button"
            className={"ide-ovsx-tab-btn" + (kindFilter === "all" ? " is-active" : "")}
            onClick={function () {
              setKindFilter("all");
            }}
          >
            Todos ({notes.length})
          </button>
          <button
            type="button"
            className={"ide-ovsx-tab-btn" + (kindFilter === "block" ? " is-active" : "")}
            onClick={function () {
              setKindFilter("block");
            }}
          >
            Blocos ({totalBlocks})
          </button>
          <button
            type="button"
            className={"ide-ovsx-tab-btn" + (kindFilter === "text" ? " is-active" : "")}
            onClick={function () {
              setKindFilter("text");
            }}
          >
            Textos ({totalTextFiles})
          </button>
        </div>

        <div className="ide-notes-search-wrap">
          <input
            type="text"
            className="ide-panel-input"
            placeholder="Filtrar blocos, tarefas ou textos..."
            value={searchQuery}
            onChange={function (e) {
              setSearchQuery(e.target.value);
            }}
          />
        </div>

        {loading ? (
          <div className="ide-notes-empty">Carregando Note Block...</div>
        ) : filteredNotes.length === 0 ? (
          <div className="ide-notes-empty">
            {notes.length === 0
              ? 'Nenhum bloco ou texto salvo ainda. Use "+ Bloco" para tarefas/notas ou "+ Texto" para criar um arquivo de texto.'
              : "Nenhum item encontrado para o filtro atual."}
          </div>
        ) : (
          <div className="ide-notes-cards">
            {filteredNotes.map(function (item) {
              var accent = getColorHex(item.color);
              var pend = 0;
              var prog = 0;
              var done = 0;
              for (var k = 0; k < item.tasks.length; k++) {
                var ts = item.tasks[k].status;
                if (ts === "done") done++;
                else if (ts === "in_progress") prog++;
                else pend++;
              }
              var total = item.tasks.length;
              var pct = total > 0 ? Math.round((done / total) * 100) : 0;
              var preview = getPreviewSnippet(item.content);

              return (
                <div
                  key={item.id}
                  className="ide-notes-card"
                  style={{ borderLeft: "3px solid " + accent }}
                  onClick={function () {
                    setActiveNoteId(item.id);
                  }}
                >
                  <div className="ide-notes-card-head clearfix">
                    <span
                      className={
                        "ide-notes-kind-badge" +
                        (item.kind === "text" ? " is-text" : " is-block")
                      }
                    >
                      {item.kind === "text" ? "TXT" : "BLOCO"}
                    </span>
                    <span className="ide-notes-card-title" title={item.title}>
                      {item.pinned ? "★ " : ""}
                      {item.title}
                    </span>
                    <div className="ide-notes-card-actions">
                      <button
                        type="button"
                        className={"ide-icon-btn" + (item.pinned ? " is-active" : "")}
                        title={item.pinned ? "Desafixar" : "Fixar"}
                        onClick={function (e) {
                          handleTogglePin(item, e);
                        }}
                      >
                        ★
                      </button>
                      <button
                        type="button"
                        className="ide-icon-btn"
                        title="Excluir"
                        onClick={function (e) {
                          handleDeleteNote(item, e);
                        }}
                      >
                        ✕
                      </button>
                    </div>
                  </div>

                  {item.kind === "block" ? (
                    <>
                      <div className="ide-notes-card-meta">
                        {total === 0 ? (
                          <span>Sem tarefas ainda</span>
                        ) : (
                          <span>
                            {pend} pend · {prog} andam · {done}/{total} feitas
                          </span>
                        )}
                      </div>
                      {total > 0 ? (
                        <div className="ide-notes-progress-track is-mini">
                          <div
                            className="ide-notes-progress-fill"
                            style={{ width: pct + "%", backgroundColor: accent }}
                          />
                        </div>
                      ) : null}
                      {preview ? (
                        <div className="ide-notes-card-preview">{preview}</div>
                      ) : null}
                    </>
                  ) : (
                    <>
                      <div className="ide-notes-card-meta">
                        {countLines(item.content)} linha(s) · {item.content.length} chars
                      </div>
                      {preview ? (
                        <div className="ide-notes-card-preview">{preview}</div>
                      ) : (
                        <div className="ide-notes-card-preview is-muted">
                          Arquivo de texto vazio
                        </div>
                      )}
                    </>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
