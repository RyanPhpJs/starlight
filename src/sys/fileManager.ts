import { RouteError } from "@app/router";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import {
  DEFAULT_CONTAINER_WORKDIR,
  findAppServiceFastMetaByServiceId,
  getAppServiceFastMeta,
  type AppServiceFastMeta,
} from "./appServices";

export type FilePreviewKind = "directory" | "text" | "image" | "video" | "binary";

export interface FileManagerEntry {
  name: string;
  relativePath: string;
  displayPath: string;
  isDirectory: boolean;
  size: number;
  mtimeMs: number;
  kind: FilePreviewKind;
}

export interface FileListResult {
  serviceId: string;
  serviceName: string;
  displayRoot: string;
  currentRelativePath: string;
  currentDisplayPath: string;
  entries: FileManagerEntry[];
}

const IMAGE_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".svg",
  ".bmp",
  ".ico",
  ".avif",
]);

const VIDEO_EXTS = new Set([".mp4", ".webm", ".ogg", ".ogv", ".mov", ".m4v"]);

const TEXT_EXTS = new Set([
  ".txt",
  ".md",
  ".markdown",
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".jsx",
  ".json",
  ".jsonc",
  ".css",
  ".scss",
  ".sass",
  ".less",
  ".html",
  ".htm",
  ".xml",
  ".yml",
  ".yaml",
  ".toml",
  ".ini",
  ".env",
  ".sh",
  ".bash",
  ".zsh",
  ".py",
  ".rb",
  ".php",
  ".java",
  ".c",
  ".cpp",
  ".h",
  ".hpp",
  ".go",
  ".rs",
  ".sql",
  ".graphql",
  ".gql",
  ".prisma",
  ".zmodel",
  ".svelte",
  ".vue",
  ".astro",
  ".sol",
  ".elm",
  ".purs",
  ".vim",
  ".awk",
  ".dot",
  ".gv",
  ".zig",
  ".lua",
  ".ps1",
  ".bat",
  ".r",
  ".log",
  ".conf",
  ".cfg",
  ".csv",
  ".gitignore",
  ".dockerignore",
  ".editorconfig",
]);

const TEXT_FILENAMES = new Set([
  "dockerfile",
  "makefile",
  "readme",
  "license",
  ".env",
  ".gitignore",
  ".dockerignore",
  ".npmrc",
  "procfile",
]);

const HIDDEN_INTERNAL_ROOT_ENTRIES = new Set([".certs"]);

export function detectFileKind(name: string, isDirectory: boolean): FilePreviewKind {
  if (isDirectory) return "directory";
  const lower = name.toLowerCase();
  if (TEXT_FILENAMES.has(lower)) return "text";
  const ext = path.extname(lower);
  if (IMAGE_EXTS.has(ext)) return "image";
  if (VIDEO_EXTS.has(ext)) return "video";
  if (TEXT_EXTS.has(ext)) return "text";
  return "binary";
}

function normalizeRelativeInput(rawPath: string | undefined, displayRoot: string): string {
  let cleaned = (rawPath || "").replace(/\\/g, "/").trim();
  if (!cleaned || cleaned === "/" || cleaned === ".") return "";

  const normalizedRoot = (displayRoot || DEFAULT_CONTAINER_WORKDIR).replace(/\/+$/, "");
  if (cleaned === normalizedRoot) return "";
  if (cleaned.startsWith(normalizedRoot + "/")) {
    cleaned = cleaned.slice(normalizedRoot.length + 1);
  }

  cleaned = cleaned.replace(/^\/+/, "").replace(/\/+$/, "");
  if (!cleaned || cleaned === ".") return "";

  if (cleaned.includes("\0")) {
    throw new RouteError(400, "Caminho inválido.");
  }

  const normalized = path.posix.normalize(cleaned);
  if (normalized === "." || normalized === "") return "";
  if (normalized === ".." || normalized.startsWith("../")) {
    throw new RouteError(403, "Acesso fora do workdir do serviço não é permitido.");
  }

  const firstSegment = normalized.split("/")[0];
  if (HIDDEN_INTERNAL_ROOT_ENTRIES.has(firstSegment)) {
    throw new RouteError(403, "Pasta interna protegida do sistema.");
  }

  return normalized;
}

const MAX_SYMLINK_HOPS = 40;

function isPathInsideRoot(candidate: string, root: string): boolean {
  if (candidate === root) return true;
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return candidate.startsWith(prefix);
}

function assertRealPathAllowed(candidate: string, realRoot: string): void {
  if (!isPathInsideRoot(candidate, realRoot)) {
    throw new RouteError(403, "Acesso fora do workdir do serviço não é permitido.");
  }
  const rel = path.relative(realRoot, candidate);
  if (rel && rel !== ".") {
    const firstSeg = rel.split(path.sep)[0];
    if (HIDDEN_INTERNAL_ROOT_ENTRIES.has(firstSeg)) {
      throw new RouteError(403, "Pasta interna protegida do sistema.");
    }
  }
}

function lstatOptionalSync(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch (err: any) {
    if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) {
      return null;
    }
    throw err;
  }
}

function resolveRealTargetWithinRootSync(
  linkPath: string,
  realRoot: string,
  depth: number = 0
): string {
  if (depth > MAX_SYMLINK_HOPS) {
    throw new RouteError(400, "Loop de link simbólico detectado.");
  }

  try {
    const real = fs.realpathSync(linkPath);
    assertRealPathAllowed(real, realRoot);
    return real;
  } catch (err: any) {
    if (err instanceof RouteError) throw err;
    if (err && err.code === "ELOOP") {
      throw new RouteError(400, "Loop de link simbólico detectado.");
    }
    if (!err || (err.code !== "ENOENT" && err.code !== "ENOTDIR")) {
      throw err;
    }
  }

  // Symlink quebrado (dangling): lê o destino e valida toda a cadeia dentro de realRoot
  const rawTarget = fs.readlinkSync(linkPath);
  const resolvedTarget = path.resolve(path.dirname(linkPath), rawTarget);
  assertRealPathAllowed(resolvedTarget, realRoot);

  const relToRoot = path.relative(realRoot, resolvedTarget);
  const targetSegments = relToRoot
    ? relToRoot.split(path.sep).filter((s) => s.length > 0 && s !== ".")
    : [];

  let cursor = realRoot;
  for (let i = 0; i < targetSegments.length; i++) {
    const next = path.join(cursor, targetSegments[i]);
    const st = lstatOptionalSync(next);
    if (!st) {
      const remaining = path.join(cursor, ...targetSegments.slice(i));
      assertRealPathAllowed(remaining, realRoot);
      return remaining;
    }
    if (st.isSymbolicLink()) {
      cursor = resolveRealTargetWithinRootSync(next, realRoot, depth + 1);
    } else {
      assertRealPathAllowed(next, realRoot);
      cursor = next;
    }
  }

  assertRealPathAllowed(cursor, realRoot);
  return cursor;
}

export interface ResolveSafeServicePathOptions {
  /**
   * Permite que APENAS o segmento final seja um symlink externo/quebrado
   * (usado exclusivamente por delete para remover o próprio link via unlink
   * sem seguir o destino; symlinks intermediários continuam bloqueados).
   */
  allowExternalFinalSymlink?: boolean;
}

function assertServicePathWithinRealRootSync(
  rootDir: string,
  relativePath: string,
  options?: ResolveSafeServicePathOptions
): void {
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(rootDir);
  } catch (err: any) {
    if (err && err.code === "ENOENT") {
      return;
    }
    throw err;
  }

  if (!relativePath) return;

  const segments = relativePath.split("/").filter(Boolean);
  let current = realRoot;

  for (let i = 0; i < segments.length; i++) {
    const isLast = i === segments.length - 1;
    const nextPath = path.join(current, segments[i]);
    const st = lstatOptionalSync(nextPath);

    if (!st) {
      const remaining = path.join(current, ...segments.slice(i));
      assertRealPathAllowed(remaining, realRoot);
      return;
    }

    if (st.isSymbolicLink()) {
      if (isLast && options?.allowExternalFinalSymlink) {
        return;
      }
      current = resolveRealTargetWithinRootSync(nextPath, realRoot, 0);
    } else {
      assertRealPathAllowed(nextPath, realRoot);
      current = nextPath;
    }
  }
}

export function resolveSafeServicePath(
  service: Pick<AppServiceFastMeta, "workDir" | "containerWorkDir">,
  rawPath?: string,
  options?: ResolveSafeServicePathOptions
): { fullPath: string; relativePath: string; displayPath: string; displayRoot: string } {
  const displayRoot = service.containerWorkDir || DEFAULT_CONTAINER_WORKDIR;
  const rootDir = path.resolve(service.workDir);
  const relativePath = normalizeRelativeInput(rawPath, displayRoot);
  const fullPath = relativePath ? path.resolve(rootDir, relativePath) : rootDir;

  if (!isPathInsideRoot(fullPath, rootDir)) {
    throw new RouteError(403, "Acesso fora do workdir do serviço não é permitido.");
  }

  assertServicePathWithinRealRootSync(rootDir, relativePath, options);

  const displayPath = relativePath
    ? path.posix.join(displayRoot, relativePath)
    : displayRoot;

  return { fullPath, relativePath, displayPath, displayRoot };
}

// =============================
// ABERTURA SEGURA SEM TOCTOU (O_NOFOLLOW + /proc/self/fd)
// =============================

const FD_O_RDONLY = fs.constants.O_RDONLY;
const FD_O_WRONLY = fs.constants.O_WRONLY;
const FD_O_CREAT = fs.constants.O_CREAT;
const FD_O_EXCL = fs.constants.O_EXCL;
const FD_O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const FD_O_DIRECTORY = fs.constants.O_DIRECTORY ?? 0;

function fdPath(fd: number, child?: string): string {
  return child ? `/proc/self/fd/${fd}/${child}` : `/proc/self/fd/${fd}`;
}

async function verifyOpenHandleInsideRoot(
  fh: fsp.FileHandle,
  realRoot: string
): Promise<string> {
  const realOpened = await fsp.realpath(fdPath(fh.fd));
  assertRealPathAllowed(realOpened, realRoot);
  return realOpened;
}

/**
 * Percorre segmento por segmento abrindo cada diretório com O_DIRECTORY | O_NOFOLLOW
 * via `/proc/self/fd/<parentFd>/<segment>` (equivalente a `openat`), verificando o caminho
 * real do descritor aberto a cada salto. Elimina a janela TOCTOU de troca de pasta por symlink.
 */
async function openSafeDirHandle(
  realRoot: string,
  segments: string[],
  options?: { createMissing?: boolean; depth?: number }
): Promise<fsp.FileHandle> {
  const depth = options?.depth ?? 0;
  if (depth > MAX_SYMLINK_HOPS) {
    throw new RouteError(400, "Loop de link simbólico detectado.");
  }

  let curFh = await fsp.open(realRoot, FD_O_RDONLY | FD_O_DIRECTORY | FD_O_NOFOLLOW);
  try {
    let curReal = await verifyOpenHandleInsideRoot(curFh, realRoot);

    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      if (!seg || seg === "." || seg === ".." || seg.includes("/") || seg.includes("\0")) {
        throw new RouteError(400, "Segmento de caminho inválido.");
      }
      if (curReal === realRoot && HIDDEN_INTERNAL_ROOT_ENTRIES.has(seg)) {
        throw new RouteError(403, "Pasta interna protegida do sistema.");
      }

      if (options?.createMissing) {
        try {
          await fsp.mkdir(fdPath(curFh.fd, seg), 0o755);
        } catch (err: any) {
          if (err?.code !== "EEXIST") {
            throw err;
          }
        }
      }

      let nextFh: fsp.FileHandle;
      try {
        nextFh = await fsp.open(
          fdPath(curFh.fd, seg),
          FD_O_RDONLY | FD_O_DIRECTORY | FD_O_NOFOLLOW
        );
      } catch (err: any) {
        // No Linux, O_DIRECTORY | O_NOFOLLOW sobre um symlink pode retornar ENOTDIR em vez de ELOOP
        let isSymlinkErr = err?.code === "ELOOP";
        if (!isSymlinkErr && err?.code === "ENOTDIR") {
          const st = await fsp.lstat(fdPath(curFh.fd, seg)).catch(() => null);
          if (st?.isSymbolicLink()) {
            isSymlinkErr = true;
          }
        }
        if (isSymlinkErr) {
          if (options?.createMissing) {
            throw new RouteError(
              403,
              "Escrita através de link simbólico de diretório não é permitida."
            );
          }
          // Em leitura, só permite symlink se apontar estritamente para dentro de realRoot
          const linkTarget = await fsp.readlink(fdPath(curFh.fd, seg));
          const resolvedTarget = path.resolve(curReal, linkTarget);
          assertRealPathAllowed(resolvedTarget, realRoot);
          const relTarget = path.relative(realRoot, resolvedTarget);
          const targetSegs = relTarget
            ? relTarget.split(path.sep).filter((s) => s.length > 0 && s !== ".")
            : [];
          const remainingSegs = segments.slice(i + 1);
          await curFh.close();
          return openSafeDirHandle(realRoot, [...targetSegs, ...remainingSegs], {
            createMissing: false,
            depth: depth + 1,
          });
        }
        if (err?.code === "ENOENT") {
          throw new RouteError(404, "Diretório não encontrado.");
        }
        if (err?.code === "ENOTDIR") {
          throw new RouteError(400, "O caminho informado não é um diretório.");
        }
        throw err;
      }

      try {
        curReal = await verifyOpenHandleInsideRoot(nextFh, realRoot);
      } catch (verifyErr) {
        await nextFh.close().catch(() => {});
        throw verifyErr;
      }

      await curFh.close();
      curFh = nextFh;
    }

    return curFh;
  } catch (err) {
    await curFh.close().catch(() => {});
    throw err;
  }
}

/**
 * Abre um arquivo de serviço para leitura com O_NOFOLLOW sobre o descritor já validado
 * da pasta pai (`/proc/self/fd/<dirFd>/<fileName>`) e revalida `/proc/self/fd/<fileFd>`
 * antes de retornar o FileHandle — fechando completamente a brecha TOCTOU.
 */
export async function openSafeServiceFileForRead(
  service: Pick<AppServiceFastMeta, "workDir" | "containerWorkDir">,
  rawFilePath: string,
  depth: number = 0
): Promise<{
  fh: fsp.FileHandle;
  stat: fs.Stats;
  name: string;
  relativePath: string;
  displayPath: string;
}> {
  if (depth > MAX_SYMLINK_HOPS) {
    throw new RouteError(400, "Loop de link simbólico detectado.");
  }

  const displayRoot = service.containerWorkDir || DEFAULT_CONTAINER_WORKDIR;
  const rootDir = path.resolve(service.workDir);
  const relativePath = normalizeRelativeInput(rawFilePath, displayRoot);
  if (!relativePath) {
    throw new RouteError(404, "Arquivo não encontrado.");
  }

  let realRoot: string;
  try {
    realRoot = await fsp.realpath(rootDir);
  } catch {
    throw new RouteError(404, "Arquivo não encontrado.");
  }

  const segments = relativePath.split("/").filter(Boolean);
  const fileName = segments.pop()!;
  const dirFh = await openSafeDirHandle(realRoot, segments);

  try {
    const dirReal = await verifyOpenHandleInsideRoot(dirFh, realRoot);
    if (dirReal === realRoot && HIDDEN_INTERNAL_ROOT_ENTRIES.has(fileName)) {
      throw new RouteError(403, "Pasta interna protegida do sistema.");
    }

    let fh: fsp.FileHandle;
    try {
      fh = await fsp.open(fdPath(dirFh.fd, fileName), FD_O_RDONLY | FD_O_NOFOLLOW);
    } catch (err: any) {
      if (err?.code === "ELOOP") {
        // Só segue symlink de arquivo se o destino real estiver estritamente dentro de realRoot
        const linkTarget = await fsp.readlink(fdPath(dirFh.fd, fileName));
        const resolvedTarget = path.resolve(dirReal, linkTarget);
        assertRealPathAllowed(resolvedTarget, realRoot);
        const relTarget = path.relative(realRoot, resolvedTarget).split(path.sep).join("/");
        if (!relTarget || relTarget.startsWith("..")) {
          throw new RouteError(403, "Acesso fora do workdir do serviço não é permitido.");
        }
        return openSafeServiceFileForRead(service, relTarget, depth + 1);
      }
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
        throw new RouteError(404, "Arquivo não encontrado.");
      }
      throw err;
    }

    try {
      await verifyOpenHandleInsideRoot(fh, realRoot);
      const stat = await fh.stat();
      if (stat.isDirectory()) {
        throw new RouteError(400, "O caminho informado é um diretório.");
      }
      if (!stat.isFile()) {
        throw new RouteError(400, "O caminho informado não é um arquivo regular.");
      }
      return {
        fh,
        stat,
        name: fileName,
        relativePath,
        displayPath: path.posix.join(displayRoot, relativePath),
      };
    } catch (err) {
      await fh.close().catch(() => {});
      throw err;
    }
  } finally {
    await dirFh.close().catch(() => {});
  }
}

/**
 * Abre um arquivo de serviço para escrita SEM O_TRUNC antes da validação e com O_NOFOLLOW
 * sobre o descritor validado da pasta pai. Somente após confirmar que o descritor aberto
 * reside dentro de `realRoot` o arquivo é truncado para escrita.
 */
export async function openSafeServiceFileForWrite(
  service: Pick<AppServiceFastMeta, "workDir" | "containerWorkDir">,
  rawFilePath: string,
  options?: { createParents?: boolean; exclusive?: boolean }
): Promise<{
  fh: fsp.FileHandle;
  relativePath: string;
  displayPath: string;
}> {
  const displayRoot = service.containerWorkDir || DEFAULT_CONTAINER_WORKDIR;
  const rootDir = path.resolve(service.workDir);
  const relativePath = normalizeRelativeInput(rawFilePath, displayRoot);
  if (!relativePath) {
    throw new RouteError(400, "Informe o caminho do arquivo.");
  }

  await fsp.mkdir(rootDir, { recursive: true });
  const realRoot = await fsp.realpath(rootDir);

  const segments = relativePath.split("/").filter(Boolean);
  const fileName = validateSafeBaseName(segments.pop() || "");
  const dirFh = await openSafeDirHandle(realRoot, segments, {
    createMissing: Boolean(options?.createParents),
  });

  try {
    const dirReal = await verifyOpenHandleInsideRoot(dirFh, realRoot);
    if (dirReal === realRoot && HIDDEN_INTERNAL_ROOT_ENTRIES.has(fileName)) {
      throw new RouteError(403, "Pasta interna protegida do sistema.");
    }

    const flags =
      FD_O_WRONLY |
      FD_O_CREAT |
      (options?.exclusive ? FD_O_EXCL : 0) |
      FD_O_NOFOLLOW;

    let fh: fsp.FileHandle;
    try {
      fh = await fsp.open(fdPath(dirFh.fd, fileName), flags, 0o644);
    } catch (err: any) {
      if (err?.code === "ELOOP") {
        throw new RouteError(403, "Escrita através de link simbólico não é permitida.");
      }
      if (err?.code === "EEXIST" && options?.exclusive) {
        throw new RouteError(409, `Já existe um arquivo ou pasta chamado "${fileName}".`);
      }
      if (err?.code === "EISDIR") {
        throw new RouteError(400, "Não é possível sobrescrever um diretório.");
      }
      throw err;
    }

    try {
      await verifyOpenHandleInsideRoot(fh, realRoot);
      const st = await fh.stat();
      if (!st.isFile()) {
        throw new RouteError(400, "O destino não é um arquivo regular.");
      }
      if (!options?.exclusive) {
        await fh.truncate(0);
      }
      return {
        fh,
        relativePath,
        displayPath: path.posix.join(displayRoot, relativePath),
      };
    } catch (err) {
      await fh.close().catch(() => {});
      throw err;
    }
  } finally {
    await dirFh.close().catch(() => {});
  }
}

async function readDirectoryEntriesFromHandle(
  dirFh: fsp.FileHandle,
  relativeDirPath: string,
  displayRoot: string
): Promise<FileManagerEntry[]> {
  const procDir = fdPath(dirFh.fd);
  const dirents = await fsp.readdir(procDir, { withFileTypes: true });
  const visible = dirents.filter(
    (d) => !(relativeDirPath === "" && HIDDEN_INTERNAL_ROOT_ENTRIES.has(d.name))
  );

  const settled = await Promise.all(
    visible.map(async (d): Promise<FileManagerEntry | null> => {
      const itemFull = fdPath(dirFh.fd, d.name);
      let stat: fs.Stats;
      try {
        stat = await fsp.lstat(itemFull);
      } catch {
        return null;
      }

      const isDir = stat.isDirectory();
      const rel = relativeDirPath
        ? path.posix.join(relativeDirPath, d.name)
        : d.name;

      return {
        name: d.name,
        relativePath: rel,
        displayPath: path.posix.join(displayRoot, rel),
        isDirectory: isDir,
        size: isDir ? 0 : stat.size,
        mtimeMs: stat.mtimeMs,
        kind: detectFileKind(d.name, isDir),
      };
    })
  );

  const entries = settled.filter((e): e is FileManagerEntry => e !== null);
  entries.sort((a, b) => {
    if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return entries;
}

export interface IdeResolvedPath {
  requestedPath: string;
  relativePath: string;
  containerPath: string;
  displayRoot: string;
  autoOpenFile: string | null;
}

export interface IdeServiceContext extends AppServiceFastMeta {
  idePath: IdeResolvedPath;
  initialEntries: FileManagerEntry[];
}

export async function resolveIdeServiceContext(
  serviceId: string,
  rawPath?: string
): Promise<IdeServiceContext> {
  const service = findAppServiceFastMetaByServiceId(serviceId);
  const rootDir = path.resolve(service.workDir);
  await fsp.mkdir(rootDir, { recursive: true });
  const realRoot = await fsp.realpath(rootDir);

  const resolved = resolveSafeServicePath(service, rawPath);
  const segs = resolved.relativePath ? resolved.relativePath.split("/").filter(Boolean) : [];

  // Tenta abrir diretamente como diretório seguro sem TOCTOU
  try {
    const dirFh = await openSafeDirHandle(realRoot, segs);
    try {
      const initialEntries = await readDirectoryEntriesFromHandle(
        dirFh,
        resolved.relativePath,
        resolved.displayRoot
      );
      return {
        ...service,
        idePath: {
          requestedPath: (rawPath || "").trim(),
          relativePath: resolved.relativePath,
          containerPath: resolved.displayPath,
          displayRoot: resolved.displayRoot,
          autoOpenFile: null,
        },
        initialEntries,
      };
    } finally {
      await dirFh.close().catch(() => {});
    }
  } catch (err: any) {
    if (!(err instanceof RouteError) || err.status !== 400) {
      throw err;
    }
  }

  // O path aponta para um arquivo: valida o arquivo sem TOCTOU e abre a pasta pai
  const openedFile = await openSafeServiceFileForRead(service, resolved.relativePath);
  await openedFile.fh.close().catch(() => {});

  const parentRel = resolved.relativePath.includes("/")
    ? resolved.relativePath.slice(0, resolved.relativePath.lastIndexOf("/"))
    : "";
  const parentSegs = parentRel ? parentRel.split("/").filter(Boolean) : [];
  const parentDisplay = parentRel
    ? path.posix.join(resolved.displayRoot, parentRel)
    : resolved.displayRoot;
  const parentDirFh = await openSafeDirHandle(realRoot, parentSegs);
  try {
    const initialEntries = await readDirectoryEntriesFromHandle(
      parentDirFh,
      parentRel,
      resolved.displayRoot
    );
    return {
      ...service,
      idePath: {
        requestedPath: (rawPath || "").trim(),
        relativePath: parentRel,
        containerPath: parentDisplay,
        displayRoot: resolved.displayRoot,
        autoOpenFile: resolved.relativePath,
      },
      initialEntries,
    };
  } finally {
    await parentDirFh.close().catch(() => {});
  }
}

function validateSafeBaseName(rawName: string): string {
  const trimmed = (rawName || "").trim();
  if (
    !trimmed ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("\0")
  ) {
    throw new RouteError(400, "Nome de arquivo ou pasta inválido.");
  }
  if (HIDDEN_INTERNAL_ROOT_ENTRIES.has(trimmed)) {
    throw new RouteError(403, "Nome reservado pelo sistema.");
  }
  return trimmed;
}

// =============================
// GERADOR ZIP PURO (sem deps externas)
// =============================

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, date.getFullYear());
  const dosTime =
    ((date.getHours() & 0x1f) << 11) |
    ((date.getMinutes() & 0x3f) << 5) |
    ((Math.floor(date.getSeconds() / 2)) & 0x1f);
  const dosDate =
    (((year - 1980) & 0x7f) << 9) |
    (((date.getMonth() + 1) & 0x0f) << 5) |
    (date.getDate() & 0x1f);
  return { dosTime, dosDate };
}

interface ZipSourceEntry {
  zipPath: string;
  data: Buffer;
  mtime: Date;
  isDirectory: boolean;
}

async function collectZipEntriesFromDirHandle(
  parentFh: fsp.FileHandle,
  entryName: string,
  realRoot: string,
  zipBaseName: string,
  out: ZipSourceEntry[],
  sizeTracker: { totalBytes: number },
  maxTotalBytes: number
): Promise<void> {
  const entryProcPath = fdPath(parentFh.fd, entryName);
  let stat: fs.Stats;
  try {
    stat = await fsp.lstat(entryProcPath);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) return;

  if (stat.isDirectory()) {
    let subFh: fsp.FileHandle;
    try {
      subFh = await fsp.open(entryProcPath, FD_O_RDONLY | FD_O_DIRECTORY | FD_O_NOFOLLOW);
    } catch {
      return;
    }
    try {
      await verifyOpenHandleInsideRoot(subFh, realRoot);
      const dirStat = await subFh.stat();
      const dirZipPath = zipBaseName.endsWith("/") ? zipBaseName : zipBaseName + "/";
      out.push({
        zipPath: dirZipPath,
        data: Buffer.alloc(0),
        mtime: dirStat.mtime,
        isDirectory: true,
      });

      const children = await fsp.readdir(fdPath(subFh.fd));
      for (const child of children) {
        if (HIDDEN_INTERNAL_ROOT_ENTRIES.has(child)) continue;
        await collectZipEntriesFromDirHandle(
          subFh,
          child,
          realRoot,
          dirZipPath + child,
          out,
          sizeTracker,
          maxTotalBytes
        );
      }
    } finally {
      await subFh.close().catch(() => {});
    }
    return;
  }

  if (stat.isFile()) {
    let fileFh: fsp.FileHandle;
    try {
      fileFh = await fsp.open(entryProcPath, FD_O_RDONLY | FD_O_NOFOLLOW);
    } catch {
      return;
    }
    try {
      await verifyOpenHandleInsideRoot(fileFh, realRoot);
      const fileStat = await fileFh.stat();
      if (!fileStat.isFile()) return;
      sizeTracker.totalBytes += fileStat.size;
      if (sizeTracker.totalBytes > maxTotalBytes) {
        throw new RouteError(
          413,
          `Tamanho total dos arquivos excede o limite de ${Math.floor(maxTotalBytes / (1024 * 1024))}MB para compactação ZIP.`
        );
      }
      const data = await fileFh.readFile();
      out.push({
        zipPath: zipBaseName,
        data,
        mtime: fileStat.mtime,
        isDirectory: false,
      });
    } finally {
      await fileFh.close().catch(() => {});
    }
  }
}

async function collectZipEntriesSafe(
  service: Pick<AppServiceFastMeta, "workDir" | "containerWorkDir">,
  relativePath: string,
  out: ZipSourceEntry[],
  sizeTracker: { totalBytes: number },
  maxTotalBytes: number
): Promise<void> {
  if (!relativePath) return;
  const realRoot = await fsp.realpath(path.resolve(service.workDir));
  const segs = relativePath.split("/").filter(Boolean);
  const name = segs.pop();
  if (!name) return;
  const parentFh = await openSafeDirHandle(realRoot, segs);
  try {
    await collectZipEntriesFromDirHandle(
      parentFh,
      name,
      realRoot,
      name,
      out,
      sizeTracker,
      maxTotalBytes
    );
  } finally {
    await parentFh.close().catch(() => {});
  }
}

export function buildZipBuffer(entries: ZipSourceEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.zipPath.replace(/\\/g, "/"), "utf8");
    const { dosTime, dosDate } = dosDateTime(entry.mtime);
    const uncompressed = entry.data;
    const compressed = entry.isDirectory
      ? Buffer.alloc(0)
      : zlib.deflateRawSync(uncompressed);
    const method = entry.isDirectory ? 0 : 8;
    const crc = entry.isDirectory ? 0 : crc32(uncompressed);
    const gpFlag = 0x0800; // UTF-8 filename flag

    // Local File Header (30 bytes + name)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(gpFlag, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(uncompressed.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, compressed);

    // Central Directory Header (46 bytes + name)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(gpFlag, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(uncompressed.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(entry.isDirectory ? 0x10 : 0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

// =============================
// OPERAÇÕES DO GERENCIADOR DE ARQUIVOS
// =============================

export async function listServiceFiles(
  workspaceId: string,
  serviceId: string,
  rawDirPath?: string
): Promise<FileListResult> {
  const service = getAppServiceFastMeta(workspaceId, serviceId);
  const rootDir = path.resolve(service.workDir);
  await fsp.mkdir(rootDir, { recursive: true });
  const realRoot = await fsp.realpath(rootDir);

  const resolved = resolveSafeServicePath(service, rawDirPath);
  const segs = resolved.relativePath ? resolved.relativePath.split("/").filter(Boolean) : [];
  const dirFh = await openSafeDirHandle(realRoot, segs);

  try {
    const entries = await readDirectoryEntriesFromHandle(
      dirFh,
      resolved.relativePath,
      resolved.displayRoot
    );

    return {
      serviceId: service.id,
      serviceName: service.name,
      displayRoot: resolved.displayRoot,
      currentRelativePath: resolved.relativePath,
      currentDisplayPath: resolved.displayPath,
      entries,
    };
  } finally {
    await dirFh.close().catch(() => {});
  }
}

export async function readServiceTextFile(
  workspaceId: string,
  serviceId: string,
  rawFilePath: string
): Promise<{
  name: string;
  relativePath: string;
  displayPath: string;
  size: number;
  content: string;
}> {
  const service = getAppServiceFastMeta(workspaceId, serviceId);
  const opened = await openSafeServiceFileForRead(service, rawFilePath);

  try {
    if (opened.stat.size > 2 * 1024 * 1024) {
      throw new RouteError(
        413,
        "Arquivo muito grande para exibição simples (limite 2MB). Use Download."
      );
    }

    const content = await opened.fh.readFile("utf8");
    return {
      name: opened.name,
      relativePath: opened.relativePath,
      displayPath: opened.displayPath,
      size: opened.stat.size,
      content,
    };
  } finally {
    await opened.fh.close().catch(() => {});
  }
}

export async function writeServiceTextFile(
  workspaceId: string,
  serviceId: string,
  rawFilePath: string,
  content: string
): Promise<{ relativePath: string; displayPath: string; size: number }> {
  const service = getAppServiceFastMeta(workspaceId, serviceId);
  const opened = await openSafeServiceFileForWrite(service, rawFilePath, {
    createParents: true,
  });

  try {
    await opened.fh.writeFile(content, "utf8");
    const stat = await opened.fh.stat();

    return {
      relativePath: opened.relativePath,
      displayPath: opened.displayPath,
      size: stat.size,
    };
  } finally {
    await opened.fh.close().catch(() => {});
  }
}

export const SAFE_RAW_FILE_CSP =
  "default-src 'none'; script-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; sandbox";

const SAFE_PREVIEW_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".webm": "video/webm",
  ".ogg": "video/ogg",
  ".ogv": "video/ogg",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
};

function buildSafeAttachmentHeader(fileName: string): string {
  const cleanName = (fileName || "download").replace(/[\r\n\0/\\]/g, "_");
  const asciiFallback = cleanName.replace(/[^\x20-\x7E]/g, "_").replace(/["\\;]/g, "_") || "download";
  const rfc5987 = encodeURIComponent(cleanName).replace(
    /['()*]/g,
    (ch) => "%" + ch.charCodeAt(0).toString(16).toUpperCase()
  );
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${rfc5987}`;
}

/**
 * Aplica cabeçalhos anti-XSS estritos para entrega de arquivos de containers
 * em `/files/raw` e `/files/download`:
 * - CSP restritiva com `sandbox` e `script-src 'none'`
 * - `Content-Disposition: attachment` (evita renderização ativa ao abrir o link diretamente)
 * - `X-Content-Type-Options: nosniff`
 * - `Content-Type` restrito a mídia segura (para preview em <img>/<video>) ou `application/octet-stream`
 *   (impedindo entrega de HTML/XML/JS como documento ativo).
 */
export function applySafeRawFileHeaders(
  res: { setHeader(name: string, value: string): unknown },
  fileName: string,
  options?: { forceOctetStream?: boolean }
): void {
  const ext = path.extname(fileName || "").toLowerCase();
  const safeContentType =
    options?.forceOctetStream
      ? "application/octet-stream"
      : SAFE_PREVIEW_MIME_BY_EXT[ext] || "application/octet-stream";

  res.setHeader("Content-Type", safeContentType);
  res.setHeader("Content-Disposition", buildSafeAttachmentHeader(fileName));
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Security-Policy", SAFE_RAW_FILE_CSP);
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.setHeader("Cache-Control", "no-store");
}

export async function openRawServiceFile(
  workspaceId: string,
  serviceId: string,
  rawFilePath: string
): Promise<{ fh: fsp.FileHandle; stat: fs.Stats; name: string }> {
  const service = getAppServiceFastMeta(workspaceId, serviceId);
  const opened = await openSafeServiceFileForRead(service, rawFilePath);
  return {
    fh: opened.fh,
    stat: opened.stat,
    name: opened.name,
  };
}

export async function resolveRawServiceFile(
  workspaceId: string,
  serviceId: string,
  rawFilePath: string
): Promise<{ fullPath: string; name: string }> {
  const service = getAppServiceFastMeta(workspaceId, serviceId);
  const opened = await openSafeServiceFileForRead(service, rawFilePath);
  try {
    const realPath = await fsp.realpath(fdPath(opened.fh.fd));
    return {
      fullPath: realPath,
      name: opened.name,
    };
  } finally {
    await opened.fh.close().catch(() => {});
  }
}

export async function openUploadDestinationHandle(
  workspaceId: string,
  serviceId: string,
  rawDirPath: string | undefined,
  rawFileName: string
): Promise<{ fh: fsp.FileHandle; relativePath: string; displayPath: string }> {
  const service = getAppServiceFastMeta(workspaceId, serviceId);
  const safeName = validateSafeBaseName(rawFileName);
  const displayRoot = service.containerWorkDir || DEFAULT_CONTAINER_WORKDIR;
  const dirRel = normalizeRelativeInput(rawDirPath, displayRoot);
  const targetRel = dirRel ? path.posix.join(dirRel, safeName) : safeName;
  return openSafeServiceFileForWrite(service, targetRel, { createParents: true });
}

export async function resolveUploadDestination(
  workspaceId: string,
  serviceId: string,
  rawDirPath: string | undefined,
  rawFileName: string
): Promise<{ fullPath: string; relativePath: string; displayPath: string }> {
  const service = getAppServiceFastMeta(workspaceId, serviceId);
  const safeName = validateSafeBaseName(rawFileName);
  const displayRoot = service.containerWorkDir || DEFAULT_CONTAINER_WORKDIR;
  const dirRel = normalizeRelativeInput(rawDirPath, displayRoot);
  const rootDir = path.resolve(service.workDir);
  await fsp.mkdir(rootDir, { recursive: true });
  const realRoot = await fsp.realpath(rootDir);

  const dirSegs = dirRel ? dirRel.split("/").filter(Boolean) : [];
  const dirFh = await openSafeDirHandle(realRoot, dirSegs, { createMissing: true });
  try {
    const realDir = await verifyOpenHandleInsideRoot(dirFh, realRoot);
    const targetRel = dirRel ? path.posix.join(dirRel, safeName) : safeName;
    const fullPath = path.join(realDir, safeName);
    assertRealPathAllowed(fullPath, realRoot);
    return {
      fullPath,
      relativePath: targetRel,
      displayPath: path.posix.join(displayRoot, targetRel),
    };
  } finally {
    await dirFh.close().catch(() => {});
  }
}

async function openParentDirForRelativePath(
  realRoot: string,
  relativePath: string,
  options?: { createMissing?: boolean }
): Promise<{ dirFh: fsp.FileHandle; dirReal: string; baseName: string }> {
  const segments = relativePath.split("/").filter(Boolean);
  const baseName = segments.pop();
  if (!baseName || baseName === "." || baseName === ".." || baseName.includes("\0")) {
    throw new RouteError(400, "Caminho inválido.");
  }
  const dirFh = await openSafeDirHandle(realRoot, segments, {
    createMissing: Boolean(options?.createMissing),
  });
  try {
    const dirReal = await verifyOpenHandleInsideRoot(dirFh, realRoot);
    if (dirReal === realRoot && HIDDEN_INTERNAL_ROOT_ENTRIES.has(baseName)) {
      throw new RouteError(403, "Pasta interna protegida do sistema.");
    }
    return { dirFh, dirReal, baseName };
  } catch (err) {
    await dirFh.close().catch(() => {});
    throw err;
  }
}

async function lstatOptionalAsync(p: string): Promise<fs.Stats | null> {
  try {
    return await fsp.lstat(p);
  } catch (err: any) {
    if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) {
      return null;
    }
    throw err;
  }
}

async function pickNonCollidingNameInHandle(
  destDirFh: fsp.FileHandle,
  baseName: string
): Promise<string> {
  if (!(await lstatOptionalAsync(fdPath(destDirFh.fd, baseName)))) {
    return baseName;
  }

  const ext = path.extname(baseName);
  const stem = ext ? baseName.slice(0, -ext.length) : baseName;
  for (let i = 1; i <= 500; i++) {
    const candidate = `${stem}_copy${i}${ext}`;
    if (!(await lstatOptionalAsync(fdPath(destDirFh.fd, candidate)))) {
      return candidate;
    }
  }
  return `${stem}_${Date.now()}${ext}`;
}

/**
 * Remove recursivamente um arquivo, link simbólico ou diretório operando exclusivamente
 * sobre descritores abertos com `O_DIRECTORY | O_NOFOLLOW` e `/proc/self/fd/<fd>/<child>`.
 * Elimina a brecha TOCTOU mesmo durante exclusões recursivas.
 */
async function removeEntrySafeFromDirHandle(
  parentFh: fsp.FileHandle,
  entryName: string,
  realRoot: string,
  depth: number = 0
): Promise<void> {
  if (depth > 128) {
    throw new RouteError(400, "Profundidade máxima de diretório excedida na remoção.");
  }
  const entryProcPath = fdPath(parentFh.fd, entryName);
  const st = await lstatOptionalAsync(entryProcPath);
  if (!st) return;

  if (st.isSymbolicLink() || !st.isDirectory()) {
    try {
      await fsp.unlink(entryProcPath);
    } catch (err: any) {
      if (err?.code !== "ENOENT") throw err;
    }
    return;
  }

  let subFh: fsp.FileHandle;
  try {
    subFh = await fsp.open(entryProcPath, FD_O_RDONLY | FD_O_DIRECTORY | FD_O_NOFOLLOW);
  } catch (err: any) {
    if (err?.code === "ENOENT") return;
    // Se a pasta foi trocada por um symlink nesse intervalo (corrida TOCTOU),
    // apenas remove o symlink via unlink sem nunca seguir o destino!
    if (err?.code === "ELOOP" || err?.code === "ENOTDIR") {
      const racedStat = await lstatOptionalAsync(entryProcPath);
      if (racedStat?.isSymbolicLink() || (racedStat && !racedStat.isDirectory())) {
        await fsp.unlink(entryProcPath).catch(() => {});
        return;
      }
    }
    throw err;
  }

  try {
    await verifyOpenHandleInsideRoot(subFh, realRoot);
    const children = await fsp.readdir(fdPath(subFh.fd));
    for (const child of children) {
      await removeEntrySafeFromDirHandle(subFh, child, realRoot, depth + 1);
    }
  } finally {
    await subFh.close().catch(() => {});
  }

  // rmdir nunca segue symlinks; se o diretório foi trocado por symlink após fechamento, falha seguro
  try {
    await fsp.rmdir(entryProcPath);
  } catch (err: any) {
    if (err?.code !== "ENOENT") throw err;
  }
}

/**
 * Copia recursivamente um arquivo, link simbólico interno ou diretório usando apenas
 * descritores abertos com `O_NOFOLLOW` e verificados em `/proc/self/fd`.
 */
async function copyEntrySafeBetweenHandles(
  srcParentFh: fsp.FileHandle,
  srcName: string,
  destParentFh: fsp.FileHandle,
  destName: string,
  realRoot: string,
  depth: number = 0
): Promise<void> {
  if (depth > 128) {
    throw new RouteError(400, "Profundidade máxima de diretório excedida na cópia.");
  }

  const srcProcPath = fdPath(srcParentFh.fd, srcName);
  const st = await lstatOptionalAsync(srcProcPath);
  if (!st) return;

  if (st.isSymbolicLink()) {
    const srcParentReal = await verifyOpenHandleInsideRoot(srcParentFh, realRoot);
    const linkTarget = await fsp.readlink(srcProcPath);
    const resolvedTarget = path.resolve(srcParentReal, linkTarget);
    assertRealPathAllowed(resolvedTarget, realRoot);
    await fsp.symlink(linkTarget, fdPath(destParentFh.fd, destName));
    return;
  }

  if (st.isDirectory()) {
    let srcSubFh: fsp.FileHandle;
    try {
      srcSubFh = await fsp.open(srcProcPath, FD_O_RDONLY | FD_O_DIRECTORY | FD_O_NOFOLLOW);
    } catch (err: any) {
      if (err?.code === "ELOOP" || err?.code === "ENOTDIR") {
        throw new RouteError(403, "Cópia através de link simbólico de diretório não é permitida.");
      }
      throw err;
    }

    try {
      const srcSubReal = await verifyOpenHandleInsideRoot(srcSubFh, realRoot);
      await fsp.mkdir(fdPath(destParentFh.fd, destName), 0o755);
      const dstSubFh = await fsp.open(
        fdPath(destParentFh.fd, destName),
        FD_O_RDONLY | FD_O_DIRECTORY | FD_O_NOFOLLOW
      );
      try {
        await verifyOpenHandleInsideRoot(dstSubFh, realRoot);
        const children = await fsp.readdir(fdPath(srcSubFh.fd));
        for (const child of children) {
          if (srcSubReal === realRoot && HIDDEN_INTERNAL_ROOT_ENTRIES.has(child)) {
            continue;
          }
          await copyEntrySafeBetweenHandles(srcSubFh, child, dstSubFh, child, realRoot, depth + 1);
        }
      } finally {
        await dstSubFh.close().catch(() => {});
      }
    } finally {
      await srcSubFh.close().catch(() => {});
    }
    return;
  }

  if (st.isFile()) {
    let srcFh: fsp.FileHandle;
    try {
      srcFh = await fsp.open(srcProcPath, FD_O_RDONLY | FD_O_NOFOLLOW);
    } catch (err: any) {
      if (err?.code === "ELOOP") {
        throw new RouteError(403, "Cópia através de link simbólico não é permitida.");
      }
      throw err;
    }

    try {
      await verifyOpenHandleInsideRoot(srcFh, realRoot);
      const srcStat = await srcFh.stat();
      if (!srcStat.isFile()) return;

      let dstFh: fsp.FileHandle;
      try {
        dstFh = await fsp.open(
          fdPath(destParentFh.fd, destName),
          FD_O_WRONLY | FD_O_CREAT | FD_O_EXCL | FD_O_NOFOLLOW,
          srcStat.mode & 0o777
        );
      } catch (err: any) {
        if (err?.code === "ELOOP") {
          throw new RouteError(403, "Escrita através de link simbólico não é permitida.");
        }
        throw err;
      }

      try {
        await verifyOpenHandleInsideRoot(dstFh, realRoot);
        const chunk = Buffer.allocUnsafe(64 * 1024);
        let position = 0;
        while (true) {
          const { bytesRead } = await srcFh.read(chunk, 0, chunk.length, position);
          if (bytesRead === 0) break;
          await dstFh.write(chunk, 0, bytesRead, position);
          position += bytesRead;
        }
      } finally {
        await dstFh.close().catch(() => {});
      }
    } finally {
      await srcFh.close().catch(() => {});
    }
  }
}

export async function runServiceFileAction(
  workspaceId: string,
  serviceId: string,
  input: {
    action: "mkdir" | "touch" | "rename" | "delete" | "copy" | "move" | "compress";
    path?: string;
    paths?: string[];
    name?: string;
    destination?: string;
  }
): Promise<{ ok: true; message: string; createdPath?: string }> {
  const service = getAppServiceFastMeta(workspaceId, serviceId);
  const displayRoot = service.containerWorkDir || DEFAULT_CONTAINER_WORKDIR;
  const rootDir = path.resolve(service.workDir);
  await fsp.mkdir(rootDir, { recursive: true });
  const realRoot = await fsp.realpath(rootDir);

  if (input.action === "mkdir") {
    const folderName = validateSafeBaseName(input.name || "");
    const parentRel = normalizeRelativeInput(input.path, displayRoot);
    const targetRel = parentRel ? path.posix.join(parentRel, folderName) : folderName;
    const dirFh = await openSafeDirHandle(realRoot, targetRel.split("/").filter(Boolean), {
      createMissing: true,
    });
    await dirFh.close().catch(() => {});
    return {
      ok: true,
      message: `Pasta "${folderName}" criada.`,
      createdPath: targetRel,
    };
  }

  if (input.action === "touch") {
    const fileName = validateSafeBaseName(input.name || "");
    const parentRel = normalizeRelativeInput(input.path, displayRoot);
    const targetRel = parentRel ? path.posix.join(parentRel, fileName) : fileName;
    const opened = await openSafeServiceFileForWrite(service, targetRel, {
      createParents: true,
      exclusive: true,
    });
    await opened.fh.close().catch(() => {});
    return {
      ok: true,
      message: `Arquivo "${fileName}" criado.`,
      createdPath: opened.relativePath,
    };
  }

  if (input.action === "rename") {
    const newName = validateSafeBaseName(input.name || "");
    const sourceRel = normalizeRelativeInput(input.path, displayRoot);
    if (!sourceRel) {
      throw new RouteError(404, "Item de origem não encontrado.");
    }

    const { dirFh, baseName } = await openParentDirForRelativePath(realRoot, sourceRel);
    try {
      const srcStat = await lstatOptionalAsync(fdPath(dirFh.fd, baseName));
      if (!srcStat) {
        throw new RouteError(404, "Item de origem não encontrado.");
      }
      if (await lstatOptionalAsync(fdPath(dirFh.fd, newName))) {
        throw new RouteError(409, `Já existe um item chamado "${newName}".`);
      }

      await fsp.rename(fdPath(dirFh.fd, baseName), fdPath(dirFh.fd, newName));
      const parentRel = path.posix.dirname(sourceRel);
      const targetRel = parentRel === "." ? newName : path.posix.join(parentRel, newName);
      return {
        ok: true,
        message: `Renomeado para "${newName}".`,
        createdPath: targetRel,
      };
    } finally {
      await dirFh.close().catch(() => {});
    }
  }

  if (input.action === "delete") {
    const targets = (input.paths && input.paths.length > 0
      ? input.paths
      : input.path
        ? [input.path]
        : []
    ).filter(Boolean);

    if (targets.length === 0) {
      throw new RouteError(400, "Selecione pelo menos um arquivo ou pasta para remover.");
    }

    for (const rawTarget of targets) {
      const targetRel = normalizeRelativeInput(rawTarget, displayRoot);
      if (!targetRel) {
        throw new RouteError(403, "Não é permitido remover a pasta raiz do workdir.");
      }

      const { dirFh, baseName } = await openParentDirForRelativePath(realRoot, targetRel);
      try {
        await removeEntrySafeFromDirHandle(dirFh, baseName, realRoot);
      } finally {
        await dirFh.close().catch(() => {});
      }
    }

    return {
      ok: true,
      message: `${targets.length} item(ns) removido(s).`,
    };
  }

  if (input.action === "copy" || input.action === "move") {
    const sources = (input.paths || []).filter(Boolean);
    if (sources.length === 0) {
      throw new RouteError(400, "Nenhum item selecionado na área de transferência.");
    }

    const destRel = normalizeRelativeInput(input.destination ?? input.path, displayRoot);
    const destDisplayPath = destRel ? path.posix.join(displayRoot, destRel) : displayRoot;
    const destSegs = destRel ? destRel.split("/").filter(Boolean) : [];
    const destDirFh = await openSafeDirHandle(realRoot, destSegs);

    try {
      const destReal = await verifyOpenHandleInsideRoot(destDirFh, realRoot);

      for (const rawSrc of sources) {
        const srcRel = normalizeRelativeInput(rawSrc, displayRoot);
        if (!srcRel) continue;

        const {
          dirFh: srcParentFh,
          dirReal: srcParentReal,
          baseName: srcName,
        } = await openParentDirForRelativePath(realRoot, srcRel);

        try {
          const srcStat = await lstatOptionalAsync(fdPath(srcParentFh.fd, srcName));
          if (!srcStat) continue;

          const srcActualFull = path.join(srcParentReal, srcName);
          if (
            destReal === srcActualFull ||
            destReal.startsWith(srcActualFull + path.sep)
          ) {
            throw new RouteError(
              400,
              `Não é possível ${input.action === "copy" ? "copiar" : "mover"} "${srcName}" para dentro de si mesmo.`
            );
          }

          if (input.action === "move" && destReal === srcParentReal) {
            continue;
          }

          const destName = await pickNonCollidingNameInHandle(destDirFh, srcName);

          if (input.action === "copy") {
            await copyEntrySafeBetweenHandles(
              srcParentFh,
              srcName,
              destDirFh,
              destName,
              realRoot
            );
          } else {
            await fsp.rename(
              fdPath(srcParentFh.fd, srcName),
              fdPath(destDirFh.fd, destName)
            );
          }
        } finally {
          await srcParentFh.close().catch(() => {});
        }
      }

      return {
        ok: true,
        message:
          input.action === "copy"
            ? `${sources.length} item(ns) copiado(s) para ${destDisplayPath}.`
            : `${sources.length} item(ns) movido(s) para ${destDisplayPath}.`,
      };
    } finally {
      await destDirFh.close().catch(() => {});
    }
  }

  if (input.action === "compress") {
    const sources = (input.paths || []).filter(Boolean);
    if (sources.length === 0) {
      throw new RouteError(400, "Selecione pelo menos um arquivo ou pasta para compactar.");
    }

    const destRel = normalizeRelativeInput(input.path, displayRoot);
    const rawZipName = (input.name || "").trim();
    const defaultZipName = `arquivo_${Date.now()}.zip`;
    const baseZipName = validateSafeBaseName(
      rawZipName
        ? rawZipName.toLowerCase().endsWith(".zip")
          ? rawZipName
          : `${rawZipName}.zip`
        : defaultZipName
    );
    const zipTargetRel = destRel ? path.posix.join(destRel, baseZipName) : baseZipName;

    const zipEntries: ZipSourceEntry[] = [];
    const sizeTracker = { totalBytes: 0 };
    const maxBytes = 100 * 1024 * 1024;

    for (const rawSrc of sources) {
      const srcRel = normalizeRelativeInput(rawSrc, displayRoot);
      if (!srcRel) continue;
      await collectZipEntriesSafe(service, srcRel, zipEntries, sizeTracker, maxBytes);
    }

    if (zipEntries.length === 0) {
      throw new RouteError(400, "Nenhum arquivo válido encontrado para compactar.");
    }

    const zipBuf = buildZipBuffer(zipEntries);
    const zipOpened = await openSafeServiceFileForWrite(service, zipTargetRel, {
      createParents: true,
    });
    try {
      await zipOpened.fh.writeFile(zipBuf);
    } finally {
      await zipOpened.fh.close().catch(() => {});
    }

    return {
      ok: true,
      message: `Arquivo "${baseZipName}" criado com sucesso.`,
      createdPath: zipOpened.relativePath,
    };
  }

  throw new RouteError(400, "Ação de arquivo não suportada.");
}

export async function prepareServiceDownload(
  workspaceId: string,
  serviceId: string,
  rawPaths: string[]
): Promise<
  | { mode: "file"; fh: fsp.FileHandle; stat: fs.Stats; filename: string }
  | { mode: "zip"; buffer: Buffer; filename: string }
> {
  const service = getAppServiceFastMeta(workspaceId, serviceId);
  const displayRoot = service.containerWorkDir || DEFAULT_CONTAINER_WORKDIR;
  const cleaned = rawPaths.filter(Boolean);

  if (cleaned.length === 0) {
    throw new RouteError(400, "Selecione pelo menos um arquivo para download.");
  }

  if (cleaned.length === 1) {
    try {
      const opened = await openSafeServiceFileForRead(service, cleaned[0]);
      return {
        mode: "file",
        fh: opened.fh,
        stat: opened.stat,
        filename: opened.name,
      };
    } catch (err: any) {
      // Se for diretório (status 400), prossegue para compactação ZIP; erros 403/404 propagam
      if (!(err instanceof RouteError) || err.status !== 400) {
        throw err;
      }
    }
  }

  // Mais de 1 arquivo selecionado (ou 1 pasta): compacta automaticamente em ZIP
  const zipEntries: ZipSourceEntry[] = [];
  const sizeTracker = { totalBytes: 0 };
  const maxBytes = 100 * 1024 * 1024;

  for (const rawP of cleaned) {
    const rel = normalizeRelativeInput(rawP, displayRoot);
    if (!rel) continue;
    await collectZipEntriesSafe(service, rel, zipEntries, sizeTracker, maxBytes);
  }

  if (zipEntries.length === 0) {
    throw new RouteError(404, "Nenhum arquivo encontrado para download.");
  }

  const filename =
    cleaned.length === 1
      ? `${path.basename(cleaned[0])}.zip`
      : `${service.slug || "arquivos"}_${Date.now()}.zip`;

  return {
    mode: "zip",
    buffer: buildZipBuffer(zipEntries),
    filename,
  };
}
