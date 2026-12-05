import { RouteError } from "@app/router";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import zlib from "node:zlib";

const TAR_BLOCK_SIZE = 512;
const MAX_ARCHIVE_UNCOMPRESSED_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
const MAX_ARCHIVE_ENTRIES = 100_000;
const MAX_ENTRY_SIZE_BYTES = 1024 * 1024 * 1024; // 1 GiB
const MAX_META_PAYLOAD_BYTES = 64 * 1024; // 64 KiB for PAX / GNU longname / longlink
const MAX_PATH_LENGTH = 4096;
const MAX_SYMLINK_HOPS = 40;

const FD_O_RDONLY = fs.constants.O_RDONLY;
const FD_O_WRONLY = fs.constants.O_WRONLY;
const FD_O_CREAT = fs.constants.O_CREAT;
const FD_O_TRUNC = fs.constants.O_TRUNC;
const FD_O_EXCL = fs.constants.O_EXCL;
const FD_O_DIRECTORY = fs.constants.O_DIRECTORY ?? 0;
const FD_O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

function fdPath(dirFd: number, entryName: string): string {
  return `/proc/self/fd/${dirFd}/${entryName}`;
}

interface ParsedTarEntryHeader {
  name: string;
  linkname: string;
  typeflag: string;
  size: number;
  mode: number;
}

interface TarEntryCallbacks {
  onEntryStart: (entry: ParsedTarEntryHeader) => Promise<void>;
  onEntryData?: (chunk: Buffer) => Promise<void>;
  onEntryEnd?: () => Promise<void>;
}

function isZeroBlock(block: Buffer): boolean {
  for (let i = 0; i < TAR_BLOCK_SIZE; i++) {
    if (block[i] !== 0) return false;
  }
  return true;
}

function readCString(buf: Buffer, start: number, length: number): string {
  const end = Math.min(buf.length, start + length);
  let nul = start;
  while (nul < end && buf[nul] !== 0) {
    nul++;
  }
  return buf.subarray(start, nul).toString("utf8");
}

function parseTarNumber(buf: Buffer, start: number, length: number, fieldName: string): number {
  const slice = buf.subarray(start, start + length);
  if (slice.length === 0) return 0;

  // GNU base-256 encoding (bit 7 of first byte set)
  if ((slice[0] & 0x80) !== 0) {
    if ((slice[0] & 0x40) !== 0) {
      throw new RouteError(400, `Cabeçalho tar inválido (campo ${fieldName} negativo).`);
    }
    let val = slice[0] & 0x3f;
    for (let i = 1; i < slice.length; i++) {
      val = val * 256 + slice[i];
      if (!Number.isSafeInteger(val)) {
        throw new RouteError(400, `Cabeçalho tar inválido (overflow no campo ${fieldName}).`);
      }
    }
    return val;
  }

  const raw = readCString(buf, start, length).trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) {
    throw new RouteError(400, `Cabeçalho tar inválido (campo ${fieldName} malformado).`);
  }
  const parsed = Number.parseInt(raw, 8);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new RouteError(400, `Cabeçalho tar inválido (valor inválido em ${fieldName}).`);
  }
  return parsed;
}

function verifyHeaderChecksum(header: Buffer): void {
  const stored = parseTarNumber(header, 148, 8, "checksum");
  let unsignedSum = 0;
  let signedSum = 0;
  for (let i = 0; i < TAR_BLOCK_SIZE; i++) {
    const byte = i >= 148 && i < 156 ? 0x20 : header[i];
    unsignedSum += byte;
    signedSum += byte < 128 ? byte : byte - 256;
  }
  if (stored !== unsignedSum && stored !== signedSum) {
    throw new RouteError(400, "Arquivo de backup tar corrompido (checksum inválido).");
  }
}

function parsePaxRecords(payload: Buffer): Record<string, string> {
  const records: Record<string, string> = {};
  let offset = 0;
  while (offset < payload.length) {
    const spaceIdx = payload.indexOf(0x20, offset);
    if (spaceIdx === -1) break;

    const lenStr = payload.subarray(offset, spaceIdx).toString("ascii").trim();
    const recordLen = Number.parseInt(lenStr, 10);
    if (!Number.isFinite(recordLen) || recordLen <= 0 || offset + recordLen > payload.length) {
      throw new RouteError(400, "Cabeçalho estendido PAX malformado no arquivo de backup.");
    }

    const recordEnd = offset + recordLen;
    // Record ends with '\n'
    const bodyEnd = payload[recordEnd - 1] === 0x0a ? recordEnd - 1 : recordEnd;
    const eqIdx = payload.indexOf(0x3d, spaceIdx + 1);
    if (eqIdx !== -1 && eqIdx < bodyEnd) {
      const key = payload.subarray(spaceIdx + 1, eqIdx).toString("utf8");
      const value = payload.subarray(eqIdx + 1, bodyEnd).toString("utf8");
      records[key] = value;
    }

    offset = recordEnd;
  }
  return records;
}

/**
 * Normaliza e valida um caminho relativo POSIX extraído de um arquivo TAR.
 * Retorna `""` apenas para a raiz do arquivo (`.` ou `./`).
 */
export function normalizeSafeTarPath(
  rawPath: string,
  options?: { allowRoot?: boolean; label?: string }
): string {
  const label = options?.label || "caminho";
  if (rawPath.length > MAX_PATH_LENGTH) {
    throw new RouteError(400, `Backup bloqueado: ${label} excede o tamanho máximo permitido.`);
  }
  if (rawPath.includes("\0")) {
    throw new RouteError(400, `Backup bloqueado: ${label} contém byte NUL.`);
  }
  if (rawPath.includes("\\")) {
    throw new RouteError(400, `Backup bloqueado: ${label} contém barra invertida insegura ("${rawPath}").`);
  }
  if (rawPath.startsWith("/")) {
    throw new RouteError(400, `Backup bloqueado: ${label} absoluto não permitido ("${rawPath}").`);
  }
  if (/^[a-zA-Z]:/.test(rawPath)) {
    throw new RouteError(400, `Backup bloqueado: ${label} com prefixo de unidade não permitido ("${rawPath}").`);
  }

  const parts = rawPath.split("/");
  const cleanSegments: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      throw new RouteError(
        400,
        `Backup bloqueado: ${label} contém path traversal ("${rawPath}").`
      );
    }
    cleanSegments.push(part);
  }

  if (cleanSegments.length === 0) {
    if (options?.allowRoot) return "";
    throw new RouteError(400, `Backup bloqueado: ${label} vazio ou inválido ("${rawPath}").`);
  }

  return cleanSegments.join("/");
}

/**
 * Simula a resolução completa de um symlink (incluindo cadeias multi-hop entre symlinks
 * presentes no próprio arquivo TAR) para garantir que NENHUM symlink escape da raiz do destino.
 */
function assertSymlinkStaysInsideRoot(
  symPath: string,
  rawLinkTarget: string,
  symlinkMap: Map<string, string>
): void {
  if (!rawLinkTarget || rawLinkTarget.length > MAX_PATH_LENGTH) {
    throw new RouteError(400, `Backup bloqueado: destino de symlink inválido em "${symPath}".`);
  }
  if (rawLinkTarget.includes("\0") || rawLinkTarget.includes("\\")) {
    throw new RouteError(400, `Backup bloqueado: destino de symlink contém caracteres inseguros em "${symPath}".`);
  }
  if (rawLinkTarget.startsWith("/")) {
    throw new RouteError(
      400,
      `Backup bloqueado: symlink absoluto ("${symPath}" -> "${rawLinkTarget}") não é permitido.`
    );
  }

  const baseDir = path.posix.dirname(symPath);
  const stack: string[] = baseDir === "." ? [] : baseDir.split("/").filter(Boolean);
  const queue: string[] = rawLinkTarget.split("/");
  let hops = 0;

  while (queue.length > 0) {
    const seg = queue.shift()!;
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length === 0) {
        throw new RouteError(
          400,
          `Backup bloqueado: symlink "${symPath}" -> "${rawLinkTarget}" escapa do diretório do serviço.`
        );
      }
      stack.pop();
      continue;
    }

    stack.push(seg);
    const currentPath = stack.join("/");
    const chainedTarget = symlinkMap.get(currentPath);
    if (chainedTarget !== undefined) {
      hops++;
      if (hops > MAX_SYMLINK_HOPS) {
        throw new RouteError(
          400,
          `Backup bloqueado: cadeia/loop de symlinks excessivo a partir de "${symPath}".`
        );
      }
      if (chainedTarget.startsWith("/")) {
        throw new RouteError(
          400,
          `Backup bloqueado: cadeia de symlinks a partir de "${symPath}" aponta para caminho absoluto.`
        );
      }
      // Remove o próprio symlink da pilha e injeta seu destino na frente da fila
      stack.pop();
      const targetSegs = chainedTarget.split("/");
      for (let i = targetSegs.length - 1; i >= 0; i--) {
        queue.unshift(targetSegs[i]);
      }
    }
  }
}

/**
 * Faz parsing streaming de um buffer .tar.gz sem carregar o conteúdo descomprimido inteiro em RAM.
 * Suporta POSIX USTAR, GNU LongName ('L'), GNU LongLink ('K') e cabeçalhos PAX ('x', 'g', 'X').
 */
async function streamTarGzEntries(
  archiveBuffer: Buffer,
  callbacks: TarEntryCallbacks,
  signal?: AbortSignal
): Promise<{ totalUncompressedBytes: number; entryCount: number }> {
  const gunzip = zlib.createGunzip();
  const source = Readable.from([archiveBuffer]);
  source.pipe(gunzip);

  let totalUncompressedBytes = 0;
  let entryCount = 0;

  type ParserState = "header" | "payload" | "padding" | "done";
  let state: ParserState = "header";
  let consecutiveZeroBlocks = 0;

  const headerBuf = Buffer.alloc(TAR_BLOCK_SIZE);
  let headerFilled = 0;

  let remainingPayload = 0;
  let remainingPadding = 0;
  let currentMetaType: "L" | "K" | "x" | "g" | null = null;
  let currentMetaChunks: Buffer[] = [];
  let currentMetaBytes = 0;
  let isNormalEntry = false;

  let nextLongName: string | null = null;
  let nextLongLink: string | null = null;
  let nextPax: Record<string, string> | null = null;
  let globalPax: Record<string, string> = {};

  try {
    for await (const rawChunk of gunzip) {
      if (signal?.aborted) {
        throw new RouteError(499, "Extração do backup cancelada.");
      }
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      totalUncompressedBytes += chunk.length;
      if (totalUncompressedBytes > MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
        throw new RouteError(
          400,
          "Backup bloqueado: tamanho descomprimido excede o limite máximo permitido (2 GiB)."
        );
      }

      let pos = 0;
      while (pos < chunk.length && state !== "done") {
        if (state === "header") {
          const need = TAR_BLOCK_SIZE - headerFilled;
          const take = Math.min(need, chunk.length - pos);
          chunk.copy(headerBuf, headerFilled, pos, pos + take);
          headerFilled += take;
          pos += take;

          if (headerFilled < TAR_BLOCK_SIZE) {
            continue;
          }
          headerFilled = 0;

          if (isZeroBlock(headerBuf)) {
            consecutiveZeroBlocks++;
            if (consecutiveZeroBlocks >= 2) {
              state = "done";
            }
            continue;
          }
          consecutiveZeroBlocks = 0;

          verifyHeaderChecksum(headerBuf);

          const rawTypeByte = headerBuf[156];
          const typeflag = rawTypeByte === 0 ? "0" : String.fromCharCode(rawTypeByte);
          const rawName = readCString(headerBuf, 0, 100);
          const rawLinkname = readCString(headerBuf, 157, 100);
          const magic = headerBuf.subarray(257, 263).toString("ascii");
          // Apenas POSIX USTAR ("ustar\0") usa bytes 345..499 como prefix; GNU tar ("ustar ") usa atime/ctime ali e 'L'/'K' para nomes longos
          const rawPrefix = magic === "ustar\0" ? readCString(headerBuf, 345, 155) : "";
          const ustarName = rawPrefix ? `${rawPrefix}/${rawName}` : rawName;
          const rawMode = parseTarNumber(headerBuf, 100, 8, "mode");
          const rawSize = parseTarNumber(headerBuf, 124, 12, "size");

          if (typeflag === "L" || typeflag === "K" || typeflag === "x" || typeflag === "g" || typeflag === "X") {
            if (rawSize > MAX_META_PAYLOAD_BYTES) {
              throw new RouteError(400, "Backup bloqueado: cabeçalho de metadados tar muito grande.");
            }
            currentMetaType = typeflag === "X" ? "x" : typeflag;
            currentMetaChunks = [];
            currentMetaBytes = 0;
            isNormalEntry = false;
            remainingPayload = rawSize;
            remainingPadding = (TAR_BLOCK_SIZE - (rawSize % TAR_BLOCK_SIZE)) % TAR_BLOCK_SIZE;
            if (remainingPayload > 0) {
              state = "payload";
            } else if (remainingPadding > 0) {
              state = "padding";
            } else {
              state = "header";
            }
            continue;
          }

          // Ignora GNU volume header ('V') sem dados
          if (typeflag === "V") {
            currentMetaType = null;
            isNormalEntry = false;
            remainingPayload = rawSize;
            remainingPadding = (TAR_BLOCK_SIZE - (rawSize % TAR_BLOCK_SIZE)) % TAR_BLOCK_SIZE;
            state = remainingPayload > 0 ? "payload" : remainingPadding > 0 ? "padding" : "header";
            continue;
          }

          entryCount++;
          if (entryCount > MAX_ARCHIVE_ENTRIES) {
            throw new RouteError(
              400,
              `Backup bloqueado: excede o limite máximo de ${MAX_ARCHIVE_ENTRIES} entradas.`
            );
          }

          const mergedPax: Record<string, string> = {
            ...globalPax,
            ...(nextPax || {}),
          };

          const resolvedName = mergedPax.path ?? nextLongName ?? ustarName;
          const resolvedLinkname = mergedPax.linkpath ?? nextLongLink ?? rawLinkname;
          let resolvedSize = rawSize;
          if (mergedPax.size !== undefined) {
            if (!/^\d+$/.test(mergedPax.size.trim())) {
              throw new RouteError(400, "Cabeçalho PAX contém tamanho inválido.");
            }
            resolvedSize = Number.parseInt(mergedPax.size.trim(), 10);
            if (!Number.isSafeInteger(resolvedSize) || resolvedSize < 0) {
              throw new RouteError(400, "Cabeçalho PAX contém tamanho fora dos limites.");
            }
          }

          nextLongName = null;
          nextLongLink = null;
          nextPax = null;

          if (resolvedSize > MAX_ENTRY_SIZE_BYTES) {
            throw new RouteError(
              400,
              `Backup bloqueado: arquivo "${resolvedName}" excede o limite de 1 GiB por entrada.`
            );
          }

          currentMetaType = null;
          isNormalEntry = true;

          await callbacks.onEntryStart({
            name: resolvedName,
            linkname: resolvedLinkname,
            typeflag,
            size: resolvedSize,
            mode: rawMode,
          });

          remainingPayload = resolvedSize;
          remainingPadding = (TAR_BLOCK_SIZE - (resolvedSize % TAR_BLOCK_SIZE)) % TAR_BLOCK_SIZE;

          if (remainingPayload > 0) {
            state = "payload";
          } else {
            if (callbacks.onEntryEnd) {
              await callbacks.onEntryEnd();
            }
            isNormalEntry = false;
            state = remainingPadding > 0 ? "padding" : "header";
          }
        } else if (state === "payload") {
          const take = Math.min(remainingPayload, chunk.length - pos);
          const slice = chunk.subarray(pos, pos + take);
          pos += take;
          remainingPayload -= take;

          if (currentMetaType) {
            currentMetaBytes += slice.length;
            if (currentMetaBytes > MAX_META_PAYLOAD_BYTES) {
              throw new RouteError(400, "Backup bloqueado: metadados tar excederam o limite.");
            }
            currentMetaChunks.push(Buffer.from(slice));
          } else if (isNormalEntry && callbacks.onEntryData) {
            await callbacks.onEntryData(slice);
          }

          if (remainingPayload === 0) {
            if (currentMetaType) {
              const payloadBuf = Buffer.concat(currentMetaChunks);
              if (currentMetaType === "L") {
                nextLongName = readCString(payloadBuf, 0, payloadBuf.length);
              } else if (currentMetaType === "K") {
                nextLongLink = readCString(payloadBuf, 0, payloadBuf.length);
              } else if (currentMetaType === "x") {
                nextPax = { ...(nextPax || {}), ...parsePaxRecords(payloadBuf) };
              } else if (currentMetaType === "g") {
                globalPax = { ...globalPax, ...parsePaxRecords(payloadBuf) };
              }
              currentMetaType = null;
              currentMetaChunks = [];
              currentMetaBytes = 0;
            } else if (isNormalEntry) {
              if (callbacks.onEntryEnd) {
                await callbacks.onEntryEnd();
              }
              isNormalEntry = false;
            }
            state = remainingPadding > 0 ? "padding" : "header";
          }
        } else if (state === "padding") {
          const take = Math.min(remainingPadding, chunk.length - pos);
          pos += take;
          remainingPadding -= take;
          if (remainingPadding === 0) {
            state = "header";
          }
        }
      }
    }
  } catch (err: any) {
    source.destroy();
    gunzip.destroy();
    if (err instanceof RouteError) throw err;
    throw new RouteError(
      400,
      `Arquivo de backup (.tar.gz) inválido ou corrompido: ${err?.message || "erro de leitura"}`
    );
  }

  if (state === "payload" || state === "padding" || headerFilled !== 0) {
    throw new RouteError(400, "Arquivo de backup (.tar.gz) truncado ou corrompido.");
  }

  return { totalUncompressedBytes, entryCount };
}

/**
 * Percorre segmento por segmento a partir de `realRoot` usando `O_DIRECTORY | O_NOFOLLOW`.
 * Nunca segue nenhum symlink (nem pré-existente em `workDir` nem recém-criado).
 */
async function openSafeDirChain(
  realRoot: string,
  segments: string[],
  createMissing: boolean
): Promise<fsp.FileHandle> {
  let curFh = await fsp.open(realRoot, FD_O_RDONLY | FD_O_DIRECTORY | FD_O_NOFOLLOW);

  try {
    for (const seg of segments) {
      if (!seg || seg === "." || seg === ".." || seg.includes("/") || seg.includes("\0")) {
        throw new RouteError(400, `Segmento de diretório inválido durante extração ("${seg}").`);
      }

      const nextProcPath = fdPath(curFh.fd, seg);
      let nextFh: fsp.FileHandle;

      try {
        nextFh = await fsp.open(nextProcPath, FD_O_RDONLY | FD_O_DIRECTORY | FD_O_NOFOLLOW);
      } catch (err: any) {
        if (err?.code === "ENOENT" && createMissing) {
          try {
            await fsp.mkdir(nextProcPath, 0o755);
          } catch (mkdirErr: any) {
            if (mkdirErr?.code !== "EEXIST") throw mkdirErr;
          }
          nextFh = await fsp.open(nextProcPath, FD_O_RDONLY | FD_O_DIRECTORY | FD_O_NOFOLLOW);
        } else if (err?.code === "ELOOP" || err?.code === "ENOTDIR") {
          const st = await fsp.lstat(nextProcPath).catch(() => null);
          if (st?.isSymbolicLink()) {
            throw new RouteError(
              400,
              `Extração bloqueada: o caminho "${seg}" é um link simbólico e não pode ser atravessado.`
            );
          }
          throw new RouteError(
            400,
            `Extração bloqueada: "${seg}" não é um diretório válido.`
          );
        } else {
          throw err;
        }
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
 * Verifica no sistema de arquivos real se um symlink recém-criado (mesmo encadeando
 * com symlinks pré-existentes no diretório do serviço) resolve estritamente dentro de `realRoot`.
 */
async function verifyRealFilesystemSymlinkContained(
  realRoot: string,
  relSymlinkPath: string
): Promise<void> {
  const stack: string[] = [];
  const queue = relSymlinkPath.split("/").filter(Boolean);
  let hops = 0;

  while (queue.length > 0) {
    const seg = queue.shift()!;
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length === 0) {
        throw new RouteError(
          400,
          `Backup bloqueado: symlink "${relSymlinkPath}" resolve fora do diretório do serviço.`
        );
      }
      stack.pop();
      continue;
    }

    const parentFh = await openSafeDirChain(realRoot, stack, false).catch(() => null);
    if (!parentFh) {
      // Destino ainda não existe no disco (symlink pendente relativo); já garantimos via pilha que não sai da raiz
      stack.push(seg);
      continue;
    }

    let st: fs.Stats | null = null;
    let linkTarget: string | null = null;
    try {
      const entryPath = fdPath(parentFh.fd, seg);
      st = await fsp.lstat(entryPath).catch(() => null);
      if (st?.isSymbolicLink()) {
        linkTarget = await fsp.readlink(entryPath);
      }
    } finally {
      await parentFh.close().catch(() => {});
    }

    if (st?.isSymbolicLink() && linkTarget !== null) {
      hops++;
      if (hops > MAX_SYMLINK_HOPS) {
        throw new RouteError(
          400,
          `Backup bloqueado: loop de symlinks detectado em "${relSymlinkPath}".`
        );
      }
      if (linkTarget.startsWith("/") || linkTarget.includes("\0") || linkTarget.includes("\\")) {
        throw new RouteError(
          400,
          `Backup bloqueado: symlink "${relSymlinkPath}" encadeia para alvo externo ("${linkTarget}").`
        );
      }
      const targetSegs = linkTarget.split("/");
      for (let i = targetSegs.length - 1; i >= 0; i--) {
        queue.unshift(targetSegs[i]);
      }
      continue;
    }

    stack.push(seg);
  }
}

/**
 * Extrai um arquivo `.tar.gz` com segurança estrita contra Tar Slip, symlinks maliciosos
 * (diretos, multi-hop ou pré-existentes), hardlinks externos, arquivos especiais (devices/FIFOs),
 * cabeçalhos PAX/GNU manipulados e bombas de descompressão.
 *
 * Opera em 2 fases usando o mesmo parser Node.js (zero divergência entre validador e extrator):
 * - Fase 1: valida integralmente o arquivo em memória sem gravar nada em disco.
 * - Fase 2: extrai usando `O_DIRECTORY | O_NOFOLLOW` + `/proc/self/fd`, criando symlinks seguros
 *   somente ao final e validando que permanecem contidos em `targetDir` no filesystem real.
 */
export async function extractSafeTarGz(
  archiveBuffer: Buffer,
  targetDir: string,
  options?: { signal?: AbortSignal }
): Promise<void> {
  if (!archiveBuffer || archiveBuffer.length === 0) {
    throw new RouteError(400, "Arquivo de backup vazio.");
  }

  // =========================================================================
  // FASE 1: Validação completa em memória (ZERO escrita em disco)
  // =========================================================================
  const allEntries: Array<{ path: string; typeflag: string }> = [];
  const symlinkMap = new Map<string, string>();
  const regularFiles = new Set<string>();

  await streamTarGzEntries(
    archiveBuffer,
    {
      onEntryStart: async (entry) => {
        const { typeflag } = entry;
        if (typeflag !== "0" && typeflag !== "5" && typeflag !== "2" && typeflag !== "1") {
          throw new RouteError(
            400,
            `Backup bloqueado: tipo de entrada tar não permitido (tipo "${typeflag}" em "${entry.name}").`
          );
        }

        const normPath = normalizeSafeTarPath(entry.name, {
          allowRoot: typeflag === "5",
          label: "caminho",
        });

        if (!normPath) {
          // Entrada raiz "." de diretório — válida e ignorada
          return;
        }

        allEntries.push({ path: normPath, typeflag });

        if (typeflag === "0") {
          regularFiles.add(normPath);
        } else if (typeflag === "2") {
          if (entry.size !== 0) {
            throw new RouteError(400, `Backup bloqueado: symlink "${normPath}" possui payload inválido.`);
          }
          if (!entry.linkname || entry.linkname.startsWith("/")) {
            throw new RouteError(
              400,
              `Backup bloqueado: symlink inseguro ("${normPath}" -> "${entry.linkname}").`
            );
          }
          // Valida mesmo se houver entradas duplicadas posteriores para o mesmo caminho
          const prev = symlinkMap.get(normPath);
          if (prev !== undefined) {
            assertSymlinkStaysInsideRoot(normPath, prev, symlinkMap);
          }
          symlinkMap.set(normPath, entry.linkname);
        } else if (typeflag === "1") {
          const normTarget = normalizeSafeTarPath(entry.linkname, {
            allowRoot: false,
            label: "alvo de hardlink",
          });
          if (!regularFiles.has(normTarget)) {
            throw new RouteError(
              400,
              `Backup bloqueado: hardlink "${normPath}" -> "${entry.linkname}" não aponta para um arquivo regular já presente no backup.`
            );
          }
          regularFiles.add(normPath);
        }
      },
    },
    options?.signal
  );

  // Impede que qualquer entrada atravesse um symlink declarado em qualquer ponto do arquivo
  if (symlinkMap.size > 0) {
    for (const [symPath, linkTarget] of symlinkMap.entries()) {
      assertSymlinkStaysInsideRoot(symPath, linkTarget, symlinkMap);
    }

    for (const entry of allEntries) {
      const segs = entry.path.split("/");
      let prefix = "";
      for (let i = 0; i < segs.length - 1; i++) {
        prefix = prefix ? `${prefix}/${segs[i]}` : segs[i];
        if (symlinkMap.has(prefix)) {
          throw new RouteError(
            400,
            `Backup bloqueado: a entrada "${entry.path}" tenta atravessar o symlink "${prefix}".`
          );
        }
      }
    }
  }

  // =========================================================================
  // FASE 2: Extração isolada com O_DIRECTORY | O_NOFOLLOW via /proc/self/fd
  // =========================================================================
  await fsp.mkdir(targetDir, { recursive: true });
  const realRoot = await fsp.realpath(targetDir);

  const deferredSymlinks = new Map<string, string>();
  let activeFileFh: fsp.FileHandle | null = null;
  let activeFileMode = 0o644;

  const closeActiveFile = async (): Promise<void> => {
    if (!activeFileFh) return;
    const fh = activeFileFh;
    activeFileFh = null;
    try {
      // Remove bits especiais (setuid/setgid/sticky) mantendo apenas rwx padrão
      await fh.chmod(activeFileMode).catch(() => {});
    } finally {
      await fh.close().catch(() => {});
    }
  };

  try {
    await streamTarGzEntries(
      archiveBuffer,
      {
        onEntryStart: async (entry) => {
          await closeActiveFile();

          const normPath = normalizeSafeTarPath(entry.name, {
            allowRoot: entry.typeflag === "5",
            label: "caminho",
          });
          if (!normPath) return;

          const segments = normPath.split("/");
          const baseName = segments[segments.length - 1];
          const parentSegs = segments.slice(0, -1);

          if (entry.typeflag === "5") {
            const dirFh = await openSafeDirChain(realRoot, segments, true);
            try {
              const safeMode = ((entry.mode & 0o777) || 0o755) | 0o700;
              await dirFh.chmod(safeMode).catch(() => {});
            } finally {
              await dirFh.close().catch(() => {});
            }
            return;
          }

          if (entry.typeflag === "2") {
            deferredSymlinks.set(normPath, entry.linkname);
            return;
          }

          if (entry.typeflag === "1") {
            deferredSymlinks.delete(normPath);
            const targetNorm = normalizeSafeTarPath(entry.linkname, {
              allowRoot: false,
              label: "alvo de hardlink",
            });
            const srcSegs = targetNorm.split("/");
            const srcBase = srcSegs[srcSegs.length - 1];
            const srcParentSegs = srcSegs.slice(0, -1);

            const srcParentFh = await openSafeDirChain(realRoot, srcParentSegs, false);
            const dstParentFh = await openSafeDirChain(realRoot, parentSegs, true);
            try {
              const srcPath = fdPath(srcParentFh.fd, srcBase);
              const dstPath = fdPath(dstParentFh.fd, baseName);
              const srcStat = await fsp.lstat(srcPath);
              if (srcStat.isSymbolicLink() || !srcStat.isFile()) {
                throw new RouteError(
                  400,
                  `Backup bloqueado: alvo de hardlink "${targetNorm}" não é um arquivo regular.`
                );
              }
              await fsp.unlink(dstPath).catch((e: any) => {
                if (e?.code !== "ENOENT") throw e;
              });
              await fsp.link(srcPath, dstPath);
            } finally {
              await dstParentFh.close().catch(() => {});
              await srcParentFh.close().catch(() => {});
            }
            return;
          }

          if (entry.typeflag === "0") {
            deferredSymlinks.delete(normPath);
            const parentFh = await openSafeDirChain(realRoot, parentSegs, true);
            try {
              const targetProcPath = fdPath(parentFh.fd, baseName);
              const existingStat = await fsp.lstat(targetProcPath).catch(() => null);
              let openFlags = FD_O_WRONLY | FD_O_CREAT | FD_O_TRUNC | FD_O_NOFOLLOW;
              if (existingStat?.isSymbolicLink()) {
                // Substitui symlink pré-existente sem nunca seguir o alvo dele (imune a TOCTOU com O_EXCL)
                await fsp.unlink(targetProcPath);
                openFlags = FD_O_WRONLY | FD_O_CREAT | FD_O_EXCL | FD_O_NOFOLLOW;
              } else if (existingStat?.isDirectory()) {
                throw new RouteError(
                  400,
                  `Falha ao extrair "${normPath}": já existe um diretório neste caminho.`
                );
              }
              activeFileMode = (entry.mode & 0o777) || 0o644;
              activeFileFh = await fsp.open(targetProcPath, openFlags, 0o600);
            } finally {
              await parentFh.close().catch(() => {});
            }
          }
        },
        onEntryData: async (chunk) => {
          if (!activeFileFh) return;
          let written = 0;
          while (written < chunk.length) {
            const res = await activeFileFh.write(chunk, written, chunk.length - written);
            written += res.bytesWritten;
          }
        },
        onEntryEnd: async () => {
          await closeActiveFile();
        },
      },
      options?.signal
    );
  } finally {
    await closeActiveFile();
  }

  // Cria symlinks validados somente após todos os diretórios e arquivos regulares existirem
  const createdSymlinks: string[] = [];
  try {
    for (const [normPath, linkTarget] of deferredSymlinks.entries()) {
      const segments = normPath.split("/");
      const baseName = segments[segments.length - 1];
      const parentSegs = segments.slice(0, -1);

      const parentFh = await openSafeDirChain(realRoot, parentSegs, true);
      try {
        const targetProcPath = fdPath(parentFh.fd, baseName);
        const existingStat = await fsp.lstat(targetProcPath).catch(() => null);
        if (existingStat) {
          if (existingStat.isDirectory()) {
            throw new RouteError(
              400,
              `Falha ao criar symlink "${normPath}": já existe um diretório neste caminho.`
            );
          }
          await fsp.unlink(targetProcPath);
        }
        await fsp.symlink(linkTarget, targetProcPath);
        createdSymlinks.push(normPath);
      } finally {
        await parentFh.close().catch(() => {});
      }
    }

    // Verificação final no filesystem real (pega encadeamento com symlinks pré-existentes no workDir)
    for (const symPath of createdSymlinks) {
      await verifyRealFilesystemSymlinkContained(realRoot, symPath);
    }
  } catch (err) {
    // Reverte symlinks criados caso a verificação final detecte escape por encadeamento pré-existente
    for (const symPath of createdSymlinks) {
      const segs = symPath.split("/");
      const baseName = segs[segs.length - 1];
      const parentSegs = segs.slice(0, -1);
      const parentFh = await openSafeDirChain(realRoot, parentSegs, false).catch(() => null);
      if (parentFh) {
        await fsp.unlink(fdPath(parentFh.fd, baseName)).catch(() => {});
        await parentFh.close().catch(() => {});
      }
    }
    throw err;
  }
}
