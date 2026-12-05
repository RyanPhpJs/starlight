import { RouteError } from "@app/router";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { getWorkspaceLspDir } from "./workspaces";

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

const MAX_NOTES_PER_SERVICE = 200;
const MAX_TASKS_PER_BLOCK = 250;
const MAX_TITLE_LENGTH = 120;
const MAX_CONTENT_LENGTH = 512 * 1024; // 512 KiB por arquivo de texto
const MAX_TASK_TITLE_LENGTH = 240;
const MAX_TASK_DETAILS_LENGTH = 4000;

const VALID_COLORS = new Set<IdeNoteColor>([
  "default",
  "blue",
  "green",
  "amber",
  "purple",
  "red",
]);

function notesFilePath(workspaceId: string, serviceId: string): string {
  const safeSvc = serviceId.replace(/[^a-zA-Z0-9_-]/g, "");
  return path.join(getWorkspaceLspDir(workspaceId), `notes-${safeSvc}.json`);
}

function generateId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
}

function sanitizeKind(raw: unknown): IdeNoteKind {
  return raw === "text" ? "text" : "block";
}

function sanitizeStatus(raw: unknown): IdeTaskStatus {
  if (raw === "in_progress" || raw === "done") return raw;
  return "pending";
}

function sanitizePriority(raw: unknown): IdeTaskPriority {
  if (raw === "low" || raw === "high") return raw;
  return "medium";
}

function sanitizeColor(raw: unknown): IdeNoteColor {
  if (typeof raw === "string" && VALID_COLORS.has(raw as IdeNoteColor)) {
    return raw as IdeNoteColor;
  }
  return "default";
}

function sanitizeTask(raw: any, now: number): IdeNoteTask | null {
  if (!raw || typeof raw !== "object") return null;
  const title = typeof raw.title === "string" ? raw.title.trim().slice(0, MAX_TASK_TITLE_LENGTH) : "";
  if (!title) return null;
  const details =
    typeof raw.details === "string" ? raw.details.slice(0, MAX_TASK_DETAILS_LENGTH) : "";
  const id =
    typeof raw.id === "string" && raw.id.trim()
      ? raw.id.trim().slice(0, 64)
      : generateId("task");
  return {
    id,
    title,
    details,
    status: sanitizeStatus(raw.status),
    priority: sanitizePriority(raw.priority),
    createdAt:
      typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt) ? raw.createdAt : now,
    updatedAt:
      typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : now,
  };
}

function sanitizeNote(raw: any, now: number): IdeNoteItem | null {
  if (!raw || typeof raw !== "object") return null;
  const kind = sanitizeKind(raw.kind);
  const defaultTitle = kind === "text" ? "anotacao.txt" : "Novo Bloco";
  const title =
    typeof raw.title === "string" && raw.title.trim()
      ? raw.title.trim().slice(0, MAX_TITLE_LENGTH)
      : defaultTitle;
  const content =
    typeof raw.content === "string" ? raw.content.slice(0, MAX_CONTENT_LENGTH) : "";
  const tasks: IdeNoteTask[] = [];
  if (kind === "block" && Array.isArray(raw.tasks)) {
    for (const item of raw.tasks) {
      if (tasks.length >= MAX_TASKS_PER_BLOCK) break;
      const clean = sanitizeTask(item, now);
      if (clean) tasks.push(clean);
    }
  }
  const id =
    typeof raw.id === "string" && raw.id.trim()
      ? raw.id.trim().slice(0, 64)
      : generateId(kind === "text" ? "txt" : "blk");

  return {
    id,
    kind,
    title,
    content,
    tasks,
    pinned: Boolean(raw.pinned),
    color: sanitizeColor(raw.color),
    createdAt:
      typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt) ? raw.createdAt : now,
    updatedAt:
      typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : now,
  };
}

function sortNotes(notes: IdeNoteItem[]): IdeNoteItem[] {
  return notes.slice().sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return b.updatedAt - a.updatedAt;
  });
}

export function listIdeNotes(workspaceId: string, serviceId: string): IdeNoteItem[] {
  try {
    const file = notesFilePath(workspaceId, serviceId);
    if (!fs.existsSync(file)) return [];
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Array.isArray(parsed)) return [];
    const now = Date.now();
    const out: IdeNoteItem[] = [];
    for (const item of parsed) {
      if (out.length >= MAX_NOTES_PER_SERVICE) break;
      const clean = sanitizeNote(item, now);
      if (clean) out.push(clean);
    }
    return sortNotes(out);
  } catch {
    return [];
  }
}

async function writeIdeNotes(
  workspaceId: string,
  serviceId: string,
  notes: IdeNoteItem[]
): Promise<IdeNoteItem[]> {
  const dir = getWorkspaceLspDir(workspaceId);
  await fsp.mkdir(dir, { recursive: true });
  const file = notesFilePath(workspaceId, serviceId);
  const tmpFile = `${file}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  const sorted = sortNotes(notes).slice(0, MAX_NOTES_PER_SERVICE);
  await fsp.writeFile(tmpFile, JSON.stringify(sorted, null, 2) + "\n", "utf8");
  await fsp.rename(tmpFile, file);
  return sorted;
}

export async function createIdeNote(
  workspaceId: string,
  serviceId: string,
  input: {
    kind: IdeNoteKind;
    title?: string;
    content?: string;
    color?: IdeNoteColor;
    pinned?: boolean;
  }
): Promise<{ note: IdeNoteItem; notes: IdeNoteItem[] }> {
  const notes = listIdeNotes(workspaceId, serviceId);
  if (notes.length >= MAX_NOTES_PER_SERVICE) {
    throw new RouteError(
      400,
      `Limite máximo de ${MAX_NOTES_PER_SERVICE} notas/blocos atingido para este serviço.`
    );
  }

  const now = Date.now();
  const kind = sanitizeKind(input.kind);
  const rawTitle = (input.title || "").trim();
  const title = rawTitle
    ? rawTitle.slice(0, MAX_TITLE_LENGTH)
    : kind === "text"
      ? `nota-${notes.filter((n) => n.kind === "text").length + 1}.txt`
      : `Bloco ${notes.filter((n) => n.kind === "block").length + 1}`;

  const note: IdeNoteItem = {
    id: generateId(kind === "text" ? "txt" : "blk"),
    kind,
    title,
    content: typeof input.content === "string" ? input.content.slice(0, MAX_CONTENT_LENGTH) : "",
    tasks: [],
    pinned: Boolean(input.pinned),
    color: sanitizeColor(input.color),
    createdAt: now,
    updatedAt: now,
  };

  notes.unshift(note);
  const saved = await writeIdeNotes(workspaceId, serviceId, notes);
  return { note, notes: saved };
}

export interface UpdateIdeNoteInput {
  noteId: string;
  title?: string;
  content?: string;
  pinned?: boolean;
  color?: IdeNoteColor;
  taskAction?: "add" | "update" | "delete" | "clear_done";
  task?: {
    id?: string;
    title?: string;
    details?: string;
    status?: IdeTaskStatus;
    priority?: IdeTaskPriority;
  };
}

export async function updateIdeNote(
  workspaceId: string,
  serviceId: string,
  input: UpdateIdeNoteInput
): Promise<{ note: IdeNoteItem; notes: IdeNoteItem[] }> {
  const notes = listIdeNotes(workspaceId, serviceId);
  const idx = notes.findIndex((n) => n.id === input.noteId);
  if (idx === -1) {
    throw new RouteError(404, "Bloco ou arquivo de texto não encontrado.");
  }

  const now = Date.now();
  const current = { ...notes[idx], tasks: notes[idx].tasks.map((t) => ({ ...t })) };

  if (typeof input.title === "string") {
    const trimmed = input.title.trim().slice(0, MAX_TITLE_LENGTH);
    if (!trimmed) {
      throw new RouteError(400, "O título não pode ficar vazio.");
    }
    current.title = trimmed;
  }

  if (typeof input.content === "string") {
    if (input.content.length > MAX_CONTENT_LENGTH) {
      throw new RouteError(400, "O conteúdo excede o limite máximo de 512 KB.");
    }
    current.content = input.content;
  }

  if (typeof input.pinned === "boolean") {
    current.pinned = input.pinned;
  }

  if (input.color !== undefined) {
    current.color = sanitizeColor(input.color);
  }

  if (input.taskAction) {
    if (current.kind !== "block") {
      throw new RouteError(400, "Tarefas só podem ser gerenciadas em itens do tipo Bloco.");
    }

    if (input.taskAction === "add") {
      if (current.tasks.length >= MAX_TASKS_PER_BLOCK) {
        throw new RouteError(
          400,
          `Limite máximo de ${MAX_TASKS_PER_BLOCK} tarefas por bloco atingido.`
        );
      }
      const title = (input.task?.title || "").trim().slice(0, MAX_TASK_TITLE_LENGTH);
      if (!title) {
        throw new RouteError(400, "Informe o título da tarefa.");
      }
      const newTask: IdeNoteTask = {
        id: generateId("task"),
        title,
        details: (input.task?.details || "").slice(0, MAX_TASK_DETAILS_LENGTH),
        status: sanitizeStatus(input.task?.status),
        priority: sanitizePriority(input.task?.priority),
        createdAt: now,
        updatedAt: now,
      };
      current.tasks.unshift(newTask);
    } else if (input.taskAction === "update") {
      const taskId = (input.task?.id || "").trim();
      const tIdx = current.tasks.findIndex((t) => t.id === taskId);
      if (tIdx === -1) {
        throw new RouteError(404, "Tarefa não encontrada neste bloco.");
      }
      const existing = current.tasks[tIdx];
      if (typeof input.task?.title === "string") {
        const nextTitle = input.task.title.trim().slice(0, MAX_TASK_TITLE_LENGTH);
        if (!nextTitle) {
          throw new RouteError(400, "O título da tarefa não pode ficar vazio.");
        }
        existing.title = nextTitle;
      }
      if (typeof input.task?.details === "string") {
        existing.details = input.task.details.slice(0, MAX_TASK_DETAILS_LENGTH);
      }
      if (input.task?.status !== undefined) {
        existing.status = sanitizeStatus(input.task.status);
      }
      if (input.task?.priority !== undefined) {
        existing.priority = sanitizePriority(input.task.priority);
      }
      existing.updatedAt = now;
    } else if (input.taskAction === "delete") {
      const taskId = (input.task?.id || "").trim();
      current.tasks = current.tasks.filter((t) => t.id !== taskId);
    } else if (input.taskAction === "clear_done") {
      current.tasks = current.tasks.filter((t) => t.status !== "done");
    }
  }

  current.updatedAt = now;
  notes[idx] = current;
  const saved = await writeIdeNotes(workspaceId, serviceId, notes);
  return { note: current, notes: saved };
}

export async function deleteIdeNote(
  workspaceId: string,
  serviceId: string,
  noteId: string
): Promise<IdeNoteItem[]> {
  const notes = listIdeNotes(workspaceId, serviceId);
  const filtered = notes.filter((n) => n.id !== noteId);
  return await writeIdeNotes(workspaceId, serviceId, filtered);
}
