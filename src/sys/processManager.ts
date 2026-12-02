import type { ChildProcess } from "node:child_process";

interface TrackedChild {
  child: ChildProcess;
  pid: number;
  processGroup: boolean;
  label: string;
}

const trackedChildren = new Map<number, TrackedChild>();
const shutdownHooks = new Set<() => void | Promise<void>>();
const shutdownAbortController = new AbortController();

let exitFallbackInstalled = false;
let signalHandlersInstalled = false;
let shutdownInProgress = false;

export function getShutdownAbortSignal(): AbortSignal {
  return shutdownAbortController.signal;
}

export function isShuttingDown(): boolean {
  return shutdownInProgress;
}

function ensureExitFallback(): void {
  if (exitFallbackInstalled) return;
  exitFallbackInstalled = true;
  // Garantia final síncrona: ao encerrar o processo Node por qualquer motivo, mata todos os grupos filhos restantes
  process.on("exit", () => {
    killAllSubprocessesSync("SIGKILL");
  });
}

export function registerChildProcess(
  child: ChildProcess,
  opts?: { processGroup?: boolean; label?: string }
): void {
  ensureExitFallback();
  const pid = child.pid;
  if (!pid) return;

  const entry: TrackedChild = {
    child,
    pid,
    processGroup: Boolean(opts?.processGroup && process.platform !== "win32"),
    label: opts?.label || "subprocess",
  };
  trackedChildren.set(pid, entry);

  const untrack = () => {
    trackedChildren.delete(pid);
  };
  child.once("exit", untrack);
  child.once("close", untrack);
  child.once("error", untrack);

  // Se o shutdown já começou durante o spawn, encerra imediatamente
  if (shutdownInProgress) {
    killChildProcessTree(child, entry.processGroup, "SIGKILL");
    trackedChildren.delete(pid);
  }
}

export function killChildProcessTree(
  child: ChildProcess,
  processGroup: boolean = false,
  signal: NodeJS.Signals = "SIGTERM"
): void {
  try {
    if (child.stdin && !child.stdin.destroyed) {
      child.stdin.end();
    }
  } catch {
    // ignora
  }

  const pid = child.pid;
  if (pid && processGroup && process.platform !== "win32") {
    try {
      // PID negativo envia o sinal para todo o process group (filho + netos)
      process.kill(-pid, signal);
    } catch {
      // ignora se o grupo já encerrou (ESRCH)
    }
  }

  if (pid) {
    try {
      process.kill(pid, signal);
    } catch {
      // ignora se já encerrou
    }
  } else {
    try {
      child.kill(signal);
    } catch {
      // ignora
    }
  }
}

export function killAllSubprocessesSync(signal: NodeJS.Signals = "SIGKILL"): void {
  if (!shutdownAbortController.signal.aborted) {
    try {
      shutdownAbortController.abort();
    } catch {
      // ignora
    }
  }

  for (const entry of Array.from(trackedChildren.values())) {
    killChildProcessTree(entry.child, entry.processGroup, signal);
  }
  if (signal === "SIGKILL") {
    trackedChildren.clear();
  }
}

export function registerShutdownHook(hook: () => void | Promise<void>): () => void {
  ensureExitFallback();
  shutdownHooks.add(hook);
  return () => {
    shutdownHooks.delete(hook);
  };
}

export async function shutdownAllSubprocesses(graceMs = 500): Promise<void> {
  if (!shutdownAbortController.signal.aborted) {
    try {
      shutdownAbortController.abort();
    } catch {
      // ignora
    }
  }

  // Executa hooks de limpeza registrados (WebSockets, cron, coletores, etc.)
  const hookPromises: Promise<void>[] = [];
  for (const hook of Array.from(shutdownHooks)) {
    try {
      const res = hook();
      if (res && typeof (res as Promise<void>).then === "function") {
        hookPromises.push((res as Promise<void>).catch(() => {}));
      }
    } catch {
      // ignora erro em hook individual
    }
  }
  if (hookPromises.length > 0) {
    await Promise.race([
      Promise.all(hookPromises),
      new Promise<void>((r) => setTimeout(r, 300).unref()),
    ]);
  }

  if (trackedChildren.size === 0) return;

  // 1ª etapa: SIGTERM para todos os processos filhos e seus process groups
  for (const entry of Array.from(trackedChildren.values())) {
    killChildProcessTree(entry.child, entry.processGroup, "SIGTERM");
  }

  // Aguarda encerramento gracioso até graceMs
  const deadline = Date.now() + graceMs;
  while (trackedChildren.size > 0 && Date.now() < deadline) {
    await new Promise<void>((r) => setTimeout(r, 40));
  }

  // 2ª etapa: SIGKILL forçado em qualquer subprocesso que ainda não encerrou
  if (trackedChildren.size > 0) {
    killAllSubprocessesSync("SIGKILL");
  }
}

export function getTrackedSubprocessPids(): number[] {
  return Array.from(trackedChildren.keys());
}

const SIGNAL_EXIT_CODES: Record<string, number> = {
  SIGHUP: 129,
  SIGINT: 130,
  SIGQUIT: 131,
  SIGTERM: 143,
};

export function installProcessSignalHandlers(
  onGracefulExit?: (signal: NodeJS.Signals) => Promise<void> | void
): void {
  ensureExitFallback();
  if (signalHandlersInstalled) return;
  signalHandlersInstalled = true;

  const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"];

  for (const sig of signals) {
    process.on(sig, () => {
      const exitCode = SIGNAL_EXIT_CODES[sig] ?? 1;

      // Segundo Ctrl+C / sinal força encerramento imediato com SIGKILL nos filhos
      if (shutdownInProgress) {
        killAllSubprocessesSync("SIGKILL");
        process.exit(exitCode);
        return;
      }

      shutdownInProgress = true;
      console.log(
        `[panel] Sinal ${sig} recebido. Finalizando servidor e ${trackedChildren.size} subprocesso(s)...`
      );

      // Timeout máximo de segurança para nunca travar no encerramento
      const forceTimer = setTimeout(() => {
        killAllSubprocessesSync("SIGKILL");
        process.exit(exitCode);
      }, 1500);
      forceTimer.unref();

      Promise.resolve()
        .then(async () => {
          if (onGracefulExit) {
            await onGracefulExit(sig);
          }
          await shutdownAllSubprocesses(500);
        })
        .catch(() => {})
        .finally(() => {
          clearTimeout(forceTimer);
          killAllSubprocessesSync("SIGKILL");
          process.exit(exitCode);
        });
    });
  }
}
