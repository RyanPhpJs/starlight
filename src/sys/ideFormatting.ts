import { RouteError } from "@app/router";
import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { PassThrough, type Duplex } from "node:stream";
import { findAppServiceFastMetaByServiceId } from "./appServices";
import { resolveSafeServicePath } from "./fileManager";
import { ensureIdeShellContainer, touchIdeSessionActivity } from "./ideTerminal";
import { docker, getWorkspaceLspDir } from "./workspaces";

export type EslintRuleLevel = "off" | "warn" | "error";

export interface IdePrettierConfig {
  enabled: boolean;
  formatOnSave: boolean;
  useProjectConfig: boolean;
  semi: boolean;
  singleQuote: boolean;
  tabWidth: number;
  useTabs: boolean;
  printWidth: number;
  trailingComma: "all" | "es5" | "none";
  bracketSpacing: boolean;
  arrowParens: "always" | "avoid";
  endOfLine: "lf" | "crlf" | "auto";
}

export interface IdeEslintRulesConfig {
  noUnusedVars: EslintRuleLevel;
  noConsole: EslintRuleLevel;
  eqeqeq: EslintRuleLevel;
  preferConst: EslintRuleLevel;
  semi: "off" | "always" | "never";
  quotes: "off" | "single" | "double";
}

export interface IdeEslintConfig {
  enabled: boolean;
  lintOnChange: boolean;
  fixOnSave: boolean;
  useProjectConfig: boolean;
  rules: IdeEslintRulesConfig;
}

export interface IdeFormattingConfig {
  prettier: IdePrettierConfig;
  eslint: IdeEslintConfig;
}

export interface EslintDiagnostic {
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  severity: 1 | 2;
  message: string;
  ruleId: string | null;
}

export interface PrettierFormatResult {
  ok: true;
  formatted: string;
  changed: boolean;
  parser: string | null;
  usedProjectConfig: boolean;
  unsupported?: boolean;
  ignored?: boolean;
  source?: string;
}

export interface EslintRunResult {
  ok: true;
  diagnostics: EslintDiagnostic[];
  fixedContent: string;
  changed: boolean;
  usedProjectConfig: boolean;
  unsupported?: boolean;
  warning?: string | null;
  source?: string;
}

export const DEFAULT_IDE_FORMATTING_CONFIG: IdeFormattingConfig = {
  prettier: {
    enabled: true,
    formatOnSave: false,
    useProjectConfig: true,
    semi: true,
    singleQuote: false,
    tabWidth: 2,
    useTabs: false,
    printWidth: 80,
    trailingComma: "es5",
    bracketSpacing: true,
    arrowParens: "always",
    endOfLine: "lf",
  },
  eslint: {
    enabled: true,
    lintOnChange: true,
    fixOnSave: false,
    useProjectConfig: true,
    rules: {
      noUnusedVars: "warn",
      noConsole: "off",
      eqeqeq: "warn",
      preferConst: "warn",
      semi: "off",
      quotes: "off",
    },
  },
};

function sanitizeRuleLevel(val: unknown, fallback: EslintRuleLevel): EslintRuleLevel {
  if (val === "off" || val === "warn" || val === "error") return val;
  return fallback;
}

export function sanitizeFormattingConfig(raw: unknown): IdeFormattingConfig {
  const input = (raw && typeof raw === "object" ? raw : {}) as Record<string, any>;
  const p = (input.prettier && typeof input.prettier === "object" ? input.prettier : {}) as Record<
    string,
    any
  >;
  const e = (input.eslint && typeof input.eslint === "object" ? input.eslint : {}) as Record<
    string,
    any
  >;
  const r = (e.rules && typeof e.rules === "object" ? e.rules : {}) as Record<string, any>;

  const defP = DEFAULT_IDE_FORMATTING_CONFIG.prettier;
  const defE = DEFAULT_IDE_FORMATTING_CONFIG.eslint;
  const defR = defE.rules;

  const rawTabWidth = Number(p.tabWidth);
  const tabWidth =
    Number.isFinite(rawTabWidth) && rawTabWidth >= 1 && rawTabWidth <= 8
      ? Math.round(rawTabWidth)
      : defP.tabWidth;

  const rawPrintWidth = Number(p.printWidth);
  const printWidth =
    Number.isFinite(rawPrintWidth) && rawPrintWidth >= 40 && rawPrintWidth <= 240
      ? Math.round(rawPrintWidth)
      : defP.printWidth;

  const trailingComma: "all" | "es5" | "none" =
    p.trailingComma === "all" || p.trailingComma === "es5" || p.trailingComma === "none"
      ? p.trailingComma
      : defP.trailingComma;

  const arrowParens: "always" | "avoid" =
    p.arrowParens === "always" || p.arrowParens === "avoid" ? p.arrowParens : defP.arrowParens;

  const endOfLine: "lf" | "crlf" | "auto" =
    p.endOfLine === "lf" || p.endOfLine === "crlf" || p.endOfLine === "auto"
      ? p.endOfLine
      : defP.endOfLine;

  const semiRule: "off" | "always" | "never" =
    r.semi === "off" || r.semi === "always" || r.semi === "never" ? r.semi : defR.semi;

  const quotesRule: "off" | "single" | "double" =
    r.quotes === "off" || r.quotes === "single" || r.quotes === "double"
      ? r.quotes
      : defR.quotes;

  return {
    prettier: {
      enabled: typeof p.enabled === "boolean" ? p.enabled : defP.enabled,
      formatOnSave: typeof p.formatOnSave === "boolean" ? p.formatOnSave : defP.formatOnSave,
      useProjectConfig:
        typeof p.useProjectConfig === "boolean" ? p.useProjectConfig : defP.useProjectConfig,
      semi: typeof p.semi === "boolean" ? p.semi : defP.semi,
      singleQuote: typeof p.singleQuote === "boolean" ? p.singleQuote : defP.singleQuote,
      tabWidth,
      useTabs: typeof p.useTabs === "boolean" ? p.useTabs : defP.useTabs,
      printWidth,
      trailingComma,
      bracketSpacing:
        typeof p.bracketSpacing === "boolean" ? p.bracketSpacing : defP.bracketSpacing,
      arrowParens,
      endOfLine,
    },
    eslint: {
      enabled: typeof e.enabled === "boolean" ? e.enabled : defE.enabled,
      lintOnChange: typeof e.lintOnChange === "boolean" ? e.lintOnChange : defE.lintOnChange,
      fixOnSave: typeof e.fixOnSave === "boolean" ? e.fixOnSave : defE.fixOnSave,
      useProjectConfig:
        typeof e.useProjectConfig === "boolean" ? e.useProjectConfig : defE.useProjectConfig,
      rules: {
        noUnusedVars: sanitizeRuleLevel(r.noUnusedVars, defR.noUnusedVars),
        noConsole: sanitizeRuleLevel(r.noConsole, defR.noConsole),
        eqeqeq: sanitizeRuleLevel(r.eqeqeq, defR.eqeqeq),
        preferConst: sanitizeRuleLevel(r.preferConst, defR.preferConst),
        semi: semiRule,
        quotes: quotesRule,
      },
    },
  };
}

function formattingConfigPath(workspaceId: string): string {
  return path.join(getWorkspaceLspDir(workspaceId), "formatting.json");
}

export function getWorkspaceFormattingConfig(workspaceId: string): IdeFormattingConfig {
  try {
    const filePath = formattingConfigPath(workspaceId);
    if (!fs.existsSync(filePath)) {
      return sanitizeFormattingConfig({});
    }
    const raw = fs.readFileSync(filePath, "utf8");
    return sanitizeFormattingConfig(JSON.parse(raw));
  } catch {
    return sanitizeFormattingConfig({});
  }
}

export async function saveWorkspaceFormattingConfig(
  workspaceId: string,
  rawConfig: unknown
): Promise<IdeFormattingConfig> {
  const sanitized = sanitizeFormattingConfig(rawConfig);
  const dir = getWorkspaceLspDir(workspaceId);
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(
    formattingConfigPath(workspaceId),
    JSON.stringify(sanitized, null, 2) + "\n",
    "utf8"
  );
  return sanitized;
}

const TOOL_TIMEOUT_MS = 20000;

export async function runIdeFormattingTool(
  serviceId: string,
  action: "format" | "lint" | "fix",
  relativePath: string,
  content: string,
  configOverride?: unknown
): Promise<PrettierFormatResult | EslintRunResult> {
  const meta = findAppServiceFastMetaByServiceId(serviceId);
  const safePath = resolveSafeServicePath(meta, relativePath);
  if (!safePath.relativePath) {
    throw new RouteError(400, "Informe o caminho de um arquivo válido.");
  }

  touchIdeSessionActivity(serviceId);
  const inIdeContainer = process.env.IDE_RUNNING_IN_CONTAINER === "1";
  const containerInfo = inIdeContainer
    ? {
        containerName: "",
        containerId: "",
        image: "",
        containerWorkDir: meta.containerWorkDir,
        running: true,
      }
    : await ensureIdeShellContainer(serviceId);
  const config =
    configOverride !== undefined
      ? sanitizeFormattingConfig(configOverride)
      : getWorkspaceFormattingConfig(meta.workspaceId);

  const payload = JSON.stringify({
    action,
    filePath: safePath.displayPath,
    cwd: containerInfo.containerWorkDir,
    content,
    config,
  });

  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];

  let rawOut: string;
  if (process.env.IDE_RUNNING_IN_CONTAINER === "1") {
    const runnerPath = path.join(
      process.env.IDE_DEFAULT_LSP_DIR?.trim() || "/opt/starlight-lsp/default",
      "tools",
      "code-tools-runner.mjs"
    );
    rawOut = await new Promise<string>((resolve, reject) => {
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };
      const child = spawn(process.execPath, [runnerPath], {
        cwd: fs.existsSync(containerInfo.containerWorkDir)
          ? containerInfo.containerWorkDir
          : meta.workDir,
        env: { ...process.env, NO_COLOR: "1" },
        stdio: ["pipe", "pipe", "pipe"],
      });
      const timer = setTimeout(() => {
        finish(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          reject(new RouteError(504, "Tempo esgotado ao executar Prettier/ESLint no container."));
        });
      }, TOOL_TIMEOUT_MS);

      child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
      child.on("close", () => {
        finish(() => resolve(Buffer.concat(stdoutChunks).toString("utf8")));
      });
      child.on("error", (err) => {
        finish(() => reject(new RouteError(500, `Erro ao executar Prettier/ESLint: ${err.message}`)));
      });
      child.stdin.write(payload, "utf8");
      child.stdin.end();
    });
  } else {
    const container = docker.getContainer(containerInfo.containerName);
    const exec = await container.exec({
      Cmd: [
        "/bin/sh",
        "-c",
        'NODE_BIN=$(command -v node 2>/dev/null || echo /opt/starlight-lsp/bin/node); exec "$NODE_BIN" /opt/starlight-lsp/default/tools/code-tools-runner.mjs',
      ],
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      Tty: false,
      WorkingDir: containerInfo.containerWorkDir,
      Env: ["NO_COLOR=1"],
    });

    const stream: Duplex = await exec.start({
      hijack: true,
      stdin: true,
      Tty: false,
    });

    const stdoutPass = new PassThrough();
    const stderrPass = new PassThrough();
    docker.modem.demuxStream(stream, stdoutPass, stderrPass);

    stdoutPass.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    stderrPass.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    rawOut = await new Promise<string>((resolve, reject) => {
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };

      const timer = setTimeout(() => {
        finish(() => {
          try {
            stream.destroy();
          } catch {
            // ignora
          }
          reject(new RouteError(504, "Tempo esgotado ao executar Prettier/ESLint no container."));
        });
      }, TOOL_TIMEOUT_MS);

      stream.on("end", () => {
        finish(() => resolve(Buffer.concat(stdoutChunks).toString("utf8")));
      });
      stream.on("error", (err) => {
        finish(() => reject(new RouteError(500, `Erro no container da IDE: ${err.message}`)));
      });

      try {
        stream.write(payload, "utf8");
        stream.end();
      } catch (err: any) {
        finish(() =>
          reject(new RouteError(500, `Falha ao enviar código ao container: ${err?.message || err}`))
        );
      }
    });
  }

  const trimmed = rawOut.trim();
  if (!trimmed) {
    const errText = Buffer.concat(stderrChunks).toString("utf8").trim().slice(0, 300);
    throw new RouteError(
      500,
      errText || "Nenhuma resposta recebida do runner de formatação no container."
    );
  }

  let parsed: any;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new RouteError(
      500,
      `Resposta inválida do runner Prettier/ESLint: ${trimmed.slice(0, 200)}`
    );
  }

  if (!parsed || parsed.ok !== true) {
    throw new RouteError(
      400,
      parsed && typeof parsed.error === "string"
        ? parsed.error
        : "Falha ao processar arquivo com Prettier/ESLint."
    );
  }

  return parsed as PrettierFormatResult | EslintRunResult;
}
