import React from "react";
import { createRoot } from "react-dom/client";
import { IdePage } from "./pages/IdePage";
// @ts-ignore
import "./styles/style.scss";
import type { PanelInitialState } from "./types";

const initialState: PanelInitialState = window.__PANEL_STATE__ || {
  page: "ide",
  authenticated: true,
  user: "admin",
  serviceId: null,
  error: null,
};

function resolveServiceId(): string {
  if (initialState.serviceId) return initialState.serviceId;
  const pathname = window.location.pathname || "";
  if (pathname.indexOf("/ide/") === 0) {
    const rest = pathname.slice(5);
    const slash = rest.indexOf("/");
    const raw = slash === -1 ? rest : rest.slice(0, slash);
    if (raw) {
      try {
        return decodeURIComponent(raw);
      } catch {
        return raw;
      }
    }
  }
  return "";
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <IdePage serviceId={resolveServiceId()} user={initialState.user || "admin"} />
  );
}
