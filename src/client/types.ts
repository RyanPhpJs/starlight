export interface PanelInitialState {
  page: "setup" | "login" | "dashboard" | "ide";
  authenticated: boolean;
  user: string | null;
  serviceId?: string | null;
  error?: string | null;
}

export interface PanelModuleInfo {
  id: string;
  name: string;
  description: string;
  status: string;
}

export interface PanelStatusResponse {
  ok: boolean;
  user: string | null;
  server: {
    hostname: string;
    platform: string;
    uptimeSeconds: number;
    nodeVersion: string;
  };
  modules: PanelModuleInfo[];
}

declare global {
  interface Window {
    __PANEL_STATE__?: PanelInitialState;
  }
}
