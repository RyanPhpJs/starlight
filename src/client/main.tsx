import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import type { PanelInitialState } from "./types";

var defaultState: PanelInitialState = {
  page: window.location.pathname === "/login" ? "login" : "dashboard",
  authenticated: false,
  user: null,
  error: null,
};

var initialState: PanelInitialState = window.__PANEL_STATE__ || defaultState;
var container = document.getElementById("root");

if (container) {
  var root = createRoot(container);
  root.render(<App initialState={initialState} />);
}
