import React, { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";

interface AnsiLogViewerProps {
  logs: string;
  running: boolean;
  replicas?: number;
  runningReplicas?: number;
  sendingStdin: boolean;
  onSendStdin: (line: string) => void;
  onClearLogs: () => void;
  onRefreshLogs: () => void;
}

var APP_CONSOLE_XTERM_THEME = {
  background: "#0b1120",
  foreground: "#e2e8f0",
  selectionBackground: "rgba(56, 189, 248, 0.28)",
  black: "#1e293b",
  red: "#f87171",
  green: "#4ade80",
  yellow: "#facc15",
  blue: "#60a5fa",
  magenta: "#e879f9",
  cyan: "#22d3ee",
  white: "#e2e8f0",
  brightBlack: "#64748b",
  brightRed: "#fca5a5",
  brightGreen: "#86efac",
  brightYellow: "#fde047",
  brightBlue: "#93c5fd",
  brightMagenta: "#f0abfc",
  brightCyan: "#67e8f9",
  brightWhite: "#ffffff",
  cursor: 'transparent',
  cursorAccent: 'transparent',
};

export function AnsiLogViewer(props: AnsiLogViewerProps) {
  const [stdinLine, setStdinLine] = useState("");
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const lastWrittenRef = useRef<string>("");
  const showingPlaceholderRef = useRef<boolean>(false);

  // Inicializa instância xterm.js preservando as cores do console do painel
  useEffect(function () {
    var host = containerRef.current;
    if (!host) return;

    var term = new Terminal({
      cursorBlink: false,
      cursorStyle: "bar",
      disableStdin: true,
      convertEol: true,
      scrollback: 5000,
      fontFamily: 'Consolas, Monaco, "Courier New", monospace',
      fontSize: 12.5,
      lineHeight: 1.45,
      theme: APP_CONSOLE_XTERM_THEME,
    });

    var fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(host);

    termRef.current = term;
    fitRef.current = fitAddon;
    lastWrittenRef.current = "";
    showingPlaceholderRef.current = false;

    var doFit = function () {
      try {
        fitAddon.fit();
      } catch {
        // ignore
      }
    };

    var fitTimer = window.setTimeout(doFit, 30);
    window.addEventListener("resize", doFit);

    var ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(function () {
        doFit();
      });
      ro.observe(host);
    }

    return function () {
      window.clearTimeout(fitTimer);
      window.removeEventListener("resize", doFit);
      if (ro) ro.disconnect();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      lastWrittenRef.current = "";
      showingPlaceholderRef.current = false;
    };
  }, []);

  // Escreve logs de forma incremental no xterm (sem flickering quando chegam novos chunks via SSE)
  useEffect(
    function () {
      var term = termRef.current;
      if (!term) return;

      var nextLogs = props.logs || "";

      if (!nextLogs) {
        var placeholderMsg = props.running
          ? "\x1b[90mAguardando saída de logs do container...\x1b[0m\r\n"
          : "\x1b[90mServiço desligado. Ligue o switch acima para iniciar e acompanhar os logs em tempo real.\x1b[0m\r\n";

        if (!showingPlaceholderRef.current || lastWrittenRef.current !== placeholderMsg) {
          term.reset();
          term.write(placeholderMsg);
          lastWrittenRef.current = placeholderMsg;
          showingPlaceholderRef.current = true;
        }
        return;
      }

      if (showingPlaceholderRef.current) {
        term.reset();
        term.write("\x1b[?25l");
        term.write(nextLogs);
        lastWrittenRef.current = nextLogs;
        showingPlaceholderRef.current = false;
        return;
      }

      var prev = lastWrittenRef.current;
      if (prev && nextLogs.startsWith(prev)) {
        var delta = nextLogs.slice(prev.length);
        if (delta.length > 0) {
          term.write(delta);
        }
        lastWrittenRef.current = nextLogs;
        return;
      }

      if (nextLogs !== prev) {
        term.reset();
        term.write("\x1b[?25l");
        term.write(nextLogs);
        lastWrittenRef.current = nextLogs;
      }
    },
    [props.logs, props.running]
  );

  function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!props.running || props.sendingStdin) return;
    var toSend = stdinLine;
    setStdinLine("");
    props.onSendStdin(toSend);
  }

  function handleClearClick() {
    var term = termRef.current;
    if (term) {
      term.reset();
      term.write("\x1b[?25l");
      lastWrittenRef.current = "";
      showingPlaceholderRef.current = false;
    }
    props.onClearLogs();
  }

  var totalReplicas =
    typeof props.replicas === "number" && props.replicas > 1 ? props.replicas : 1;

  return (
    <div className="term-shell">
      <div className="term-header clearfix">
        <div className="term-header-left">
          <span
            className={
              "term-dot " + (props.running ? "term-dot-on" : "term-dot-off")
            }
          />
          <span className="term-title">
            Console &amp; Logs do Serviço
            {totalReplicas > 1
              ? " (" +
                (props.runningReplicas || 0) +
                "/" +
                totalReplicas +
                " réplicas)"
              : ""}
          </span>
        </div>
        <div className="term-header-right">
          <button
            type="button"
            className="btn btn-outline-light btn-sm"
            onClick={props.onRefreshLogs}
          >
            Atualizar
          </button>
          <button
            type="button"
            className="btn btn-outline-light btn-sm"
            onClick={handleClearClick}
          >
            Limpar
          </button>
        </div>
      </div>

      <div className="term-body term-body-xterm">
        <div className="term-xterm-host" ref={containerRef} />
      </div>

      <form className="term-stdin-form" onSubmit={handleSubmit}>
        <div className="term-stdin-table">
          <div className="term-stdin-prompt-cell">
            <span className="term-stdin-prompt">&gt;</span>
          </div>
          <div className="term-stdin-input-cell">
            <input
              type="text"
              className="term-stdin-input"
              placeholder={
                props.running
                  ? "Enviar comando para stdin e pressionar Enter..."
                  : "Ligue o serviço para enviar comandos via stdin..."
              }
              value={stdinLine}
              onChange={function (e) {
                setStdinLine(e.target.value);
              }}
              disabled={!props.running || props.sendingStdin}
            />
          </div>
          <div className="term-stdin-btn-cell">
            <button
              type="submit"
              className="term-stdin-send-btn"
              title="Enviar linha para stdin"
              aria-label="Enviar para stdin"
              disabled={!props.running || props.sendingStdin}
            >
              <svg
                xmlns="http://www.w3.org/2000/svg"
                viewBox="0 0 24 24"
                width="18"
                height="18"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                className="term-paper-plane"
              >
                <line x1="22" y1="2" x2="11" y2="13" />
                <polygon points="22 2 15 22 11 13 2 9 22 2" />
              </svg>
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
