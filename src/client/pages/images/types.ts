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

export interface ApiEnvelope<T> {
  ok?: boolean;
  data?: T;
  error?: string;
}

export function formatBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes) || bytes <= 0) return "-";
  var units = ["B", "KB", "MB", "GB", "TB"];
  var idx = 0;
  var val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val = val / 1024;
    idx++;
  }
  return val.toFixed(idx === 0 ? 0 : 1) + " " + units[idx];
}

export function formatDateTime(timestamp: number | null): string {
  if (!timestamp) return "-";
  var d = new Date(timestamp);
  function pad(n: number): string {
    return n < 10 ? "0" + n : String(n);
  }
  return (
    pad(d.getDate()) +
    "/" +
    pad(d.getMonth() + 1) +
    "/" +
    d.getFullYear() +
    " " +
    pad(d.getHours()) +
    ":" +
    pad(d.getMinutes())
  );
}

export function sourceLabel(source: ImageSource): string {
  if (source === "dockerfile") return "Dockerfile";
  if (source === "pull") return "Docker Hub";
  return "Importada";
}

export function buildStatusLabel(status: ImageBuildStatus): string {
  if (status === "success") return "Pronta";
  if (status === "building") return "Buildando...";
  if (status === "error") return "Erro no Build";
  return "Não buildada";
}
