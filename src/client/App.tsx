import React from "react";
import { DashboardPage } from "./components/DashboardPage";
import { LoginPage } from "./components/LoginPage";
import { SetupPage } from "./components/SetupPage";
import type { PanelInitialState } from "./types";

interface AppProps {
  initialState: PanelInitialState;
}

export function App({ initialState }: AppProps) {
  if (initialState.page === "setup") {
    return <SetupPage initialError={initialState.error} />;
  }

  if (!initialState.authenticated || initialState.page === "login") {
    return <LoginPage initialError={initialState.error} />;
  }

  return <DashboardPage user={initialState.user || "admin"} />;
}
