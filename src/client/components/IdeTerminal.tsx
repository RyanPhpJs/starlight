import React, { useEffect, useRef } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import type { IdeUiPalette } from "./MonacoEditor";

export type IdeTerminalStatus = "connecting" | "ready" | "exited" | "error";

interface IdeTerminalProps {
  serviceId: string;
  baseRelativePath: string;
  visible: boolean;
  height: number;
  palette: IdeUiPalette;
  isLightTheme: boolean;
  reconnectNonce: number;
  onStatusChange?: (status: IdeTerminalStatus) => void;
}

function buildXtermTheme(palette: IdeUiPalette, isLight: boolean) {
  return {
    background: palette.bg || (isLight ? "#ffffff" : "#1e1e1e"),
    foreground: palette.fg || (isLight ? "#111827" : "#d4d4d4"),
    cursor: palette.fg || (isLight ? "#000000" : "#ffffff"),
    cursorAccent: palette.bg || (isLight ? "#ffffff" : "#1e1e1e"),
    selectionBackground: palette.selectionBg || "#094771",
    black: isLight ? "#000000" : "#1e1e1e",
    red: isLight ? "#cd3131" : "#f44747",
    green: isLight ? "#00bc00" : "#6a9955",
    yellow: isLight ? "#949800" : "#d7ba7d",
    blue: isLight ? "#0451a5" : "#569cd6",
    magenta: isLight ? "#bc05bc" : "#c586c0",
    cyan: isLight ? "#0598bc" : "#4ec9b0",
    white: isLight ? "#555555" : "#d4d4d4",
    brightBlack: "#666666",
    brightRed: "#f14c4c",
    brightGreen: "#23d18b",
    brightYellow: "#f5f543",
    brightBlue: "#3b8eea",
    brightMagenta: "#d670d6",
    brightCyan: "#29b8db",
    brightWhite: isLight ? "#111111" : "#ffffff",
  };
}

export function IdeTerminal(props: IdeTerminalProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const onStatusRef = useRef(props.onStatusChange);
  onStatusRef.current = props.onStatusChange;

  // Inicializa instância xterm.js e conecta ao WebSocket do container shell
  useEffect(
    function () {
      if (!hostRef.current) return;

      var disposed = false;
      var term = new Terminal({
        cursorBlink: true,
        fontSize: 13,
        lineHeight: 1.25,
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
        scrollback: 3000,
        convertEol: false,
        theme: buildXtermTheme(props.palette, props.isLightTheme),
      });
      var fitAddon = new FitAddon();
      term.loadAddon(fitAddon);
      term.open(hostRef.current);

      termRef.current = term;
      fitRef.current = fitAddon;

      try {
        fitAddon.fit();
      } catch (_e) {
        // ignora se oculto
      }

      var cols = term.cols || 100;
      var rows = term.rows || 24;

      var proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      var wsUrl =
        proto +
        "//" +
        window.location.host +
        "/ws/ide/" +
        encodeURIComponent(props.serviceId) +
        "/terminal?cols=" +
        encodeURIComponent(String(cols)) +
        "&rows=" +
        encodeURIComponent(String(rows)) +
        (props.baseRelativePath
          ? "&path=" + encodeURIComponent(props.baseRelativePath)
          : "");

      if (onStatusRef.current) onStatusRef.current("connecting");
      term.writeln("\x1b[90m[Starlight IDE] Conectando ao container shell...\x1b[0m");

      var ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      function sendJson(obj: Record<string, unknown>) {
        if (ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(JSON.stringify(obj));
          } catch (_e) {
            // ignora
          }
        }
      }

      var dataDisp = term.onData(function (data) {
        sendJson({ type: "input", data: data });
      });

      var resizeDisp = term.onResize(function (size) {
        sendJson({ type: "resize", cols: size.cols, rows: size.rows });
      });

      ws.onopen = function () {
        if (disposed) {
          ws.close();
          return;
        }
        try {
          fitAddon.fit();
        } catch (_e) {
          // ignora
        }
        sendJson({ type: "resize", cols: term.cols || 100, rows: term.rows || 24 });
      };

      ws.onmessage = function (ev) {
        if (disposed || typeof ev.data !== "string") return;
        try {
          var msg = JSON.parse(ev.data);
          if (msg.type === "output" && typeof msg.data === "string") {
            term.write(msg.data);
          } else if (msg.type === "status") {
            if (msg.status === "ready") {
              if (onStatusRef.current) onStatusRef.current("ready");
              try {
                fitAddon.fit();
              } catch (_e) {
                // ignora
              }
              sendJson({ type: "resize", cols: term.cols || 100, rows: term.rows || 24 });
              term.focus();
            } else if (msg.status === "exited") {
              if (onStatusRef.current) onStatusRef.current("exited");
              term.writeln("\r\n\x1b[33m[Starlight IDE] Sessão encerrada.\x1b[0m");
            }
          } else if (msg.type === "error") {
            if (onStatusRef.current) onStatusRef.current("error");
            term.writeln(
              "\r\n\x1b[31m[Erro] " + String(msg.message || "Falha no terminal.") + "\x1b[0m"
            );
          }
        } catch (_e) {
          term.write(ev.data);
        }
      };

      ws.onerror = function () {
        if (!disposed && onStatusRef.current) {
          onStatusRef.current("error");
        }
      };

      ws.onclose = function () {
        if (!disposed && onStatusRef.current) {
          onStatusRef.current("exited");
        }
      };

      function handleWindowResize() {
        if (disposed || !fitRef.current || !termRef.current) return;
        try {
          fitRef.current.fit();
        } catch (_e) {
          // ignora
        }
      }
      window.addEventListener("resize", handleWindowResize);

      return function () {
        disposed = true;
        window.removeEventListener("resize", handleWindowResize);
        try {
          dataDisp.dispose();
        } catch (_e) {
          // ignora
        }
        try {
          resizeDisp.dispose();
        } catch (_e) {
          // ignora
        }
        if (wsRef.current) {
          try {
            wsRef.current.close();
          } catch (_e) {
            // ignora
          }
          wsRef.current = null;
        }
        try {
          term.dispose();
        } catch (_e) {
          // ignora
        }
        termRef.current = null;
        fitRef.current = null;
      };
    },
    [props.serviceId, props.baseRelativePath, props.reconnectNonce]
  );

  // Atualiza tema do xterm ao trocar tema da IDE (incluindo Alto Contraste)
  useEffect(
    function () {
      if (!termRef.current) return;
      termRef.current.options.theme = buildXtermTheme(
        props.palette,
        props.isLightTheme
      );
    },
    [props.palette, props.isLightTheme]
  );

  // Recalcula colunas/linhas suavemente ao abrir ou redimensionar painel
  useEffect(
    function () {
      if (!props.visible || !fitRef.current || !termRef.current) return;
      var rafId = window.requestAnimationFrame(function () {
        if (!fitRef.current || !termRef.current) return;
        try {
          fitRef.current.fit();
          var ws = wsRef.current;
          if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(
              JSON.stringify({
                type: "resize",
                cols: termRef.current.cols || 100,
                rows: termRef.current.rows || 24,
              })
            );
          }
        } catch (_e) {
          // ignora
        }
      });
      return function () {
        window.cancelAnimationFrame(rafId);
      };
    },
    [props.visible, props.height]
  );

  useEffect(
    function () {
      if (props.visible && termRef.current) {
        termRef.current.focus();
      }
    },
    [props.visible]
  );

  return (
    <div
      className="ide-terminal-mount"
      style={props.visible ? undefined : { display: "none" }}
      ref={hostRef}
      onClick={function () {
        if (termRef.current) termRef.current.focus();
      }}
    />
  );
}
