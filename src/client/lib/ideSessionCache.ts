// Cache de sessão (arquivos abertos) e recuperação de edições locais com hash SHA-256
// Armazenado no localStorage por workspace + serviço (compatível com Chrome 100+)

export type CachedFileKind = "text" | "image" | "video" | "binary";

export interface CachedOpenFileRef {
  relativePath: string;
  name: string;
  kind: CachedFileKind;
}

export interface CachedOpenTabsState {
  files: CachedOpenFileRef[];
  activePath: string | null;
  updatedAt: number;
}

export interface CachedRecoveryEntry {
  relativePath: string;
  originalHash: string;
  draftContent: string;
  updatedAt: number;
}

export type RecoveryEvaluation =
  | {
      status: "none";
      serverHash: string;
    }
  | {
      status: "recovered";
      serverHash: string;
      draftContent: string;
      updatedAt: number;
    }
  | {
      status: "conflict";
      serverHash: string;
      originalHash: string;
      draftContent: string;
      updatedAt: number;
    };

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

var OPEN_TABS_KEY_PREFIX = "starlight_ide_open_tabs_v1:";
var RECOVERY_KEY_PREFIX = "starlight_ide_recovery_v1:";
var MAX_CACHED_OPEN_TABS = 40;
var MAX_DRAFT_CHARS = 1500000; // ~1.5 MB por rascunho no localStorage

function getStorage(override?: StorageLike): StorageLike | null {
  if (override) return override;
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
  } catch (_e) {
    // modo privado / bloqueado
  }
  return null;
}

function buildScopeKey(prefix: string, workspaceId: string, serviceId: string): string {
  return prefix + (workspaceId || "_") + ":" + (serviceId || "_");
}

// ===========================================================
// SHA-256 síncrono em JS puro (UTF-8 -> hex 64 chars)
// ===========================================================

var SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function utf8ToBytes(str: string): Uint8Array {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(str);
  }
  var out: number[] = [];
  for (var i = 0; i < str.length; i++) {
    var code = str.charCodeAt(i);
    if (code < 0x80) {
      out.push(code);
    } else if (code < 0x800) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      var next = str.charCodeAt(++i);
      var cp = 0x10000 + (((code - 0xd800) << 10) | (next - 0xdc00));
      out.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f)
      );
    } else {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }
  return new Uint8Array(out);
}

function rotr(val: number, bits: number): number {
  return (val >>> bits) | (val << (32 - bits));
}

function toHex32(val: number): string {
  var hex = (val >>> 0).toString(16);
  while (hex.length < 8) hex = "0" + hex;
  return hex;
}

export function computeContentHash(text: string): string {
  var bytes = utf8ToBytes(text || "");
  var bitLenHi = Math.floor((bytes.length * 8) / 0x100000000);
  var bitLenLo = (bytes.length * 8) >>> 0;

  var paddedLen = ((bytes.length + 9 + 63) >> 6) << 6;
  var buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;

  var view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, bitLenHi, false);
  view.setUint32(paddedLen - 4, bitLenLo, false);

  var h0 = 0x6a09e667;
  var h1 = 0xbb67ae85;
  var h2 = 0x3c6ef372;
  var h3 = 0xa54ff53a;
  var h4 = 0x510e527f;
  var h5 = 0x9b05688c;
  var h6 = 0x1f83d9ab;
  var h7 = 0x5be0cd19;

  var w = new Int32Array(64);

  for (var offset = 0; offset < paddedLen; offset += 64) {
    for (var i = 0; i < 16; i++) {
      w[i] = view.getInt32(offset + i * 4, false);
    }
    for (var j = 16; j < 64; j++) {
      var s0 = rotr(w[j - 15], 7) ^ rotr(w[j - 15], 18) ^ (w[j - 15] >>> 3);
      var s1 = rotr(w[j - 2], 17) ^ rotr(w[j - 2], 19) ^ (w[j - 2] >>> 10);
      w[j] = (w[j - 16] + s0 + w[j - 7] + s1) | 0;
    }

    var a = h0;
    var b = h1;
    var c = h2;
    var d = h3;
    var e = h4;
    var f = h5;
    var g = h6;
    var h = h7;

    for (var k = 0; k < 64; k++) {
      var S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      var ch = (e & f) ^ (~e & g);
      var temp1 = (h + S1 + ch + SHA256_K[k] + w[k]) | 0;
      var S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      var maj = (a & b) ^ (a & c) ^ (b & c);
      var temp2 = (S0 + maj) | 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) | 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) | 0;
    }

    h0 = (h0 + a) | 0;
    h1 = (h1 + b) | 0;
    h2 = (h2 + c) | 0;
    h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0;
    h5 = (h5 + f) | 0;
    h6 = (h6 + g) | 0;
    h7 = (h7 + h) | 0;
  }

  return (
    toHex32(h0) +
    toHex32(h1) +
    toHex32(h2) +
    toHex32(h3) +
    toHex32(h4) +
    toHex32(h5) +
    toHex32(h6) +
    toHex32(h7)
  );
}

// ===========================================================
// 1. Cache de lista de arquivos abertos (sem conteúdo)
// ===========================================================

export function loadOpenTabsCache(
  workspaceId: string,
  serviceId: string,
  storageOverride?: StorageLike
): CachedOpenTabsState {
  var storage = getStorage(storageOverride);
  var empty: CachedOpenTabsState = { files: [], activePath: null, updatedAt: 0 };
  if (!storage || !workspaceId || !serviceId) return empty;

  try {
    var raw = storage.getItem(buildScopeKey(OPEN_TABS_KEY_PREFIX, workspaceId, serviceId));
    if (!raw) return empty;
    var parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.files)) return empty;

    var seen: Record<string, boolean> = {};
    var cleanFiles: CachedOpenFileRef[] = [];
    for (var i = 0; i < parsed.files.length; i++) {
      var item = parsed.files[i];
      if (!item || typeof item.relativePath !== "string" || !item.relativePath.trim()) {
        continue;
      }
      var rel = item.relativePath.trim();
      if (seen[rel]) continue;
      seen[rel] = true;
      var kind: CachedFileKind =
        item.kind === "image" || item.kind === "video" || item.kind === "binary"
          ? item.kind
          : "text";
      var name =
        typeof item.name === "string" && item.name.trim()
          ? item.name.trim()
          : rel.split("/").pop() || rel;
      cleanFiles.push({ relativePath: rel, name: name, kind: kind });
      if (cleanFiles.length >= MAX_CACHED_OPEN_TABS) break;
    }

    var activePath =
      typeof parsed.activePath === "string" && seen[parsed.activePath]
        ? parsed.activePath
        : cleanFiles.length > 0
          ? cleanFiles[0].relativePath
          : null;

    return {
      files: cleanFiles,
      activePath: activePath,
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
    };
  } catch (_e) {
    return empty;
  }
}

export function saveOpenTabsCache(
  workspaceId: string,
  serviceId: string,
  files: CachedOpenFileRef[],
  activePath: string | null,
  storageOverride?: StorageLike
): void {
  var storage = getStorage(storageOverride);
  if (!storage || !workspaceId || !serviceId) return;

  var key = buildScopeKey(OPEN_TABS_KEY_PREFIX, workspaceId, serviceId);
  var seen: Record<string, boolean> = {};
  var normalized: CachedOpenFileRef[] = [];
  for (var i = 0; i < files.length; i++) {
    var f = files[i];
    if (!f || !f.relativePath || seen[f.relativePath]) continue;
    seen[f.relativePath] = true;
    normalized.push({
      relativePath: f.relativePath,
      name: f.name,
      kind: f.kind,
    });
    if (normalized.length >= MAX_CACHED_OPEN_TABS) break;
  }

  try {
    if (normalized.length === 0) {
      storage.removeItem(key);
      return;
    }
    var payload: CachedOpenTabsState = {
      files: normalized,
      activePath: activePath && seen[activePath] ? activePath : normalized[0].relativePath,
      updatedAt: Date.now(),
    };
    storage.setItem(key, JSON.stringify(payload));
  } catch (_e) {
    // ignora quota excedida / modo privado
  }
}

// ===========================================================
// 2. Cache de recuperação (hash do original + edições locais)
// ===========================================================

export function loadRecoveryMap(
  workspaceId: string,
  serviceId: string,
  storageOverride?: StorageLike
): Record<string, CachedRecoveryEntry> {
  var storage = getStorage(storageOverride);
  if (!storage || !workspaceId || !serviceId) return {};

  try {
    var raw = storage.getItem(buildScopeKey(RECOVERY_KEY_PREFIX, workspaceId, serviceId));
    if (!raw) return {};
    var parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};

    var out: Record<string, CachedRecoveryEntry> = {};
    var ks = Object.keys(parsed);
    for (var i = 0; i < ks.length; i++) {
      var k = ks[i];
      var entry = parsed[k];
      if (
        entry &&
        typeof entry.relativePath === "string" &&
        typeof entry.originalHash === "string" &&
        typeof entry.draftContent === "string"
      ) {
        out[k] = {
          relativePath: entry.relativePath,
          originalHash: entry.originalHash,
          draftContent: entry.draftContent,
          updatedAt: typeof entry.updatedAt === "number" ? entry.updatedAt : Date.now(),
        };
      }
    }
    return out;
  } catch (_e) {
    return {};
  }
}

function writeRecoveryMap(
  workspaceId: string,
  serviceId: string,
  map: Record<string, CachedRecoveryEntry>,
  storageOverride?: StorageLike
): boolean {
  var storage = getStorage(storageOverride);
  if (!storage || !workspaceId || !serviceId) return false;

  var key = buildScopeKey(RECOVERY_KEY_PREFIX, workspaceId, serviceId);
  var keys = Object.keys(map);
  if (keys.length === 0) {
    try {
      storage.removeItem(key);
    } catch (_e) {
      // ignora
    }
    return true;
  }

  try {
    storage.setItem(key, JSON.stringify(map));
    return true;
  } catch (_e) {
    // Tenta liberar espaço removendo rascunhos mais antigos
    var entries = keys
      .map(function (k) {
        return map[k];
      })
      .sort(function (a, b) {
        return b.updatedAt - a.updatedAt;
      });

    while (entries.length > 1) {
      entries.pop();
      var reduced: Record<string, CachedRecoveryEntry> = {};
      for (var i = 0; i < entries.length; i++) {
        reduced[entries[i].relativePath] = entries[i];
      }
      try {
        storage.setItem(key, JSON.stringify(reduced));
        return true;
      } catch (_err2) {
        // continua removendo
      }
    }
    return false;
  }
}

export function saveRecoveryDraft(
  workspaceId: string,
  serviceId: string,
  relativePath: string,
  originalContent: string,
  draftContent: string,
  storageOverride?: StorageLike
): boolean {
  if (!workspaceId || !serviceId || !relativePath) return false;

  // Se voltou a ficar igual ao original, remove do cache de recuperação
  if (draftContent === originalContent) {
    removeRecoveryEntry(workspaceId, serviceId, relativePath, storageOverride);
    return true;
  }

  if (draftContent.length > MAX_DRAFT_CHARS) {
    return false;
  }

  var map = loadRecoveryMap(workspaceId, serviceId, storageOverride);
  map[relativePath] = {
    relativePath: relativePath,
    originalHash: computeContentHash(originalContent),
    draftContent: draftContent,
    updatedAt: Date.now(),
  };
  return writeRecoveryMap(workspaceId, serviceId, map, storageOverride);
}

export function removeRecoveryEntry(
  workspaceId: string,
  serviceId: string,
  relativePath: string,
  storageOverride?: StorageLike
): void {
  if (!workspaceId || !serviceId || !relativePath) return;
  var map = loadRecoveryMap(workspaceId, serviceId, storageOverride);
  if (!map[relativePath]) return;
  delete map[relativePath];
  writeRecoveryMap(workspaceId, serviceId, map, storageOverride);
}

export function removeRecoveryPrefix(
  workspaceId: string,
  serviceId: string,
  targetPath: string,
  storageOverride?: StorageLike
): void {
  if (!workspaceId || !serviceId || !targetPath) return;
  var map = loadRecoveryMap(workspaceId, serviceId, storageOverride);
  var keys = Object.keys(map);
  var changed = false;
  for (var i = 0; i < keys.length; i++) {
    var k = keys[i];
    if (k === targetPath || k.indexOf(targetPath + "/") === 0) {
      delete map[k];
      changed = true;
    }
  }
  if (changed) {
    writeRecoveryMap(workspaceId, serviceId, map, storageOverride);
  }
}

export function renameRecoveryPrefix(
  workspaceId: string,
  serviceId: string,
  oldPath: string,
  newPath: string,
  storageOverride?: StorageLike
): void {
  if (!workspaceId || !serviceId || !oldPath || !newPath || oldPath === newPath) return;
  var map = loadRecoveryMap(workspaceId, serviceId, storageOverride);
  var keys = Object.keys(map);
  var changed = false;
  for (var i = 0; i < keys.length; i++) {
    var k = keys[i];
    if (k === oldPath) {
      var entry = map[k];
      delete map[k];
      map[newPath] = { ...entry, relativePath: newPath };
      changed = true;
    } else if (k.indexOf(oldPath + "/") === 0) {
      var entryChild = map[k];
      var renamedChild = newPath + k.slice(oldPath.length);
      delete map[k];
      map[renamedChild] = { ...entryChild, relativePath: renamedChild };
      changed = true;
    }
  }
  if (changed) {
    writeRecoveryMap(workspaceId, serviceId, map, storageOverride);
  }
}

export function evaluateFileRecovery(
  workspaceId: string,
  serviceId: string,
  relativePath: string,
  serverContent: string,
  storageOverride?: StorageLike
): RecoveryEvaluation {
  var serverHash = computeContentHash(serverContent);
  if (!workspaceId || !serviceId || !relativePath) {
    return { status: "none", serverHash: serverHash };
  }

  var map = loadRecoveryMap(workspaceId, serviceId, storageOverride);
  var entry = map[relativePath];
  if (!entry) {
    return { status: "none", serverHash: serverHash };
  }

  // Se o conteúdo do rascunho já coincide exatamente com o arquivo no disco, limpa cache obsoleto
  if (entry.draftContent === serverContent) {
    removeRecoveryEntry(workspaceId, serviceId, relativePath, storageOverride);
    return { status: "none", serverHash: serverHash };
  }

  if (entry.originalHash === serverHash) {
    return {
      status: "recovered",
      serverHash: serverHash,
      draftContent: entry.draftContent,
      updatedAt: entry.updatedAt,
    };
  }

  return {
    status: "conflict",
    serverHash: serverHash,
    originalHash: entry.originalHash,
    draftContent: entry.draftContent,
    updatedAt: entry.updatedAt,
  };
}
