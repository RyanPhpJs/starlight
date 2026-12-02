export type WorkspaceServiceCategory = "database" | "app";
export type WorkspaceDatabaseEngine =
  | "postgres"
  | "mysql"
  | "mariadb"
  | "mongodb"
  | "redis";

export interface WorkspaceServiceItem {
  id: string;
  containerId: string;
  name: string;
  image: string;
  state: string;
  status: string;
  ipv4: string;
  ports: string[];
  category: WorkspaceServiceCategory;
  databaseEngine: WorkspaceDatabaseEngine | null;
}

export interface WorkspaceNetworkGroup {
  name: string;
  id: string;
  driver: string;
}

export interface WorkspaceRecord {
  id: string;
  name: string;
  description: string;
  path: string;
  networkGroup: WorkspaceNetworkGroup;
  createdAt: number;
  updatedAt: number;
}

export interface WorkspaceDetails extends WorkspaceRecord {
  directoryExists: boolean;
  networkActive: boolean;
  connectedContainers: { id: string; name: string; ipv4: string }[];
  services: WorkspaceServiceItem[];
}

export interface ApiEnvelope<T> {
  ok?: boolean;
  data?: T;
  error?: string;
}

export function formatDateTime(timestamp: number): string {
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
