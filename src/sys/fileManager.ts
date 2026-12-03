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

async function readDirectoryEntriesFast(
  fullDirPath: string,
  relativeDirPath: string,
  displayRoot: string
): Promise<FileManagerEntry[]> {
  const dirents = await fsp.readdir(fullDirPath, { withFileTypes: true });
  const visible = dirents.filter(
    (d) => !(relativeDirPath === "" && HIDDEN_INTERNAL_ROOT_ENTRIES.has(d.name))
  );

  const settled = await Promise.all(
    visible.map(async (d): Promise<FileManagerEntry | null> => {
      const itemFull = path.join(fullDirPath, d.name);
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

  const resolved = resolveSafeServicePath(service, rawPath);

  let stat: fs.Stats;
  try {
    stat = await fsp.stat(resolved.fullPath);
  } catch (_err) {
    throw new RouteError(
      404,
      `Pasta "${resolved.displayPath}" não encontrada no workdir do serviço.`
    );
  }

  // Garante que o caminho já transformado para o host (incluindo symlinks) permaneça dentro do workDir
  const realRoot = await fsp.realpath(rootDir);
  const realTarget = await fsp.realpath(resolved.fullPath);
  if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
    throw new RouteError(403, "Acesso fora do workdir do serviço não é permitido.");
  }

  if (stat.isDirectory()) {
    const initialEntries = await readDirectoryEntriesFast(
      resolved.fullPath,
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
  }

  // Se o query path apontar para um arquivo, abre na pasta pai e marca o arquivo para abertura automática
  const parentRel = resolved.relativePath.includes("/")
    ? resolved.relativePath.slice(0, resolved.relativePath.lastIndexOf("/"))
    : "";
  const parentResolved = resolveSafeServicePath(service, parentRel);
  const initialEntries = await readDirectoryEntriesFast(
    parentResolved.fullPath,
    parentResolved.relativePath,
    parentResolved.displayRoot
  );

  return {
    ...service,
    idePath: {
      requestedPath: (rawPath || "").trim(),
      relativePath: parentResolved.relativePath,
      containerPath: parentResolved.displayPath,
      displayRoot: parentResolved.displayRoot,
      autoOpenFile: resolved.relativePath,
    },
    initialEntries,
  };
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

async function collectZipEntriesRecursive(
  diskPath: string,
  zipBaseName: string,
  out: ZipSourceEntry[],
  sizeTracker: { totalBytes: number },
  maxTotalBytes: number
): Promise<void> {
  const stat = await fsp.lstat(diskPath);
  if (stat.isSymbolicLink()) return;

  if (stat.isDirectory()) {
    const dirZipPath = zipBaseName.endsWith("/") ? zipBaseName : zipBaseName + "/";
    out.push({
      zipPath: dirZipPath,
      data: Buffer.alloc(0),
      mtime: stat.mtime,
      isDirectory: true,
    });

    const children = await fsp.readdir(diskPath);
    for (const child of children) {
      if (HIDDEN_INTERNAL_ROOT_ENTRIES.has(child)) continue;
      await collectZipEntriesRecursive(
        path.join(diskPath, child),
        dirZipPath + child,
        out,
        sizeTracker,
        maxTotalBytes
      );
    }
    return;
  }

  if (stat.isFile()) {
    sizeTracker.totalBytes += stat.size;
    if (sizeTracker.totalBytes > maxTotalBytes) {
      throw new RouteError(
        413,
        `Tamanho total dos arquivos excede o limite de ${Math.floor(maxTotalBytes / (1024 * 1024))}MB para compactação ZIP.`
      );
    }
    const data = await fsp.readFile(diskPath);
    out.push({
      zipPath: zipBaseName,
      data,
      mtime: stat.mtime,
      isDirectory: false,
    });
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
  await fsp.mkdir(service.workDir, { recursive: true });

  const resolved = resolveSafeServicePath(service, rawDirPath);
  let dirStat: fs.Stats;
  try {
    dirStat = await fsp.stat(resolved.fullPath);
  } catch {
    throw new RouteError(404, `Diretório não encontrado: ${resolved.displayPath}`);
  }
  if (!dirStat.isDirectory()) {
    throw new RouteError(400, "O caminho informado não é um diretório.");
  }

  const entries = await readDirectoryEntriesFast(
    resolved.fullPath,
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
  const resolved = resolveSafeServicePath(service, rawFilePath);

  if (!resolved.relativePath) {
    throw new RouteError(404, "Arquivo não encontrado.");
  }

  let stat: fs.Stats;
  try {
    stat = await fsp.stat(resolved.fullPath);
  } catch {
    throw new RouteError(404, "Arquivo não encontrado.");
  }

  if (stat.isDirectory()) {
    throw new RouteError(400, "Não é possível ler conteúdo de texto de uma pasta.");
  }
  if (stat.size > 2 * 1024 * 1024) {
    throw new RouteError(413, "Arquivo muito grande para exibição simples (limite 2MB). Use Download.");
  }

  const content = await fsp.readFile(resolved.fullPath, "utf8");
  return {
    name: path.basename(resolved.fullPath),
    relativePath: resolved.relativePath,
    displayPath: resolved.displayPath,
    size: stat.size,
    content,
  };
}

export async function writeServiceTextFile(
  workspaceId: string,
  serviceId: string,
  rawFilePath: string,
  content: string
): Promise<{ relativePath: string; displayPath: string; size: number }> {
  const service = getAppServiceFastMeta(workspaceId, serviceId);
  const resolved = resolveSafeServicePath(service, rawFilePath);

  if (!resolved.relativePath) {
    throw new RouteError(400, "Informe o caminho do arquivo.");
  }

  await fsp.mkdir(path.dirname(resolved.fullPath), { recursive: true });
  await fsp.writeFile(resolved.fullPath, content, "utf8");
  const stat = await fsp.stat(resolved.fullPath);

  return {
    relativePath: resolved.relativePath,
    displayPath: resolved.displayPath,
    size: stat.size,
  };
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

export async function resolveRawServiceFile(
  workspaceId: string,
  serviceId: string,
  rawFilePath: string
): Promise<{ fullPath: string; name: string }> {
  const service = getAppServiceFastMeta(workspaceId, serviceId);
  const resolved = resolveSafeServicePath(service, rawFilePath);

  if (!resolved.relativePath) {
    throw new RouteError(404, "Arquivo não encontrado.");
  }
  let stat: fs.Stats;
  try {
    stat = await fsp.stat(resolved.fullPath);
  } catch {
    throw new RouteError(404, "Arquivo não encontrado.");
  }
  if (stat.isDirectory()) {
    throw new RouteError(400, "O caminho informado é um diretório.");
  }

  return {
    fullPath: resolved.fullPath,
    name: path.basename(resolved.fullPath),
  };
}

export async function resolveUploadDestination(
  workspaceId: string,
  serviceId: string,
  rawDirPath: string | undefined,
  rawFileName: string
): Promise<{ fullPath: string; relativePath: string; displayPath: string }> {
  const service = getAppServiceFastMeta(workspaceId, serviceId);
  const safeName = validateSafeBaseName(rawFileName);
  const dirResolved = resolveSafeServicePath(service, rawDirPath);
  await fsp.mkdir(dirResolved.fullPath, { recursive: true });

  const targetRel = dirResolved.relativePath
    ? path.posix.join(dirResolved.relativePath, safeName)
    : safeName;
  const target = resolveSafeServicePath(service, targetRel);

  return {
    fullPath: target.fullPath,
    relativePath: target.relativePath,
    displayPath: target.displayPath,
  };
}

async function pickNonCollidingPath(destDir: string, baseName: string): Promise<string> {
  let candidate = path.join(destDir, baseName);
  if (!fs.existsSync(candidate)) return candidate;

  const ext = path.extname(baseName);
  const stem = ext ? baseName.slice(0, -ext.length) : baseName;
  for (let i = 1; i <= 500; i++) {
    candidate = path.join(destDir, `${stem}_copy${i}${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  return path.join(destDir, `${stem}_${Date.now()}${ext}`);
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
  await fsp.mkdir(service.workDir, { recursive: true });

  if (input.action === "mkdir") {
    const folderName = validateSafeBaseName(input.name || "");
    const parent = resolveSafeServicePath(service, input.path);
    const targetRel = parent.relativePath
      ? path.posix.join(parent.relativePath, folderName)
      : folderName;
    const target = resolveSafeServicePath(service, targetRel);
    await fsp.mkdir(target.fullPath, { recursive: true });
    return {
      ok: true,
      message: `Pasta "${folderName}" criada.`,
      createdPath: target.relativePath,
    };
  }

  if (input.action === "touch") {
    const fileName = validateSafeBaseName(input.name || "");
    const parent = resolveSafeServicePath(service, input.path);
    const targetRel = parent.relativePath
      ? path.posix.join(parent.relativePath, fileName)
      : fileName;
    const target = resolveSafeServicePath(service, targetRel);
    if (lstatOptionalSync(target.fullPath)) {
      throw new RouteError(409, `Já existe um arquivo ou pasta chamado "${fileName}".`);
    }
    await fsp.writeFile(target.fullPath, "", "utf8");
    return {
      ok: true,
      message: `Arquivo "${fileName}" criado.`,
      createdPath: target.relativePath,
    };
  }

  if (input.action === "rename") {
    const newName = validateSafeBaseName(input.name || "");
    const source = resolveSafeServicePath(service, input.path);
    if (!source.relativePath || !lstatOptionalSync(source.fullPath)) {
      throw new RouteError(404, "Item de origem não encontrado.");
    }
    const parentRel = path.posix.dirname(source.relativePath);
    const targetRel = parentRel === "." ? newName : path.posix.join(parentRel, newName);
    const target = resolveSafeServicePath(service, targetRel);
    if (lstatOptionalSync(target.fullPath)) {
      throw new RouteError(409, `Já existe um item chamado "${newName}".`);
    }
    await fsp.rename(source.fullPath, target.fullPath);
    return {
      ok: true,
      message: `Renomeado para "${newName}".`,
      createdPath: target.relativePath,
    };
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
      const resolved = resolveSafeServicePath(service, rawTarget, {
        allowExternalFinalSymlink: true,
      });
      if (!resolved.relativePath) {
        throw new RouteError(403, "Não é permitido remover a pasta raiz do workdir.");
      }
      const targetStat = lstatOptionalSync(resolved.fullPath);
      if (targetStat?.isSymbolicLink()) {
        await fsp.unlink(resolved.fullPath);
      } else {
        await fsp.rm(resolved.fullPath, { recursive: true, force: true });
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

    const destDir = resolveSafeServicePath(service, input.destination ?? input.path);
    if (!fs.existsSync(destDir.fullPath) || !(await fsp.stat(destDir.fullPath)).isDirectory()) {
      throw new RouteError(400, "Pasta de destino inválida.");
    }

    for (const rawSrc of sources) {
      const src = resolveSafeServicePath(service, rawSrc);
      if (!src.relativePath || !fs.existsSync(src.fullPath)) continue;

      // Impede copiar/mover pasta para dentro de si mesma
      if (
        destDir.fullPath === src.fullPath ||
        destDir.fullPath.startsWith(src.fullPath + path.sep)
      ) {
        throw new RouteError(
          400,
          `Não é possível ${input.action === "copy" ? "copiar" : "mover"} "${path.basename(src.fullPath)}" para dentro de si mesmo.`
        );
      }

      const baseName = path.basename(src.fullPath);
      const destPath =
        input.action === "copy"
          ? await pickNonCollidingPath(destDir.fullPath, baseName)
          : path.join(destDir.fullPath, baseName);

      if (destPath === src.fullPath) continue;

      if (input.action === "copy") {
        await fsp.cp(src.fullPath, destPath, {
          recursive: true,
          force: false,
          dereference: false,
          verbatimSymlinks: true,
        });
      } else {
        if (fs.existsSync(destPath)) {
          const safeMoveDest = await pickNonCollidingPath(destDir.fullPath, baseName);
          await fsp.rename(src.fullPath, safeMoveDest);
        } else {
          await fsp.rename(src.fullPath, destPath);
        }
      }
    }

    return {
      ok: true,
      message:
        input.action === "copy"
          ? `${sources.length} item(ns) copiado(s) para ${destDir.displayPath}.`
          : `${sources.length} item(ns) movido(s) para ${destDir.displayPath}.`,
    };
  }

  if (input.action === "compress") {
    const sources = (input.paths || []).filter(Boolean);
    if (sources.length === 0) {
      throw new RouteError(400, "Selecione pelo menos um arquivo ou pasta para compactar.");
    }

    const destDir = resolveSafeServicePath(service, input.path);
    const rawZipName = (input.name || "").trim();
    const defaultZipName = `arquivo_${Date.now()}.zip`;
    const baseZipName = validateSafeBaseName(
      rawZipName ? (rawZipName.toLowerCase().endsWith(".zip") ? rawZipName : `${rawZipName}.zip`) : defaultZipName
    );
    const zipTargetRel = destDir.relativePath
      ? path.posix.join(destDir.relativePath, baseZipName)
      : baseZipName;
    const zipTarget = resolveSafeServicePath(service, zipTargetRel);

    const zipEntries: ZipSourceEntry[] = [];
    const sizeTracker = { totalBytes: 0 };
    const maxBytes = 100 * 1024 * 1024;

    for (const rawSrc of sources) {
      const src = resolveSafeServicePath(service, rawSrc);
      if (!src.relativePath || !fs.existsSync(src.fullPath)) continue;
      await collectZipEntriesRecursive(
        src.fullPath,
        path.basename(src.fullPath),
        zipEntries,
        sizeTracker,
        maxBytes
      );
    }

    if (zipEntries.length === 0) {
      throw new RouteError(400, "Nenhum arquivo válido encontrado para compactar.");
    }

    const zipBuf = buildZipBuffer(zipEntries);
    await fsp.writeFile(zipTarget.fullPath, zipBuf);

    return {
      ok: true,
      message: `Arquivo "${baseZipName}" criado com sucesso.`,
      createdPath: zipTarget.relativePath,
    };
  }

  throw new RouteError(400, "Ação de arquivo não suportada.");
}

export async function prepareServiceDownload(
  workspaceId: string,
  serviceId: string,
  rawPaths: string[]
): Promise<
  | { mode: "file"; fullPath: string; filename: string }
  | { mode: "zip"; buffer: Buffer; filename: string }
> {
  const service = getAppServiceFastMeta(workspaceId, serviceId);
  const cleaned = rawPaths.filter(Boolean);

  if (cleaned.length === 0) {
    throw new RouteError(400, "Selecione pelo menos um arquivo para download.");
  }

  if (cleaned.length === 1) {
    const single = resolveSafeServicePath(service, cleaned[0]);
    if (!single.relativePath || !fs.existsSync(single.fullPath)) {
      throw new RouteError(404, "Arquivo não encontrado.");
    }
    const stat = await fsp.stat(single.fullPath);
    if (stat.isFile()) {
      return {
        mode: "file",
        fullPath: single.fullPath,
        filename: path.basename(single.fullPath),
      };
    }
  }

  // Mais de 1 arquivo selecionado (ou 1 pasta): compacta automaticamente em ZIP
  const zipEntries: ZipSourceEntry[] = [];
  const sizeTracker = { totalBytes: 0 };
  const maxBytes = 100 * 1024 * 1024;

  for (const rawP of cleaned) {
    const resolved = resolveSafeServicePath(service, rawP);
    if (!resolved.relativePath || !fs.existsSync(resolved.fullPath)) continue;
    await collectZipEntriesRecursive(
      resolved.fullPath,
      path.basename(resolved.fullPath),
      zipEntries,
      sizeTracker,
      maxBytes
    );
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
