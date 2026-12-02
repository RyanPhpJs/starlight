import React from "react";
import { DashboardPage } from "./components/DashboardPage";
import { LoginPage } from "./components/LoginPage";
import { SetupPage } from "./components/SetupPage";
import { IdePage } from "./pages/IdePage";
import type { PanelInitialState } from "./types";

interface AppProps {
  initialState: PanelInitialState;
}

function resolveIdeServiceId(initialState: PanelInitialState): string | null {
  if (initialState.page === "ide" && initialState.serviceId) {
    return initialState.serviceId;
  }
  if (typeof window !== "undefined") {
    var pathname = window.location.pathname || "";
    if (pathname.indexOf("/ide/") === 0) {
      var rest = pathname.slice(5);
      var slash = rest.indexOf("/");
      var rawId = slash === -1 ? rest : rest.slice(0, slash);
      if (rawId) {
        try {
          return decodeURIComponent(rawId);
        } catch (_e) {
          return rawId;
        }
      }
    }
  }
  return null;
}

export function App({ initialState }: AppProps) {
  if (initialState.page === "setup") {
    return <SetupPage initialError={initialState.error} />;
  }

  if (!initialState.authenticated || initialState.page === "login") {
    return <LoginPage initialError={initialState.error} />;
  }

  var ideServiceId = resolveIdeServiceId(initialState);
  if (ideServiceId) {
    return <IdePage serviceId={ideServiceId} user={initialState.user || "admin"} />;
  }

  return <DashboardPage user={initialState.user || "admin"} />;
}
