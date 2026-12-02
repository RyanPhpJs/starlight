import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");
const srcNodeModules = path.join(rootDir, "node_modules");

// Pasta padrão para os LSPs e ferramentas pré-instaladas da IDE: data/lsp
const dataLspDir = path.join(rootDir, "data", "lsp");
const bundlesOutDir = path.join(dataLspDir, "bundles");
const bundlesNodeModules = path.join(bundlesOutDir, "node_modules");
const tsOutDir = path.join(dataLspDir, "ts");
const toolsOutDir = path.join(dataLspDir, "tools");

// Remove pasta legada runtime/lsp-bundles caso exista
const legacyRuntimeBundles = path.join(rootDir, "runtime", "lsp-bundles");
if (fs.existsSync(legacyRuntimeBundles)) {
  fs.rmSync(legacyRuntimeBundles, { recursive: true, force: true });
}

// Coleta recursivamente apenas as dependências de runtime de vscode-langservers-extracted
function collectDeps(rootPkgName) {
  const visited = new Set();
  const queue = [rootPkgName];

  while (queue.length > 0) {
    const pkgName = queue.shift();
    if (!pkgName || visited.has(pkgName)) continue;

    const pkgDir = path.join(srcNodeModules, pkgName);
    const pkgJsonPath = path.join(pkgDir, "package.json");
    if (!fs.existsSync(pkgJsonPath)) continue;

    visited.add(pkgName);
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
      const deps = pkg.dependencies || {};
      for (const depName of Object.keys(deps)) {
        if (!visited.has(depName)) {
          queue.push(depName);
        }
      }
    } catch {
      // ignora package.json inválido
    }
  }

  return Array.from(visited);
}

// Preserva microsoft-lsp-catalog.json e tools/node_modules já instalados
fs.mkdirSync(dataLspDir, { recursive: true });
fs.rmSync(bundlesOutDir, { recursive: true, force: true });
fs.rmSync(tsOutDir, { recursive: true, force: true });
fs.mkdirSync(bundlesNodeModules, { recursive: true });

// 1. Copia binário estático Go do TypeScript 7 Native LSP + libs .d.ts para data/lsp/ts
const tsLibCandidates = [
  path.join(srcNodeModules, "@typescript", `typescript-${process.platform}-${process.arch}`, "lib"),
  path.join(srcNodeModules, "@typescript", `native-preview-${process.platform}-${process.arch}`, "lib"),
];
let copiedTs = false;
for (const candidate of tsLibCandidates) {
  if (fs.existsSync(candidate)) {
    fs.cpSync(candidate, tsOutDir, { recursive: true, dereference: true });
    copiedTs = true;
    break;
  }
}

// 2. Copia runtime isolado de vscode-langservers-extracted para data/lsp/bundles
const deps = collectDeps("vscode-langservers-extracted");
for (const pkgName of deps) {
  const srcDir = path.join(srcNodeModules, pkgName);
  const dstDir = path.join(bundlesNodeModules, pkgName);
  fs.mkdirSync(path.dirname(dstDir), { recursive: true });
  fs.cpSync(srcDir, dstDir, { recursive: true, dereference: true });
}

const launchers = [
  {
    name: "html-lsp.cjs",
    target: "./node_modules/vscode-langservers-extracted/bin/vscode-html-language-server",
  },
  {
    name: "css-lsp.cjs",
    target: "./node_modules/vscode-langservers-extracted/bin/vscode-css-language-server",
  },
  {
    name: "json-lsp.cjs",
    target: "./node_modules/vscode-langservers-extracted/bin/vscode-json-language-server",
  },
  {
    name: "markdown-lsp.cjs",
    target: "./node_modules/vscode-langservers-extracted/bin/vscode-markdown-language-server",
  },
];

for (const l of launchers) {
  fs.writeFileSync(
    path.join(bundlesOutDir, l.name),
    `#!/usr/bin/env node\nrequire(${JSON.stringify(l.target)});\n`,
    { mode: 0o755 }
  );
}

// 3. Prepara Prettier + ESLint + @typescript-eslint/parser isolados em data/lsp/tools
//    (montados read-only em /opt/starlight-lsp/default/tools dentro do container da IDE)
fs.mkdirSync(toolsOutDir, { recursive: true });
const requiredToolPkgs = [
  "prettier",
  "eslint",
  "@typescript-eslint/parser",
  "typescript",
];
const toolsReady = requiredToolPkgs.every((pkg) =>
  fs.existsSync(path.join(toolsOutDir, "node_modules", pkg, "package.json"))
);

if (!toolsReady) {
  const nodeDir = path.dirname(process.execPath);
  const npmBin = path.join(nodeDir, process.platform === "win32" ? "npm.cmd" : "npm");
  const npmCmd = fs.existsSync(npmBin) ? npmBin : process.platform === "win32" ? "npm.cmd" : "npm";
  console.log("[build:lsp] Instalando Prettier e ESLint em data/lsp/tools/...");
  execFileSync(
    npmCmd,
    [
      "install",
      "--prefix",
      toolsOutDir,
      "--no-audit",
      "--no-fund",
      "--omit=dev",
      "prettier",
      "eslint",
      "@typescript-eslint/parser",
      "typescript@5.8.3",
    ],
    {
      cwd: toolsOutDir,
      stdio: "inherit",
      env: {
        ...process.env,
        PATH: `${nodeDir}${path.delimiter}${process.env.PATH || ""}`,
      },
    }
  );
}

// Escreve o runner sandboxed executado dentro do container da IDE
const codeToolsRunnerSrc = `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const builtinRequire = createRequire(path.join(__dirname, "package.json"));

async function readStdinText() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function loadPackage(pkgName, cwd, preferProject) {
  if (preferProject && cwd) {
    try {
      const projectReq = createRequire(path.join(cwd, "package.json"));
      const resolved = projectReq.resolve(pkgName);
      const mod = await import(pathToFileURL(resolved).href);
      return { mod: mod.default && typeof mod.default === "object" ? { ...mod, ...mod.default } : mod, source: "project" };
    } catch {
      // fallback para pacote padrão em /opt/starlight-lsp/default/tools
    }
  }
  const resolvedBuiltin = builtinRequire.resolve(pkgName);
  const mod = await import(pathToFileURL(resolvedBuiltin).href);
  return { mod: mod.default && typeof mod.default === "object" ? { ...mod, ...mod.default } : mod, source: "builtin" };
}

function inferFallbackPrettierParser(filePath) {
  const ext = path.extname(filePath || "").toLowerCase();
  const map = {
    ".js": "babel",
    ".mjs": "babel",
    ".cjs": "babel",
    ".jsx": "babel",
    ".ts": "typescript",
    ".mts": "typescript",
    ".cts": "typescript",
    ".tsx": "typescript",
    ".json": "json",
    ".jsonc": "json",
    ".css": "css",
    ".scss": "scss",
    ".less": "less",
    ".html": "html",
    ".htm": "html",
    ".md": "markdown",
    ".markdown": "markdown",
    ".yml": "yaml",
    ".yaml": "yaml",
    ".graphql": "graphql",
    ".gql": "graphql",
    ".vue": "vue",
  };
  return map[ext] || null;
}

async function runPrettierFormat(payload) {
  const filePath = payload.filePath || "";
  const cwd = payload.cwd || path.dirname(filePath) || process.cwd();
  const content = typeof payload.content === "string" ? payload.content : "";
  const pCfg = (payload.config && payload.config.prettier) || {};
  const useProjectConfig = pCfg.useProjectConfig !== false;

  const { mod: prettier, source } = await loadPackage("prettier", cwd, useProjectConfig);

  let inferredParser = null;
  try {
    if (typeof prettier.getFileInfo === "function") {
      const info = await prettier.getFileInfo(filePath);
      if (info && info.ignored) {
        return {
          ok: true,
          ignored: true,
          formatted: content,
          changed: false,
          parser: info.inferredParser || null,
          usedProjectConfig: false,
          source,
        };
      }
      inferredParser = info && info.inferredParser ? info.inferredParser : null;
    }
  } catch {
    // usa fallback de extensão
  }

  if (!inferredParser) {
    inferredParser = inferFallbackPrettierParser(filePath);
  }
  if (!inferredParser) {
    return {
      ok: true,
      unsupported: true,
      formatted: content,
      changed: false,
      parser: null,
      usedProjectConfig: false,
      source,
    };
  }

  let projectConfig = null;
  if (useProjectConfig && typeof prettier.resolveConfig === "function") {
    try {
      projectConfig = await prettier.resolveConfig(filePath, { editorconfig: true });
    } catch {
      projectConfig = null;
    }
  }

  const uiOptions = {
    semi: pCfg.semi !== false,
    singleQuote: Boolean(pCfg.singleQuote),
    tabWidth: typeof pCfg.tabWidth === "number" ? pCfg.tabWidth : 2,
    useTabs: Boolean(pCfg.useTabs),
    printWidth: typeof pCfg.printWidth === "number" ? pCfg.printWidth : 80,
    trailingComma: pCfg.trailingComma || "es5",
    bracketSpacing: pCfg.bracketSpacing !== false,
    arrowParens: pCfg.arrowParens || "always",
    endOfLine: pCfg.endOfLine || "lf",
  };

  const finalOptions = {
    ...uiOptions,
    ...(projectConfig || {}),
    filepath: filePath,
  };
  if (!finalOptions.parser) {
    finalOptions.parser = inferredParser;
  }

  const formatted = await prettier.format(content, finalOptions);
  return {
    ok: true,
    formatted,
    changed: formatted !== content,
    parser: finalOptions.parser,
    usedProjectConfig: Boolean(projectConfig),
    source,
  };
}

const ESLINT_SUPPORTED_EXTS = new Set([
  ".js",
  ".mjs",
  ".cjs",
  ".jsx",
  ".ts",
  ".mts",
  ".cts",
  ".tsx",
]);

const FLAT_CONFIG_FILES = [
  "eslint.config.js",
  "eslint.config.mjs",
  "eslint.config.cjs",
  "eslint.config.ts",
  "eslint.config.mts",
  "eslint.config.cts",
];

function hasProjectFlatConfig(cwd) {
  if (!cwd) return false;
  for (const name of FLAT_CONFIG_FILES) {
    if (fs.existsSync(path.join(cwd, name))) return true;
  }
  return false;
}

function buildBuiltinFlatConfig(tsParser, userRules) {
  const r = userRules || {};
  const rules = {
    "no-const-assign": "error",
    "no-dupe-args": "error",
    "no-dupe-keys": "error",
    "no-duplicate-case": "error",
    "no-empty": "warn",
    "no-extra-boolean-cast": "warn",
    "no-func-assign": "error",
    "no-unreachable": "warn",
    "no-unsafe-finally": "error",
    "no-debugger": "warn",
    "use-isnan": "error",
    "valid-typeof": "error",
  };

  if (r.noUnusedVars && r.noUnusedVars !== "off") {
    rules["no-unused-vars"] = [r.noUnusedVars, { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }];
  } else {
    rules["no-unused-vars"] = "off";
  }

  if (r.noConsole && r.noConsole !== "off") {
    rules["no-console"] = r.noConsole;
  } else {
    rules["no-console"] = "off";
  }

  if (r.eqeqeq && r.eqeqeq !== "off") {
    rules["eqeqeq"] = [r.eqeqeq, "always"];
  } else {
    rules["eqeqeq"] = "off";
  }

  if (r.preferConst && r.preferConst !== "off") {
    rules["prefer-const"] = r.preferConst;
  } else {
    rules["prefer-const"] = "off";
  }

  if (r.semi === "always" || r.semi === "never") {
    rules["semi"] = ["warn", r.semi];
  } else {
    rules["semi"] = "off";
  }

  if (r.quotes === "single" || r.quotes === "double") {
    rules["quotes"] = ["warn", r.quotes, { avoidEscape: true, allowTemplateLiterals: true }];
  } else {
    rules["quotes"] = "off";
  }

  return [
    {
      files: ["**/*.js", "**/*.mjs", "**/*.cjs", "**/*.jsx"],
      languageOptions: {
        ecmaVersion: "latest",
        sourceType: "module",
        parserOptions: {
          ecmaFeatures: { jsx: true },
        },
      },
      rules,
    },
    {
      files: ["**/*.ts", "**/*.mts", "**/*.cts", "**/*.tsx"],
      languageOptions: {
        parser: tsParser,
        ecmaVersion: "latest",
        sourceType: "module",
        parserOptions: {
          ecmaFeatures: { jsx: true },
        },
      },
      rules,
    },
  ];
}

function mapMessages(messages) {
  if (!Array.isArray(messages)) return [];
  return messages.map((m) => ({
    line: typeof m.line === "number" && m.line > 0 ? m.line : 1,
    column: typeof m.column === "number" && m.column > 0 ? m.column : 1,
    endLine: typeof m.endLine === "number" && m.endLine > 0 ? m.endLine : (typeof m.line === "number" && m.line > 0 ? m.line : 1),
    endColumn: typeof m.endColumn === "number" && m.endColumn > 0 ? m.endColumn : (typeof m.column === "number" && m.column > 0 ? m.column + 1 : 2),
    severity: m.severity === 2 ? 2 : 1,
    message: String(m.message || "Problema detectado pelo ESLint"),
    ruleId: m.ruleId ? String(m.ruleId) : null,
  }));
}

async function runEslint(payload, fix) {
  const filePath = payload.filePath || "";
  const ext = path.extname(filePath).toLowerCase();
  if (!ESLINT_SUPPORTED_EXTS.has(ext)) {
    return {
      ok: true,
      unsupported: true,
      diagnostics: [],
      fixedContent: typeof payload.content === "string" ? payload.content : "",
      changed: false,
      usedProjectConfig: false,
      warning: null,
      source: "builtin",
    };
  }

  const cwd = payload.cwd || path.dirname(filePath) || process.cwd();
  const content = typeof payload.content === "string" ? payload.content : "";
  const eCfg = (payload.config && payload.config.eslint) || {};
  const useProjectConfig = eCfg.useProjectConfig !== false;

  const projectHasFlat = useProjectConfig && hasProjectFlatConfig(cwd);
  let warning = null;
  let usedProjectConfig = false;
  let results = null;
  let source = "builtin";

  if (projectHasFlat) {
    try {
      const loaded = await loadPackage("eslint", cwd, true);
      source = loaded.source;
      const ESLintClass = loaded.mod.ESLint;
      const eslint = new ESLintClass({ cwd, fix });
      results = await eslint.lintText(content, { filePath });
      usedProjectConfig = true;
    } catch (err) {
      warning =
        "Falha ao carregar eslint.config do projeto (" +
        String(err && err.message ? err.message : err).slice(0, 140) +
        "). Usando regras padrão da IDE.";
    }
  }

  if (!results) {
    const loadedEslint = await loadPackage("eslint", cwd, false);
    const loadedTsParser = await loadPackage("@typescript-eslint/parser", cwd, false);
    source = "builtin";
    const ESLintClass = loadedEslint.mod.ESLint;
    const tsParser = loadedTsParser.mod;
    const overrideConfig = buildBuiltinFlatConfig(tsParser, eCfg.rules);
    const eslint = new ESLintClass({
      cwd,
      fix,
      overrideConfigFile: true,
      overrideConfig,
    });
    results = await eslint.lintText(content, { filePath });
    usedProjectConfig = false;
  }

  const first = Array.isArray(results) && results[0] ? results[0] : null;
  const diagnostics = first ? mapMessages(first.messages) : [];
  const hasOutput = Boolean(first && typeof first.output === "string");
  const fixedContent = hasOutput ? first.output : content;

  return {
    ok: true,
    diagnostics,
    fixedContent,
    changed: hasOutput && fixedContent !== content,
    usedProjectConfig,
    warning,
    source,
  };
}

(async () => {
  try {
    const raw = await readStdinText();
    const payload = JSON.parse(raw || "{}");
    const action = payload.action;
    let out;
    if (action === "format") {
      out = await runPrettierFormat(payload);
    } else if (action === "lint") {
      out = await runEslint(payload, false);
    } else if (action === "fix") {
      out = await runEslint(payload, true);
    } else {
      out = { ok: false, error: "Ação inválida: " + String(action) };
    }
    process.stdout.write(JSON.stringify(out));
  } catch (err) {
    process.stdout.write(
      JSON.stringify({
        ok: false,
        error: err && err.message ? String(err.message) : String(err),
      })
    );
  }
})();
`;

fs.writeFileSync(path.join(toolsOutDir, "code-tools-runner.mjs"), codeToolsRunnerSrc, {
  mode: 0o755,
});

// Agente ACP v1 embutido (stdio NDJSON) que fala o protocolo oficial Agent Client Protocol
// usando qualquer endpoint OpenAI-compatible (ex.: llama serve / Ollama)
const acpLocalAgentSrc = `#!/usr/bin/env node
import crypto from "node:crypto";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const LLM_BASE_URL = (process.env.ACP_LLM_BASE_URL || "http://127.0.0.1:8080/v1").replace(/\\/+$/, "");
const LLM_API_KEY = (process.env.ACP_LLM_API_KEY || "").trim();
const LLM_MODEL = (process.env.ACP_LLM_MODEL || "").trim();

let nextClientReqId = 1;
const pendingClientReqs = new Map();
const sessions = new Map();

function sendMsg(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

function sendNotification(method, params) {
  sendMsg({ jsonrpc: "2.0", method, params });
}

function sendRequestToClient(method, params) {
  const id = nextClientReqId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingClientReqs.delete(id);
      reject(new Error("Timeout na chamada ACP ao cliente: " + method));
    }, 300000);
    pendingClientReqs.set(id, { resolve, reject, timer });
    sendMsg({ jsonrpc: "2.0", id, method, params });
  });
}

function resolveFilePath(cwd, rawPath) {
  const p = String(rawPath || "").trim();
  if (!p) return cwd;
  if (p.startsWith("/")) return p;
  return path.posix.join(cwd, p);
}

const TOOLS = [
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read a text file in the workspace via ACP client.",
      parameters: {
        type: "object",
        properties: { path: { type: "string", description: "Relative or absolute file path" } },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description: "Create or overwrite a text file in the workspace via ACP client.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative or absolute file path" },
          content: { type: "string", description: "Full text content to write" },
        },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_command",
      description: "Execute a shell command in the workspace terminal via ACP client.",
      parameters: {
        type: "object",
        properties: { command: { type: "string", description: "Shell command to run" } },
        required: ["command"],
      },
    },
  },
];

async function resolveModel() {
  if (LLM_MODEL) return LLM_MODEL;
  try {
    const headers = LLM_API_KEY ? { Authorization: "Bearer " + LLM_API_KEY } : {};
    const r = await fetch(LLM_BASE_URL + "/models", { headers });
    if (r.ok) {
      const j = await r.json();
      const first = (Array.isArray(j.data) && j.data[0]?.id) || (Array.isArray(j.models) && j.models[0]?.name);
      if (first) return first;
    }
  } catch {}
  return "local-model";
}

async function callLlm(messages) {
  // Usa o canal ACP com o cliente da IDE quando não há endpoint direto acessível no container
  if (!process.env.ACP_LLM_DIRECT) {
    const resp = await sendRequestToClient("_starlight/llm_chat", {
      messages,
      tools: TOOLS,
      baseUrl: process.env.ACP_LLM_BASE_URL || undefined,
      apiKey: LLM_API_KEY || undefined,
      model: LLM_MODEL || undefined,
    });
    return resp?.message || { content: "" };
  }
  const model = await resolveModel();
  const headers = { "Content-Type": "application/json" };
  if (LLM_API_KEY) headers.Authorization = "Bearer " + LLM_API_KEY;
  const res = await fetch(LLM_BASE_URL + "/chat/completions", {
    method: "POST",
    headers,
    body: JSON.stringify({
      model,
      messages,
      tools: TOOLS,
      tool_choice: "auto",
      temperature: 0.1,
      max_tokens: 768,
      stream: false,
    }),
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new Error("HTTP " + res.status + " do LLM (" + LLM_BASE_URL + "): " + txt.slice(0, 200));
  }
  const json = await res.json();
  return json.choices?.[0]?.message || { content: "" };
}

async function handlePrompt(params) {
  const sessionId = params.sessionId;
  const sess = sessions.get(sessionId);
  if (!sess) throw new Error("Sessão ACP desconhecida: " + sessionId);
  sess.cancelled = false;

  const blocks = Array.isArray(params.prompt) ? params.prompt : [];
  const textParts = [];
  const resourceParts = [];
  for (const b of blocks) {
    if (b?.type === "text" && typeof b.text === "string") {
      textParts.push(b.text);
    } else if (b?.type === "resource" && b.resource) {
      let uriPath = String(b.resource.uri || "");
      if (uriPath.startsWith("file://")) {
        try { uriPath = fileURLToPath(uriPath); } catch {}
      }
      if (typeof b.resource.text === "string") {
        resourceParts.push("--- FILE: " + uriPath + " ---\\n" + b.resource.text + "\\n--- END ---");
      }
    }
  }

  let userContent = textParts.join("\\n").trim();
  if (resourceParts.length > 0) {
    userContent += "\\n\\nAttached open files:\\n" + resourceParts.join("\\n\\n");
  }
  sess.history.push({ role: "user", content: userContent });

  for (let step = 0; step < 4; step++) {
    if (sess.cancelled) return { stopReason: "cancelled" };

    const msg = await callLlm([
      {
        role: "system",
        content:
          "You are a coding agent running inside Starlight IDE (cwd: " +
          sess.cwd +
          "). Always call the provided tools directly when asked to read/write files or run commands. Reply concisely in the user's language.",
      },
      ...sess.history.slice(-20),
    ]);

    if (sess.cancelled) return { stopReason: "cancelled" };

    const text = typeof msg.content === "string" ? msg.content.trim() : "";
    const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];

    if (text) {
      sendNotification("session/update", {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text },
        },
      });
    }

    sess.history.push({
      role: "assistant",
      content: text,
      ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
    });

    if (toolCalls.length === 0) {
      return { stopReason: "end_turn" };
    }

    for (const tc of toolCalls) {
      if (sess.cancelled) return { stopReason: "cancelled" };
      const tcId = tc.id || "tc_" + crypto.randomBytes(4).toString("hex");
      const fnName = tc.function?.name || "";
      let args = {};
      try {
        args = typeof tc.function?.arguments === "string" ? JSON.parse(tc.function.arguments) : (tc.function?.arguments || {});
      } catch {}

      const kind = fnName === "read_file" ? "read" : fnName === "write_file" ? "edit" : "execute";
      const title =
        fnName === "run_command"
          ? "Executar: " + String(args.command || "")
          : fnName + ": " + String(args.path || "");

      sendNotification("session/update", {
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: tcId,
          title,
          kind,
          status: "pending",
          rawInput: args,
        },
      });

      let allowed = true;
      if (fnName === "write_file" || fnName === "run_command") {
        const permResp = await sendRequestToClient("session/request_permission", {
          sessionId,
          toolCall: { toolCallId: tcId, title, kind, status: "pending", rawInput: args },
          options: [
            { optionId: "allow_once", name: "Permitir uma vez", kind: "allow_once" },
            { optionId: "reject_once", name: "Recusar", kind: "reject_once" },
          ],
        });
        allowed = permResp?.outcome?.outcome === "selected" && permResp.outcome.optionId === "allow_once";
      }

      if (!allowed) {
        const deniedMsg = "Permissão recusada pelo usuário.";
        sendNotification("session/update", {
          sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: tcId,
            status: "failed",
            content: [{ type: "content", content: { type: "text", text: deniedMsg } }],
          },
        });
        sess.history.push({ role: "tool", tool_call_id: tcId, name: fnName, content: deniedMsg });
        continue;
      }

      sendNotification("session/update", {
        sessionId,
        update: { sessionUpdate: "tool_call_update", toolCallId: tcId, status: "in_progress" },
      });

      try {
        let resultText = "";
        if (fnName === "read_file") {
          const target = resolveFilePath(sess.cwd, args.path);
          const r = await sendRequestToClient("fs/read_text_file", { sessionId, path: target });
          resultText = String(r?.content ?? "");
        } else if (fnName === "write_file") {
          const target = resolveFilePath(sess.cwd, args.path);
          await sendRequestToClient("fs/write_text_file", {
            sessionId,
            path: target,
            content: String(args.content ?? ""),
          });
          resultText = "Arquivo salvo: " + target;
        } else if (fnName === "run_command") {
          const created = await sendRequestToClient("terminal/create", {
            sessionId,
            command: String(args.command || ""),
            cwd: sess.cwd,
          });
          const tid = created.terminalId;
          const exit = await sendRequestToClient("terminal/wait_for_exit", { sessionId, terminalId: tid });
          const out = await sendRequestToClient("terminal/output", { sessionId, terminalId: tid });
          await sendRequestToClient("terminal/release", { sessionId, terminalId: tid }).catch(() => {});
          resultText = "exit_code: " + String(exit?.exitCode ?? 0) + "\\n" + String(out?.output || "");
        } else {
          resultText = "Tool desconhecida: " + fnName;
        }

        sendNotification("session/update", {
          sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: tcId,
            status: "completed",
            content: [{ type: "content", content: { type: "text", text: resultText } }],
          },
        });
        sess.history.push({ role: "tool", tool_call_id: tcId, name: fnName, content: resultText });
      } catch (err) {
        const errText = "Erro: " + String(err?.message || err);
        sendNotification("session/update", {
          sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: tcId,
            status: "failed",
            content: [{ type: "content", content: { type: "text", text: errText } }],
          },
        });
        sess.history.push({ role: "tool", tool_call_id: tcId, name: fnName, content: errText });
      }
    }
  }

  return { stopReason: "max_turn_requests" };
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  // Resposta do cliente para uma requisição nossa (request_permission, fs/*, terminal/*)
  if (msg.id !== undefined && msg.method === undefined) {
    const p = pendingClientReqs.get(msg.id);
    if (p) {
      clearTimeout(p.timer);
      pendingClientReqs.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message || "Erro ACP"));
      else p.resolve(msg.result);
    }
    return;
  }

  // Notificação do cliente (session/cancel)
  if (msg.id === undefined && typeof msg.method === "string") {
    if (msg.method === "session/cancel" && msg.params?.sessionId) {
      const s = sessions.get(msg.params.sessionId);
      if (s) s.cancelled = true;
    }
    return;
  }

  // Requisição do cliente (initialize, session/new, session/prompt)
  if (msg.id !== undefined && typeof msg.method === "string") {
    (async () => {
      try {
        let result = {};
        if (msg.method === "initialize") {
          result = {
            protocolVersion: 1,
            agentCapabilities: {
              loadSession: false,
              promptCapabilities: { embeddedContext: true },
            },
            agentInfo: {
              name: "starlight-local-acp",
              title: "Starlight Local ACP Agent",
              version: "1.0.0",
            },
          };
        } else if (msg.method === "session/new") {
          const sid = "sess_" + crypto.randomBytes(6).toString("hex");
          sessions.set(sid, { cwd: msg.params?.cwd || process.cwd(), history: [], cancelled: false });
          result = { sessionId: sid };
        } else if (msg.method === "session/prompt") {
          result = await handlePrompt(msg.params || {});
        } else {
          throw new Error("Método ACP não suportado: " + msg.method);
        }
        sendMsg({ jsonrpc: "2.0", id: msg.id, result });
      } catch (err) {
        sendMsg({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32603, message: String(err?.message || err) },
        });
      }
    })();
  }
});
`;

fs.writeFileSync(path.join(toolsOutDir, "acp-local-agent.mjs"), acpLocalAgentSrc, {
  mode: 0o755,
});

fs.writeFileSync(
  path.join(dataLspDir, "manifest.json"),
  JSON.stringify(
    {
      generatedAt: Date.now(),
      hasTypeScriptNative: copiedTs,
      webServers: launchers.map((l) => l.name),
      hasCodeTools: true,
      hasAcpLocalAgent: true,
    },
    null,
    2
  ) + "\n",
  "utf8"
);

console.log(
  `[build:lsp] LSPs e ferramentas preparados em data/lsp/ (ts=${copiedTs}, ${deps.length} pacotes web, ${launchers.length} launchers, prettier+eslint+acp OK).`
);
