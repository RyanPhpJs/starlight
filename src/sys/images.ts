import { RouteError } from "@app/router";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { open, type RootDatabase } from "lmdb";
import { ROOT_DIR } from "./config";
import { docker, generateUuidV7Compact } from "./workspaces";

export const IMAGES_DB_PATH = path.join(ROOT_DIR, "db", "images.lmdb");

export type ImageSource = "dockerfile" | "pull" | "imported";
export type ImageBuildStatus = "never" | "building" | "success" | "error";

export interface ImageRecord {
  id: string;
  name: string;
  tag: string;
  imageRef: string;
  source: ImageSource;
  description: string;
  dockerfile: string | null;
  lastBuildAt: number | null;
  lastBuildStatus: ImageBuildStatus;
  lastBuildImageId: string | null;
  lastBuildLog: string;
  createdAt: number;
  updatedAt: number;
}

export interface ImageListItem extends ImageRecord {
  existsInDocker: boolean;
  sizeBytes: number | null;
  dockerImageId: string | null;
  protected: boolean;
  protectedReason: string | null;
}

export interface DockerImageLiveInfo {
  id: string;
  sizeBytes: number;
  os: string;
  architecture: string;
  created: string;
  exposedPorts: string[];
  cmd: string[];
  entrypoint: string[];
}

export interface ImageDetails extends ImageListItem {
  dockerInfo: DockerImageLiveInfo | null;
}

export interface ImportableDockerImage {
  imageRef: string;
  name: string;
  tag: string;
  dockerImageId: string;
  sizeBytes: number;
  createdAt: number;
}

export interface DockerHubReadmeInfo {
  image: string;
  repository: string;
  namespace: string;
  name: string;
  suggestedTag: string;
  description: string;
  readme: string;
  starCount: number;
  pullCount: number;
  lastUpdated: string | null;
  tags: string[];
}

export interface CreateCustomImageInput {
  name: string;
  tag?: string;
  description?: string;
  dockerfile: string;
  buildNow?: boolean;
}

export interface UpdateImageInput {
  name?: string;
  tag?: string;
  description?: string;
  dockerfile?: string;
}

const IMAGE_ID_REGEX = /^[0-9a-f]{32}$/i;
const IMAGE_NAME_REGEX = /^[a-z0-9]+(?:[._\/-][a-z0-9]+)*$/;
const IMAGE_TAG_REGEX = /^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,127}$/;

const PROTECTED_CORE_IMAGES = new Set(["traefik", "starlight", "starlight-ide", "starlight-theia"]);
const PROTECTED_DB_IMAGES = new Set([
  "postgres",
  "postgresql",
  "mysql",
  "mariadb",
  "mongo",
  "mongodb",
  "redis",
]);

export function getImageProtectionReason(rawNameOrRef: string): string | null {
  const cleaned = (rawNameOrRef || "").trim().toLowerCase();
  if (!cleaned) return null;

  let repoPart = cleaned;
  const lastColon = cleaned.lastIndexOf(":");
  const lastSlash = cleaned.lastIndexOf("/");
  if (lastColon > lastSlash) {
    repoPart = cleaned.slice(0, lastColon);
  }

  const segments = repoPart.split("/").filter(Boolean);
  if (segments.length === 0) return null;

  const baseName = segments[segments.length - 1];
  const namespace = segments[0];

  if (namespace === "starlight" || baseName === "starlight") {
    return "Imagem protegida: não é permitido remover imagens do starlight.";
  }

  if (PROTECTED_CORE_IMAGES.has(baseName)) {
    return `Imagem protegida: não é permitido remover imagens do ${baseName}.`;
  }

  if (PROTECTED_DB_IMAGES.has(baseName)) {
    return `Imagem protegida (banco de dados): não é permitido remover imagens de ${baseName}.`;
  }

  return null;
}

let dbInstance: RootDatabase<ImageRecord, string> | null = null;

function getDb(): RootDatabase<ImageRecord, string> {
  if (dbInstance) return dbInstance;

  fs.mkdirSync(path.dirname(IMAGES_DB_PATH), { recursive: true });
  dbInstance = open<ImageRecord, string>({
    path: IMAGES_DB_PATH,
    compression: true,
  });
  return dbInstance;
}

export function assertValidImageId(rawId: string): string {
  const normalized = (rawId || "").trim().toLowerCase();
  if (!IMAGE_ID_REGEX.test(normalized)) {
    throw new RouteError(400, "ID de imagem inválido.");
  }
  return normalized;
}

export function parseAndValidateImageNameTag(
  rawName: string,
  rawTag?: string
): { name: string; tag: string; imageRef: string } {
  let name = (rawName || "").trim().toLowerCase();
  let tag = (rawTag || "").trim();

  if (!tag && name.includes(":")) {
    const lastColon = name.lastIndexOf(":");
    const lastSlash = name.lastIndexOf("/");
    if (lastColon > lastSlash) {
      tag = name.slice(lastColon + 1).trim();
      name = name.slice(0, lastColon).trim();
    }
  }

  if (!tag) tag = "latest";

  if (!IMAGE_NAME_REGEX.test(name) || name.length > 128) {
    throw new RouteError(
      400,
      "Nome de imagem inválido. Use apenas letras minúsculas, números, '.', '_', '-' ou '/' (ex.: minha-app ou org/app)."
    );
  }

  if (!IMAGE_TAG_REGEX.test(tag)) {
    throw new RouteError(400, "Tag de imagem inválida (ex.: latest, 1.0, alpine).");
  }

  return { name, tag, imageRef: `${name}:${tag}` };
}

function getAllRecords(): ImageRecord[] {
  const db = getDb();
  const items: ImageRecord[] = [];
  for (const { value } of db.getRange()) {
    if (value && typeof value.id === "string") {
      items.push(value);
    }
  }
  items.sort((a, b) => b.createdAt - a.createdAt);
  return items;
}

function findRecordByRef(imageRef: string, excludeId?: string): ImageRecord | undefined {
  const target = imageRef.toLowerCase();
  for (const record of getAllRecords()) {
    if (record.id !== excludeId && record.imageRef.toLowerCase() === target) {
      return record;
    }
  }
  return undefined;
}

/**
 * Gera um arquivo tar POSIX USTAR em memória contendo apenas um arquivo (ex.: Dockerfile),
 * permitindo enviar o contexto diretamente para docker.buildImage() via dockerode sem deps externas.
 */
function createSingleFileTarBuffer(filename: string, content: string): Buffer {
  const fileBuf = Buffer.from(content, "utf8");
  const header = Buffer.alloc(512, 0);

  header.write(filename, 0, Math.min(filename.length, 100), "utf8");
  header.write("0000644\0", 100, 8, "ascii");
  header.write("0000000\0", 108, 8, "ascii");
  header.write("0000000\0", 116, 8, "ascii");
  header.write(fileBuf.length.toString(8).padStart(11, "0") + "\0", 124, 12, "ascii");
  header.write(
    Math.floor(Date.now() / 1000)
      .toString(8)
      .padStart(11, "0") + "\0",
    136,
    12,
    "ascii"
  );
  // Checksum placeholder (8 espaços)
  header.write("        ", 148, 8, "ascii");
  // Typeflag '0' = arquivo regular
  header.write("0", 156, 1, "ascii");
  // USTAR magic + version
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");

  let checksum = 0;
  for (let i = 0; i < 512; i++) {
    checksum += header[i];
  }
  header.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");

  const remainder = fileBuf.length % 512;
  const padSize = remainder === 0 ? 0 : 512 - remainder;
  const padding = Buffer.alloc(padSize, 0);
  const eofTrailer = Buffer.alloc(1024, 0);

  return Buffer.concat([header, fileBuf, padding, eofTrailer]);
}

function formatDockerProgressEvent(ev: any): string | null {
  if (!ev || typeof ev !== "object") return null;
  if (typeof ev.stream === "string") {
    return ev.stream;
  }
  if (typeof ev.error === "string") {
    return `ERROR: ${ev.error}\n`;
  }
  if (typeof ev.status === "string") {
    const idPrefix = ev.id ? `[${ev.id}] ` : "";
    const progress = ev.progress ? ` ${ev.progress}` : "";
    return `${idPrefix}${ev.status}${progress}\n`;
  }
  return null;
}

async function inspectDockerImageOptional(
  refOrId: string
): Promise<DockerImageLiveInfo | null> {
  try {
    const info = await docker.getImage(refOrId).inspect();
    const exposedObj = info?.Config?.ExposedPorts || {};
    return {
      id: typeof info.Id === "string" ? info.Id : "",
      sizeBytes: typeof info.Size === "number" ? info.Size : 0,
      os: typeof info.Os === "string" ? info.Os : "",
      architecture: typeof info.Architecture === "string" ? info.Architecture : "",
      created: typeof info.Created === "string" ? info.Created : "",
      exposedPorts: Object.keys(exposedObj),
      cmd: Array.isArray(info?.Config?.Cmd) ? info.Config.Cmd : [],
      entrypoint: Array.isArray(info?.Config?.Entrypoint) ? info.Config.Entrypoint : [],
    };
  } catch {
    return null;
  }
}

export async function listManagedImages(): Promise<ImageListItem[]> {
  const records = getAllRecords();

  const localByTag = new Map<string, { id: string; size: number }>();
  const localById = new Map<string, { id: string; size: number }>();

  try {
    const localImages = await docker.listImages();
    for (const img of localImages) {
      const entry = { id: img.Id, size: img.Size || 0 };
      localById.set(img.Id, entry);
      if (Array.isArray(img.RepoTags)) {
        for (const tag of img.RepoTags) {
          if (tag && tag !== "<none>:<none>") {
            localByTag.set(tag.toLowerCase(), entry);
          }
        }
      }
    }
  } catch {
    // Caso Docker esteja momentaneamente indisponível, retorna registros do LMDB
  }

  return records.map((rec) => {
    const match =
      localByTag.get(rec.imageRef.toLowerCase()) ||
      (rec.lastBuildImageId ? localById.get(rec.lastBuildImageId) : undefined);
    const protectedReason = getImageProtectionReason(rec.imageRef);

    return {
      ...rec,
      existsInDocker: Boolean(match),
      sizeBytes: match ? match.size : null,
      dockerImageId: match ? match.id : rec.lastBuildImageId,
      protected: Boolean(protectedReason),
      protectedReason,
    };
  });
}

export async function listImportableDockerImages(): Promise<ImportableDockerImage[]> {
  const managedRecords = getAllRecords();
  const managedRefs = new Set(managedRecords.map((r) => r.imageRef.toLowerCase()));

  let localImages: any[];
  try {
    localImages = await docker.listImages();
  } catch (err: any) {
    throw new RouteError(
      500,
      `Falha ao listar imagens Docker locais: ${err?.message || "erro desconhecido"}`
    );
  }

  const importable: ImportableDockerImage[] = [];
  const seenRefs = new Set<string>();

  for (const img of localImages) {
    // Imagens criadas pelo próprio painel já têm label starlight.managed=true
    if (img?.Labels && img.Labels["starlight.managed"] === "true") {
      continue;
    }

    const repoTags = Array.isArray(img.RepoTags) ? img.RepoTags : [];
    for (const repoTag of repoTags) {
      if (!repoTag || repoTag === "<none>:<none>") continue;
      const lower = repoTag.toLowerCase();
      if (managedRefs.has(lower) || seenRefs.has(lower)) continue;
      seenRefs.add(lower);

      const lastColon = repoTag.lastIndexOf(":");
      const name = lastColon > -1 ? repoTag.slice(0, lastColon) : repoTag;
      const tag = lastColon > -1 ? repoTag.slice(lastColon + 1) : "latest";

      importable.push({
        imageRef: repoTag,
        name,
        tag,
        dockerImageId: img.Id || "",
        sizeBytes: typeof img.Size === "number" ? img.Size : 0,
        createdAt: typeof img.Created === "number" ? img.Created * 1000 : Date.now(),
      });
    }
  }

  importable.sort((a, b) => a.imageRef.localeCompare(b.imageRef));
  return importable;
}

export async function importDockerImage(
  rawImageRef: string,
  description?: string
): Promise<ImageRecord> {
  const trimmedRef = (rawImageRef || "").trim();
  if (!trimmedRef || trimmedRef === "<none>:<none>") {
    throw new RouteError(400, "Selecione uma imagem válida para importar.");
  }

  const { name, tag, imageRef } = parseAndValidateImageNameTag(trimmedRef);

  if (findRecordByRef(imageRef)) {
    throw new RouteError(409, `A imagem ${imageRef} já está cadastrada no painel.`);
  }

  const dockerInfo = await inspectDockerImageOptional(trimmedRef);
  if (!dockerInfo) {
    throw new RouteError(
      404,
      `Imagem ${trimmedRef} não encontrada localmente no Docker.`
    );
  }

  const now = Date.now();
  const id = generateUuidV7Compact();
  const record: ImageRecord = {
    id,
    name,
    tag,
    imageRef,
    source: "imported",
    description: (description || "").trim(),
    dockerfile: null,
    lastBuildAt: now,
    lastBuildStatus: "success",
    lastBuildImageId: dockerInfo.id,
    lastBuildLog: `Imagem importada do host Docker (${dockerInfo.id.slice(0, 19)}).`,
    createdAt: now,
    updatedAt: now,
  };

  await getDb().put(id, record);
  return record;
}

export async function fetchDockerHubReadme(rawImage: string): Promise<DockerHubReadmeInfo> {
  const trimmed = (rawImage || "").trim();
  if (!trimmed) {
    throw new RouteError(400, "Informe o nome da imagem do Docker Hub (ex.: nginx ou node:20-alpine).");
  }

  let repoPart = trimmed;
  let suggestedTag = "latest";
  const lastColon = trimmed.lastIndexOf(":");
  const lastSlash = trimmed.lastIndexOf("/");
  if (lastColon > lastSlash) {
    suggestedTag = trimmed.slice(lastColon + 1).trim() || "latest";
    repoPart = trimmed.slice(0, lastColon).trim();
  }

  const segments = repoPart.split("/").filter(Boolean);
  if (segments.length === 0 || segments.length > 2) {
    throw new RouteError(
      400,
      "Formato inválido para consulta no Docker Hub. Use 'nginx' ou 'usuario/repositorio'."
    );
  }

  const namespace = segments.length === 1 ? "library" : segments[0].toLowerCase();
  const name = (segments.length === 1 ? segments[0] : segments[1]).toLowerCase();

  if (!/^[a-z0-9._-]+$/.test(namespace) || !/^[a-z0-9._-]+$/.test(name)) {
    throw new RouteError(400, "Nome de repositório inválido.");
  }

  const repoUrl = `https://hub.docker.com/v2/repositories/${encodeURIComponent(namespace)}/${encodeURIComponent(name)}/`;
  const tagsUrl = `${repoUrl}tags?page_size=15`;

  let repoRes: Response;
  try {
    repoRes = await fetch(repoUrl, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(10000),
    });
  } catch (err: any) {
    throw new RouteError(
      502,
      `Não foi possível consultar o Docker Hub: ${err?.message || "erro de rede"}`
    );
  }

  if (repoRes.status === 404) {
    throw new RouteError(
      404,
      `Repositório "${namespace === "library" ? name : `${namespace}/${name}`}" não encontrado no Docker Hub.`
    );
  }

  if (!repoRes.ok) {
    throw new RouteError(
      502,
      `Docker Hub retornou status ${repoRes.status} ao consultar ${namespace}/${name}.`
    );
  }

  const repoData = (await repoRes.json()) as Record<string, any>;

  let tags: string[] = [];
  try {
    const tagsRes = await fetch(tagsUrl, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
    if (tagsRes.ok) {
      const tagsData = (await tagsRes.json()) as { results?: { name?: string }[] };
      if (Array.isArray(tagsData.results)) {
        tags = tagsData.results
          .map((t) => (typeof t.name === "string" ? t.name : ""))
          .filter(Boolean);
      }
    }
  } catch {
    // Tags são opcionais; README principal já foi obtido
  }

  const displayImage = namespace === "library" ? name : `${namespace}/${name}`;

  return {
    image: `${displayImage}:${suggestedTag}`,
    repository: `${namespace}/${name}`,
    namespace,
    name,
    suggestedTag,
    description: typeof repoData.description === "string" ? repoData.description : "",
    readme:
      typeof repoData.full_description === "string"
        ? repoData.full_description
        : typeof repoData.description === "string"
          ? repoData.description
          : "",
    starCount: typeof repoData.star_count === "number" ? repoData.star_count : 0,
    pullCount: typeof repoData.pull_count === "number" ? repoData.pull_count : 0,
    lastUpdated: typeof repoData.last_updated === "string" ? repoData.last_updated : null,
    tags,
  };
}

export async function pullDockerImage(
  rawImage: string,
  description?: string
): Promise<ImageRecord> {
  const { name, tag, imageRef } = parseAndValidateImageNameTag(rawImage);

  const logs: string[] = [];
  try {
    const stream = await docker.pull(imageRef);
    await new Promise<void>((resolve, reject) => {
      docker.modem.followProgress(
        stream,
        (err: Error | null) => {
          if (err) reject(err);
          else resolve();
        },
        (event: any) => {
          const line = formatDockerProgressEvent(event);
          if (line) logs.push(line);
        }
      );
    });
  } catch (err: any) {
    const reason = err?.json?.message || err?.reason || err?.message || "erro desconhecido";
    throw new RouteError(500, `Falha ao baixar imagem ${imageRef}: ${reason}`);
  }

  const dockerInfo = await inspectDockerImageOptional(imageRef);
  const now = Date.now();
  const db = getDb();

  const existing = findRecordByRef(imageRef);
  if (existing) {
    const updated: ImageRecord = {
      ...existing,
      description: description !== undefined ? description.trim() : existing.description,
      lastBuildAt: now,
      lastBuildStatus: "success",
      lastBuildImageId: dockerInfo ? dockerInfo.id : existing.lastBuildImageId,
      lastBuildLog: logs.join("").slice(-20000),
      updatedAt: now,
    };
    await db.put(existing.id, updated);
    return updated;
  }

  const id = generateUuidV7Compact();
  const record: ImageRecord = {
    id,
    name,
    tag,
    imageRef,
    source: "pull",
    description: (description || "").trim(),
    dockerfile: null,
    lastBuildAt: now,
    lastBuildStatus: "success",
    lastBuildImageId: dockerInfo ? dockerInfo.id : null,
    lastBuildLog: logs.join("").slice(-20000),
    createdAt: now,
    updatedAt: now,
  };

  await db.put(id, record);
  return record;
}

export async function createCustomImage(input: CreateCustomImageInput): Promise<ImageRecord> {
  const { name, tag, imageRef } = parseAndValidateImageNameTag(input.name, input.tag);
  const dockerfile = (input.dockerfile || "").trim();

  if (!dockerfile) {
    throw new RouteError(400, "O conteúdo do Dockerfile não pode estar vazio.");
  }

  if (findRecordByRef(imageRef)) {
    throw new RouteError(409, `Já existe uma imagem cadastrada com o nome ${imageRef}.`);
  }

  const now = Date.now();
  const id = generateUuidV7Compact();
  const record: ImageRecord = {
    id,
    name,
    tag,
    imageRef,
    source: "dockerfile",
    description: (input.description || "").trim(),
    dockerfile,
    lastBuildAt: null,
    lastBuildStatus: "never",
    lastBuildImageId: null,
    lastBuildLog: "",
    createdAt: now,
    updatedAt: now,
  };

  await getDb().put(id, record);

  if (input.buildNow) {
    return await buildCustomImage(id);
  }

  return record;
}

export async function buildCustomImage(rawId: string): Promise<ImageRecord> {
  const id = assertValidImageId(rawId);
  const db = getDb();
  const record = db.get(id);

  if (!record) {
    throw new RouteError(404, "Imagem não encontrada no banco de dados.");
  }

  if (record.source !== "dockerfile" || !record.dockerfile) {
    throw new RouteError(
      400,
      "Apenas imagens do tipo Dockerfile salvas no painel podem ser buildadas."
    );
  }

  await db.put(id, {
    ...record,
    lastBuildStatus: "building",
    updatedAt: Date.now(),
  });

  const tarBuffer = createSingleFileTarBuffer("Dockerfile", record.dockerfile);
  const tarStream = Readable.from([tarBuffer]);
  const logs: string[] = [];
  let buildErrorMsg: string | null = null;

  try {
    const stream = await docker.buildImage(tarStream, {
      t: record.imageRef,
      labels: {
        "starlight.managed": "true",
        "starlight.image": record.id,
      },
    });

    await new Promise<void>((resolve, reject) => {
      docker.modem.followProgress(
        stream,
        (err: Error | null) => {
          if (err) reject(err);
          else resolve();
        },
        (event: any) => {
          const line = formatDockerProgressEvent(event);
          if (line) logs.push(line);
          if (event && typeof event.error === "string") {
            buildErrorMsg = event.error;
          } else if (event?.errorDetail?.message) {
            buildErrorMsg = String(event.errorDetail.message);
          }
        }
      );
    });
  } catch (err: any) {
    buildErrorMsg =
      buildErrorMsg || err?.json?.message || err?.reason || err?.message || "Erro desconhecido no build.";
  }

  const now = Date.now();
  const fullLog = logs.join("").slice(-30000);

  if (buildErrorMsg) {
    const failedRecord: ImageRecord = {
      ...record,
      lastBuildAt: now,
      lastBuildStatus: "error",
      lastBuildLog: fullLog || buildErrorMsg,
      updatedAt: now,
    };
    await db.put(id, failedRecord);
    throw new RouteError(422, `Falha no build de ${record.imageRef}: ${buildErrorMsg}`);
  }

  const dockerInfo = await inspectDockerImageOptional(record.imageRef);
  const builtRecord: ImageRecord = {
    ...record,
    lastBuildAt: now,
    lastBuildStatus: "success",
    lastBuildImageId: dockerInfo ? dockerInfo.id : record.lastBuildImageId,
    lastBuildLog: fullLog,
    updatedAt: now,
  };

  await db.put(id, builtRecord);
  return builtRecord;
}

export async function getImageById(rawId: string): Promise<ImageDetails> {
  const id = assertValidImageId(rawId);
  const record = getDb().get(id);

  if (!record) {
    throw new RouteError(404, "Imagem não encontrada.");
  }

  const dockerInfo = await inspectDockerImageOptional(record.imageRef);
  const protectedReason = getImageProtectionReason(record.imageRef);

  return {
    ...record,
    existsInDocker: Boolean(dockerInfo),
    sizeBytes: dockerInfo ? dockerInfo.sizeBytes : null,
    dockerImageId: dockerInfo ? dockerInfo.id : record.lastBuildImageId,
    protected: Boolean(protectedReason),
    protectedReason,
    dockerInfo,
  };
}

export async function updateManagedImage(
  rawId: string,
  input: UpdateImageInput
): Promise<ImageRecord> {
  const id = assertValidImageId(rawId);
  const db = getDb();
  const existing = db.get(id);

  if (!existing) {
    throw new RouteError(404, "Imagem não encontrada.");
  }

  let nextName = existing.name;
  let nextTag = existing.tag;
  let nextImageRef = existing.imageRef;

  if (existing.source === "dockerfile" && (input.name !== undefined || input.tag !== undefined)) {
    const parsed = parseAndValidateImageNameTag(
      input.name !== undefined ? input.name : existing.name,
      input.tag !== undefined ? input.tag : existing.tag
    );
    if (findRecordByRef(parsed.imageRef, id)) {
      throw new RouteError(409, `Já existe outra imagem cadastrada como ${parsed.imageRef}.`);
    }
    nextName = parsed.name;
    nextTag = parsed.tag;
    nextImageRef = parsed.imageRef;
  }

  let nextDockerfile = existing.dockerfile;
  if (existing.source === "dockerfile" && input.dockerfile !== undefined) {
    const trimmedDf = input.dockerfile.trim();
    if (!trimmedDf) {
      throw new RouteError(400, "O conteúdo do Dockerfile não pode estar vazio.");
    }
    nextDockerfile = trimmedDf;
  }

  const nextDescription =
    input.description !== undefined ? input.description.trim() : existing.description;

  const updated: ImageRecord = {
    ...existing,
    name: nextName,
    tag: nextTag,
    imageRef: nextImageRef,
    description: nextDescription,
    dockerfile: nextDockerfile,
    updatedAt: Date.now(),
  };

  await db.put(id, updated);
  return updated;
}

export async function deleteManagedImage(
  rawId: string
): Promise<{ id: string; deleted: true; removedFromDocker: boolean }> {
  const id = assertValidImageId(rawId);
  const db = getDb();
  const existing = db.get(id);

  if (!existing) {
    throw new RouteError(404, "Imagem não encontrada no painel.");
  }

  const protectedReason = getImageProtectionReason(existing.imageRef);
  if (protectedReason) {
    throw new RouteError(403, protectedReason);
  }

  let removedFromDocker = false;

  // Só remove a imagem do Docker se ela tiver sido criada/baixada pelo próprio painel
  if (existing.source === "dockerfile" || existing.source === "pull") {
    try {
      await docker.getImage(existing.imageRef).remove();
      removedFromDocker = true;
    } catch (err: any) {
      const statusCode = err?.statusCode;
      const message = String(err?.json?.message || err?.message || "");
      if (statusCode === 404 || /no such image|not found/i.test(message)) {
        removedFromDocker = false;
      } else if (statusCode === 409 || /image is being used|conflict/i.test(message)) {
        throw new RouteError(
          409,
          `Não é possível remover ${existing.imageRef}: a imagem está em uso por algum container.`
        );
      } else {
        throw new RouteError(
          500,
          `Falha ao remover imagem Docker (${existing.imageRef}): ${message || "erro desconhecido"}`
        );
      }
    }
  }

  await db.remove(id);
  return { id, deleted: true, removedFromDocker };
}
