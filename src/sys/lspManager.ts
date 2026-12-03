import { RouteError } from "@app/router";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import type http from "node:http";
import type https from "node:https";
import path from "node:path";
import { PassThrough, type Duplex } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import zlib from "node:zlib";
import type { RequestHandler } from "express";
import { WebSocket, WebSocketServer } from "ws";
import {
  DEFAULT_CONTAINER_WORKDIR,
  findAppServiceFastMetaByServiceId,
  type AppServiceFastMeta,
} from "./appServices";
import { ROOT_DIR } from "./config";
import { resolveSafeServicePath } from "./fileManager";
import { getShutdownAbortSignal, registerShutdownHook } from "./processManager";
import { docker, getWorkspaceLspDir } from "./workspaces";
import { validateWebSocketOrigin } from "./wsOrigin";

const execFileAsync = promisify(execFile);

export const DEFAULT_LSP_DATA_DIR =
  process.env.IDE_DEFAULT_LSP_DIR?.trim() || path.join(ROOT_DIR, "data", "lsp");
const MICROSOFT_LSP_SERVERS_URL =
  "https://microsoft.github.io/language-server-protocol/implementors/servers/";
const MICROSOFT_LSP_CACHE_PATH = path.join(DEFAULT_LSP_DATA_DIR, "microsoft-lsp-catalog.json");
const MICROSOFT_LSP_CACHE_TTL_MS = 12 * 60 * 60 * 1000; // 12h
const MAX_LSP_VSIX_BYTES = 40 * 1024 * 1024; // 40MB

export type LspInstallMethod = "npm" | "openvsx-vsix" | "container-binary" | "external";
export type LspCatalogSource = "additional" | "microsoft-lsp";

export interface LspServerDescriptor {
  id: string;
  name: string;
  description: string;
  source: "default" | "workspace";
  languages: string[];
  containerCmd: string[];
}

export interface LspCapabilitySummary {
  id: string;
  name: string;
  description: string;
  source: "default" | "workspace";
  languages: string[];
}

export interface LspCatalogSpec {
  id: string;
  name: string;
  installMethod: "npm" | "openvsx-vsix" | "container-binary";
  source: LspCatalogSource;
  featured?: boolean;
  category: string;
  maintainer: string;
  implLanguage: string;
  repoUrl: string;
  description: string;
  languages: string[];
  /** Para npm */
  packageName?: string;
  extraPackages?: string[];
  binName?: string;
  fallbackEntryRelPath?: string;
  /** Para openvsx-vsix */
  vsixNamespace?: string;
  vsixExtension?: string;
  vsixEntryRelPath?: string;
  /** Para container-binary */
  containerBinary?: string;
  args: string[];
  /** Substrings de URL de repositório (lowercase) para deduplicar contra a lista da Microsoft */
  matchRepoSubstrings?: string[];
}

export interface LspCatalogItem {
  id: string;
  name: string;
  description: string;
  languages: string[];
  installed: boolean;
  defaultInstalled?: boolean;
  installMethod: LspInstallMethod;
  source: LspCatalogSource;
  packageName?: string;
  category?: string;
  maintainer?: string;
  implLanguage?: string;
  repoUrl?: string;
  featured?: boolean;
}

interface WorkspaceInstalledLspRecord {
  id: string;
  name: string;
  description: string;
  packageName?: string;
  installMethod?: "npm" | "openvsx-vsix" | "container-binary";
  languages: string[];
  entryRelPath?: string; // relativo a workspaces/[workspaceId]/lsp (npm / openvsx-vsix)
  containerBinary?: string; // executável presente no container (container-binary)
  args: string[];
  installedAt: number;
}

export const INSTALLABLE_WORKSPACE_LSP_CATALOG: LspCatalogSpec[] = [
  // =========================================================
  // Adicionais solicitados (Prisma & ZenStack Schema v3 / v2)
  // =========================================================
  {
    id: "prisma",
    name: "Prisma Language Server",
    installMethod: "npm",
    source: "additional",
    featured: true,
    category: "Prisma Schema",
    maintainer: "Prisma",
    implLanguage: "TypeScript",
    repoUrl: "https://github.com/prisma/language-tools",
    packageName: "@prisma/language-server",
    description:
      "Validação, autocomplete, formatação, diagnósticos e navegação para arquivos schema.prisma.",
    languages: ["prisma"],
    binName: "prisma-language-server",
    fallbackEntryRelPath: "node_modules/@prisma/language-server/dist/bin.js",
    args: ["--stdio"],
    matchRepoSubstrings: ["github.com/prisma/language-tools"],
  },
  {
    id: "zenstack-v3",
    name: "ZenStack Schema v3 Language Server",
    installMethod: "openvsx-vsix",
    source: "additional",
    featured: true,
    category: "ZenStack Schema v3 (ZModel)",
    maintainer: "ZenStack",
    implLanguage: "TypeScript",
    repoUrl: "https://github.com/zenstackhq/zenstack",
    packageName: "zenstack.zenstack-v3",
    vsixNamespace: "zenstack",
    vsixExtension: "zenstack-v3",
    vsixEntryRelPath: "extension/dist/language-server.cjs",
    description:
      "Language Server oficial do ZenStack v3 para arquivos .zmodel (políticas de acesso, modelos, tipos e validação).",
    languages: ["zmodel"],
    args: ["--stdio"],
    matchRepoSubstrings: ["github.com/zenstackhq/zenstack-v3"],
  },
  {
    id: "zenstack-v2",
    name: "ZenStack Schema v2 Language Server",
    installMethod: "openvsx-vsix",
    source: "additional",
    featured: true,
    category: "ZenStack Schema v2 (ZModel)",
    maintainer: "ZenStack",
    implLanguage: "TypeScript",
    repoUrl: "https://github.com/zenstackhq/zenstack",
    packageName: "zenstack.zenstack",
    vsixNamespace: "zenstack",
    vsixExtension: "zenstack",
    vsixEntryRelPath: "extension/bundle/language-server/main.js",
    description:
      "Language Server oficial do ZenStack v2 para arquivos schema.zmodel legados (compatível com Prisma/ZenStack v2).",
    languages: ["zmodel"],
    args: ["--stdio"],
    matchRepoSubstrings: ["github.com/zenstackhq/zenstack-v2"],
  },

  // =========================================================
  // Servidores instaláveis 1-clique via npm (Lista Microsoft LSP)
  // =========================================================
  {
    id: "python",
    name: "Pyright (Python LSP)",
    installMethod: "npm",
    source: "microsoft-lsp",
    category: "Python",
    maintainer: "Microsoft",
    implLanguage: "TypeScript",
    repoUrl: "https://github.com/microsoft/pyright",
    packageName: "pyright",
    description: "Análise estática de tipos, autocomplete e diagnósticos para Python.",
    languages: ["python"],
    binName: "pyright-langserver",
    fallbackEntryRelPath: "node_modules/pyright/langserver.index.js",
    args: ["--stdio"],
    matchRepoSubstrings: ["github.com/microsoft/pyright"],
  },
  {
    id: "yaml",
    name: "YAML Language Server",
    installMethod: "npm",
    source: "microsoft-lsp",
    category: "YAML",
    maintainer: "Red Hat",
    implLanguage: "TypeScript",
    repoUrl: "https://github.com/redhat-developer/yaml-language-server",
    packageName: "yaml-language-server",
    description: "Validação de schemas, autocomplete e hover para YAML, Kubernetes e CI.",
    languages: ["yaml"],
    binName: "yaml-language-server",
    fallbackEntryRelPath: "node_modules/yaml-language-server/bin/yaml-language-server",
    args: ["--stdio"],
    matchRepoSubstrings: ["github.com/redhat-developer/yaml-language-server"],
  },
  {
    id: "shell",
    name: "Bash Language Server",
    installMethod: "npm",
    source: "microsoft-lsp",
    category: "Bash / Shell",
    maintainer: "bash-lsp",
    implLanguage: "TypeScript",
    repoUrl: "https://github.com/bash-lsp/bash-language-server",
    packageName: "bash-language-server",
    description: "Autocomplete, hover, símbolos e navegação para scripts Shell/Bash.",
    languages: ["shell"],
    binName: "bash-language-server",
    fallbackEntryRelPath: "node_modules/bash-language-server/out/cli.js",
    args: ["start"],
    matchRepoSubstrings: ["github.com/bash-lsp/bash-language-server", "github.com/mads-hartmann/bash-language-server"],
  },
  {
    id: "dockerfile",
    name: "Dockerfile Language Server",
    installMethod: "npm",
    source: "microsoft-lsp",
    category: "Dockerfile",
    maintainer: "Remy Suen",
    implLanguage: "TypeScript",
    repoUrl: "https://github.com/rcjsuen/dockerfile-language-server-nodejs",
    packageName: "dockerfile-language-server-nodejs",
    description: "Linting, autocomplete, hover e documentação para Dockerfiles.",
    languages: ["dockerfile"],
    binName: "docker-langserver",
    fallbackEntryRelPath:
      "node_modules/dockerfile-language-server-nodejs/bin/docker-langserver",
    args: ["--stdio"],
    matchRepoSubstrings: ["github.com/rcjsuen/dockerfile-language-server"],
  },
  {
    id: "docker-compose",
    name: "Docker Compose Language Service",
    installMethod: "npm",
    source: "microsoft-lsp",
    category: "Docker Compose",
    maintainer: "Microsoft",
    implLanguage: "TypeScript",
    repoUrl: "https://github.com/microsoft/compose-language-service",
    packageName: "@microsoft/compose-language-service",
    description: "Validação e autocomplete dedicados a arquivos docker-compose.yml.",
    languages: ["yaml"],
    binName: "docker-compose-langserver",
    fallbackEntryRelPath:
      "node_modules/@microsoft/compose-language-service/bin/docker-compose-langserver",
    args: ["--stdio"],
    matchRepoSubstrings: ["github.com/microsoft/compose-language-service"],
  },
  {
    id: "php",
    name: "Intelephense (PHP LSP)",
    installMethod: "npm",
    source: "microsoft-lsp",
    category: "PHP",
    maintainer: "Ben Mewburn",
    implLanguage: "TypeScript",
    repoUrl: "https://github.com/bmewburn/vscode-intelephense",
    packageName: "intelephense",
    description: "Autocomplete, diagnósticos, hover e ir à definição para projetos PHP.",
    languages: ["php"],
    binName: "intelephense",
    fallbackEntryRelPath: "node_modules/intelephense/lib/intelephense.js",
    args: ["--stdio"],
    matchRepoSubstrings: ["github.com/bmewburn/vscode-intelephense", "intelephense.com"],
  },
  {
    id: "graphql",
    name: "GraphQL Language Server",
    installMethod: "npm",
    source: "microsoft-lsp",
    category: "GraphQL",
    maintainer: "GraphQL Foundation",
    implLanguage: "TypeScript",
    repoUrl: "https://github.com/graphql/graphiql/tree/main/packages/graphql-language-service-server",
    packageName: "graphql-language-service-cli",
    description: "Validação de schema, autocomplete e hover para arquivos .graphql/.gql.",
    languages: ["graphql"],
    binName: "graphql-lsp",
    fallbackEntryRelPath: "node_modules/graphql-language-service-cli/bin/graphql.js",
    args: ["server", "-m", "stream"],
    matchRepoSubstrings: ["graphql-language-service"],
  },
  {
    id: "sql",
    name: "SQL Language Server",
    installMethod: "npm",
    source: "microsoft-lsp",
    category: "SQL",
    maintainer: "Joe Reign",
    implLanguage: "TypeScript",
    repoUrl: "https://github.com/joe-re/sql-language-server",
    packageName: "sql-language-server",
    description: "Análise sintática, autocomplete e diagnósticos para consultas SQL.",
    languages: ["sql"],
    binName: "sql-language-server",
    fallbackEntryRelPath: "node_modules/sql-language-server/dist/bin/cli.js",
    args: ["up", "--method", "stdio"],
    matchRepoSubstrings: ["github.com/joe-re/sql-language-server"],
  },
  {
    id: "tailwindcss",
    name: "Tailwind CSS Language Server",
    installMethod: "npm",
    source: "microsoft-lsp",
    category: "Tailwind CSS",
    maintainer: "Tailwind Labs",
    implLanguage: "TypeScript",
    repoUrl: "https://github.com/tailwindlabs/tailwindcss-intellisense",
    packageName: "@tailwindcss/language-server",
    description: "Autocomplete de classes Tailwind CSS, preview de cores e linting em CSS/HTML/TSX.",
    languages: ["css", "scss", "html", "typescriptreact", "javascriptreact"],
    binName: "tailwindcss-language-server",
    fallbackEntryRelPath:
      "node_modules/@tailwindcss/language-server/bin/tailwindcss-language-server",
    args: ["--stdio"],
    matchRepoSubstrings: ["github.com/tailwindlabs/tailwindcss-intellisense"],
  },
  {
    id: "svelte",
    name: "Svelte Language Server",
    installMethod: "npm",
    source: "microsoft-lsp",
    category: "Svelte",
    maintainer: "Svelte",
    implLanguage: "TypeScript",
    repoUrl: "https://github.com/sveltejs/language-tools",
    packageName: "svelte-language-server",
    description: "Suporte completo LSP para componentes .svelte (TypeScript, CSS e HTML).",
    languages: ["svelte"],
    binName: "svelteserver",
    fallbackEntryRelPath: "node_modules/svelte-language-server/bin/server.js",
    args: ["--stdio"],
    matchRepoSubstrings: ["github.com/sveltejs/language-tools"],
  },
  {
    id: "vue",
    name: "Vue Language Server (Volar)",
    installMethod: "npm",
    source: "microsoft-lsp",
    category: "Vue",
    maintainer: "Vue / Volar",
    implLanguage: "TypeScript",
    repoUrl: "https://github.com/vuejs/language-tools",
    packageName: "@vue/language-server",
    description: "Language Server oficial Volar para Single-File Components .vue.",
    languages: ["vue"],
    binName: "vue-language-server",
    fallbackEntryRelPath: "node_modules/@vue/language-server/bin/vue-language-server.js",
    args: ["--stdio"],
    matchRepoSubstrings: ["github.com/vuejs/language-tools", "github.com/johnsoncodehk/volar"],
  },
  {
    id: "astro",
    name: "Astro Language Server",
    installMethod: "npm",
    source: "microsoft-lsp",
    category: "Astro",
    maintainer: "Astro",
    implLanguage: "TypeScript",
    repoUrl: "https://github.com/withastro/language-tools",
    packageName: "@astrojs/language-server",
    description: "Autocomplete, diagnósticos e suporte TypeScript para páginas .astro.",
    languages: ["astro"],
    binName: "astro-ls",
    fallbackEntryRelPath: "node_modules/@astrojs/language-server/bin/nodeServer.js",
    args: ["--stdio"],
    matchRepoSubstrings: ["github.com/withastro/language-tools"],
  },
  {
    id: "solidity",
    name: "Solidity Language Server (Nomic Foundation)",
    installMethod: "npm",
    source: "microsoft-lsp",
    category: "Solidity",
    maintainer: "Nomic Foundation",
    implLanguage: "TypeScript",
    repoUrl: "https://github.com/NomicFoundation/hardhat-vscode",
    packageName: "@nomicfoundation/solidity-language-server",
    description: "Validação, autocomplete e navegação para smart contracts .sol.",
    languages: ["solidity"],
    binName: "nomicfoundation-solidity-language-server",
    fallbackEntryRelPath:
      "node_modules/@nomicfoundation/solidity-language-server/out/index.js",
    args: ["--stdio"],
    matchRepoSubstrings: ["nomicfoundation/hardhat-vscode", "solidity-language-server"],
  },
  {
    id: "ansible",
    name: "Ansible Language Server",
    installMethod: "npm",
    source: "microsoft-lsp",
    category: "Ansible",
    maintainer: "Red Hat / Ansible",
    implLanguage: "TypeScript",
    repoUrl: "https://github.com/ansible/ansible-language-server",
    packageName: "ansible-language-server",
    description: "Validação e autocomplete para playbooks e roles Ansible.",
    languages: ["yaml"],
    binName: "ansible-language-server",
    fallbackEntryRelPath: "node_modules/ansible-language-server/bin/ansible-language-server",
    args: ["--stdio"],
    matchRepoSubstrings: ["github.com/ansible/ansible-language-server"],
  },
  {
    id: "elm",
    name: "Elm Language Server",
    installMethod: "npm",
    source: "microsoft-lsp",
    category: "Elm",
    maintainer: "Elm Tooling",
    implLanguage: "TypeScript",
    repoUrl: "https://github.com/elm-tooling/elm-language-server",
    packageName: "elm-language-server",
    description: "Autocomplete, diagnósticos e navegação para arquivos .elm.",
    languages: ["elm"],
    binName: "elm-language-server",
    fallbackEntryRelPath: "node_modules/elm-language-server/out/index.js",
    args: ["--stdio"],
    matchRepoSubstrings: ["github.com/elm-tooling/elm-language-server"],
  },
  {
    id: "purescript",
    name: "PureScript Language Server",
    installMethod: "npm",
    source: "microsoft-lsp",
    category: "PureScript",
    maintainer: "nwolverson",
    implLanguage: "PureScript / JS",
    repoUrl: "https://github.com/nwolverson/purescript-language-server",
    packageName: "purescript-language-server",
    description: "Language Server para projetos PureScript (.purs).",
    languages: ["purescript"],
    binName: "purescript-language-server",
    fallbackEntryRelPath: "node_modules/purescript-language-server/server.js",
    args: ["--stdio"],
    matchRepoSubstrings: ["github.com/nwolverson/purescript-language-server"],
  },
  {
    id: "awk",
    name: "AWK Language Server",
    installMethod: "npm",
    source: "microsoft-lsp",
    category: "AWK",
    maintainer: "Beaglefoot",
    implLanguage: "TypeScript",
    repoUrl: "https://github.com/Beaglefoot/awk-language-server",
    packageName: "awk-language-server",
    description: "Hover, diagnósticos e símbolos para scripts AWK (.awk).",
    languages: ["awk"],
    binName: "awk-language-server",
    fallbackEntryRelPath: "node_modules/awk-language-server/out/index.js",
    args: [],
    matchRepoSubstrings: ["github.com/beaglefoot/awk-language-server"],
  },
  {
    id: "vim",
    name: "VimL Language Server",
    installMethod: "npm",
    source: "microsoft-lsp",
    category: "Vimscript / VimL",
    maintainer: "iamcco",
    implLanguage: "TypeScript",
    repoUrl: "https://github.com/iamcco/vim-language-server",
    packageName: "vim-language-server",
    description: "Autocomplete e diagnósticos para scripts VimL (.vim).",
    languages: ["vim"],
    binName: "vim-language-server",
    fallbackEntryRelPath: "node_modules/vim-language-server/bin/index.js",
    args: ["--stdio"],
    matchRepoSubstrings: ["github.com/iamcco/vim-language-server"],
  },
  {
    id: "dot",
    name: "Graphviz DOT Language Server",
    installMethod: "npm",
    source: "microsoft-lsp",
    category: "DOT (Graphviz)",
    maintainer: "nikeee",
    implLanguage: "TypeScript",
    repoUrl: "https://github.com/nikeee/dot-language-server",
    packageName: "dot-language-server",
    description: "Validação, hover e autocomplete para grafos Graphviz (.dot/.gv).",
    languages: ["dot"],
    binName: "dot-language-server",
    fallbackEntryRelPath: "node_modules/dot-language-server/dist/index.js",
    args: ["--stdio"],
    matchRepoSubstrings: ["github.com/nikeee/dot-language-server"],
  },
  {
    id: "emmet",
    name: "Emmet Language Server",
    installMethod: "npm",
    source: "microsoft-lsp",
    category: "Emmet",
    maintainer: "aca",
    implLanguage: "TypeScript",
    repoUrl: "https://github.com/aca/emmet-ls",
    packageName: "emmet-ls",
    description: "Expansão rápida de abreviações Emmet em HTML, CSS, SCSS e JSX/TSX.",
    languages: ["html", "css", "scss", "typescriptreact", "javascriptreact"],
    binName: "emmet-ls",
    fallbackEntryRelPath: "node_modules/emmet-ls/out/server.js",
    args: ["--stdio"],
    matchRepoSubstrings: ["github.com/aca/emmet-ls"],
  },
  {
    id: "stylelint",
    name: "Stylelint Language Server",
    installMethod: "npm",
    source: "microsoft-lsp",
    category: "CSS / Stylelint",
    maintainer: "bmatcuk",
    implLanguage: "TypeScript",
    repoUrl: "https://github.com/bmatcuk/stylelint-lsp",
    packageName: "stylelint-lsp",
    description: "Linting e correções automáticas Stylelint para CSS, SCSS e LESS.",
    languages: ["css", "scss", "less"],
    binName: "stylelint-lsp",
    fallbackEntryRelPath: "node_modules/stylelint-lsp/dist/index.js",
    args: ["--stdio"],
    matchRepoSubstrings: ["github.com/bmatcuk/stylelint-lsp"],
  },
  {
    id: "tsserver",
    name: "TypeScript Language Server (Node tsserver)",
    installMethod: "npm",
    source: "microsoft-lsp",
    category: "TypeScript / JavaScript",
    maintainer: "typescript-language-server",
    implLanguage: "TypeScript",
    repoUrl: "https://github.com/typescript-language-server/typescript-language-server",
    packageName: "typescript-language-server",
    extraPackages: ["typescript"],
    description:
      "Alternativa baseada em Node/tsserver ao TypeScript 7 Native LSP padrão (data/lsp).",
    languages: ["typescript", "javascript", "typescriptreact", "javascriptreact"],
    binName: "typescript-language-server",
    fallbackEntryRelPath: "node_modules/typescript-language-server/lib/cli.mjs",
    args: ["--stdio"],
    matchRepoSubstrings: [
      "github.com/typescript-language-server/typescript-language-server",
      "github.com/theia-ide/typescript-language-server",
    ],
  },

  // =========================================================
  // Servidores nativos ativáveis do Container (Lista Microsoft LSP)
  // =========================================================
  {
    id: "gopls",
    name: "gopls (Go Language Server)",
    installMethod: "container-binary",
    source: "microsoft-lsp",
    category: "Go",
    maintainer: "Go Team",
    implLanguage: "Go",
    repoUrl: "https://pkg.go.dev/golang.org/x/tools/gopls",
    containerBinary: "gopls",
    description:
      "LSP oficial do Go. Executa o binário `gopls` disponível no container do serviço.",
    languages: ["go"],
    args: ["serve"],
    matchRepoSubstrings: ["golang.org/x/tools/gopls", "github.com/golang/tools"],
  },
  {
    id: "rust-analyzer",
    name: "rust-analyzer (Rust LSP)",
    installMethod: "container-binary",
    source: "microsoft-lsp",
    category: "Rust",
    maintainer: "rust-lang",
    implLanguage: "Rust",
    repoUrl: "https://github.com/rust-lang/rust-analyzer",
    containerBinary: "rust-analyzer",
    description:
      "LSP oficial de Rust. Executa o binário `rust-analyzer` disponível no container.",
    languages: ["rust"],
    args: [],
    matchRepoSubstrings: ["github.com/rust-lang/rust-analyzer", "github.com/rust-analyzer/rust-analyzer"],
  },
  {
    id: "clangd",
    name: "clangd (C / C++ LSP)",
    installMethod: "container-binary",
    source: "microsoft-lsp",
    category: "C / C++",
    maintainer: "LLVM Project",
    implLanguage: "C++",
    repoUrl: "https://clangd.llvm.org/",
    containerBinary: "clangd",
    description:
      "LSP oficial LLVM para C/C++. Executa o binário `clangd` disponível no container.",
    languages: ["c", "cpp"],
    args: [],
    matchRepoSubstrings: ["clangd.llvm.org", "llvm/llvm-project"],
  },
  {
    id: "pylsp",
    name: "Python LSP Server (pylsp)",
    installMethod: "container-binary",
    source: "microsoft-lsp",
    category: "Python",
    maintainer: "python-lsp",
    implLanguage: "Python",
    repoUrl: "https://github.com/python-lsp/python-lsp-server",
    containerBinary: "pylsp",
    description:
      "Implementação em Python do LSP. Executa o binário `pylsp` disponível no container.",
    languages: ["python"],
    args: [],
    matchRepoSubstrings: ["github.com/python-lsp/python-lsp-server"],
  },
  {
    id: "lua-language-server",
    name: "Lua Language Server (LuaLS)",
    installMethod: "container-binary",
    source: "microsoft-lsp",
    category: "Lua",
    maintainer: "LuaLS",
    implLanguage: "Lua / C++",
    repoUrl: "https://github.com/LuaLS/lua-language-server",
    containerBinary: "lua-language-server",
    description:
      "LSP oficial para Lua. Executa `lua-language-server` disponível no container.",
    languages: ["lua"],
    args: [],
    matchRepoSubstrings: ["github.com/luals/lua-language-server", "github.com/sumneko/lua-language-server"],
  },
  {
    id: "zls",
    name: "ZLS (Zig Language Server)",
    installMethod: "container-binary",
    source: "microsoft-lsp",
    category: "Zig",
    maintainer: "zigtools",
    implLanguage: "Zig",
    repoUrl: "https://github.com/zigtools/zls",
    containerBinary: "zls",
    description:
      "LSP oficial para Zig. Executa o binário `zls` disponível no container.",
    languages: ["zig"],
    args: [],
    matchRepoSubstrings: ["github.com/zigtools/zls"],
  },
  {
    id: "solargraph",
    name: "Solargraph (Ruby LSP)",
    installMethod: "container-binary",
    source: "microsoft-lsp",
    category: "Ruby",
    maintainer: "Fred Snyder",
    implLanguage: "Ruby",
    repoUrl: "https://github.com/castwide/solargraph",
    containerBinary: "solargraph",
    description:
      "LSP para Ruby. Executa o binário `solargraph stdio` disponível no container.",
    languages: ["ruby"],
    args: ["stdio"],
    matchRepoSubstrings: ["github.com/castwide/solargraph"],
  },
];

// Substrings de URL de repositórios que já vêm instalados por padrão em data/lsp
const DEFAULT_LSP_REPO_SUBSTRINGS = [
  "github.com/microsoft/typescript-go",
  "vscode-langservers-extracted",
  "vscode-html-languageservice",
  "vscode-css-languageservice",
  "vscode-json-languageservice",
  "vscode-markdown-languageserver",
];

interface IdeContainerEnsurerResult {
  containerName: string;
  containerId: string;
  image: string;
  containerWorkDir: string;
  running: boolean;
}

interface ActiveLspSessionHandle {
  serviceId: string;
  lspId: string;
  ws: WebSocket;
  terminate: (reason?: string) => void;
}

const activeSessionsByService = new Map<string, Set<ActiveLspSessionHandle>>();
let lspActivityListener: ((serviceId: string) => void) | null = null;
let lspConnectionChangeListener: ((serviceId: string, activeCount: number) => void) | null = null;
let ideContainerEnsurer: ((serviceId: string) => Promise<IdeContainerEnsurerResult>) | null = null;

export function setLspActivityListener(listener: ((serviceId: string) => void) | null): void {
  lspActivityListener = listener;
}

export function setLspConnectionChangeListener(
  listener: ((serviceId: string, activeCount: number) => void) | null
): void {
  lspConnectionChangeListener = listener;
}

export function getActiveLspSessionCount(serviceId: string): number {
  const set = activeSessionsByService.get(serviceId);
  return set ? set.size : 0;
}

export function setIdeContainerEnsurer(
  ensurer: ((serviceId: string) => Promise<IdeContainerEnsurerResult>) | null
): void {
  ideContainerEnsurer = ensurer;
}

export function terminateLspProcessesForService(serviceId: string, onlyLspId?: string): number {
  const sessions = activeSessionsByService.get(serviceId);
  if (!sessions || sessions.size === 0) return 0;

  let count = 0;
  for (const session of Array.from(sessions)) {
    if (onlyLspId && session.lspId !== onlyLspId) continue;
    count++;
    session.terminate(onlyLspId ? "LSP removido" : "IDE idle timeout");
  }
  if (!onlyLspId) {
    activeSessionsByService.delete(serviceId);
  }
  return count;
}

// ===========================================================
// LSPs Padrão (data/lsp -> /opt/starlight-lsp/default:ro)
// ===========================================================

function hasDefaultTsLspBinary(): boolean {
  return (
    fs.existsSync(path.join(DEFAULT_LSP_DATA_DIR, "ts", "tsc")) ||
    fs.existsSync(path.join(DEFAULT_LSP_DATA_DIR, "ts", "tsgo"))
  );
}

function hasDefaultBundleFile(filename: string): boolean {
  return fs.existsSync(path.join(DEFAULT_LSP_DATA_DIR, "bundles", filename));
}

function buildDefaultNodeBundleCmd(bundleFile: string): string[] {
  return [
    "/bin/sh",
    "-c",
    `NODE_BIN=$(command -v node 2>/dev/null || echo /opt/starlight-lsp/bin/node); exec "$NODE_BIN" /opt/starlight-lsp/default/bundles/${bundleFile} --stdio`,
  ];
}

function buildWorkspaceNodeCmd(entryRelPath: string, args: string[]): string[] {
  const safeRel = entryRelPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const fullContainerEntry = `/opt/starlight-lsp/workspace/${safeRel}`;
  const quotedArgs = args.map((a) => `'${a.replace(/'/g, "'\\''")}'`).join(" ");
  return [
    "/bin/sh",
    "-c",
    `NODE_BIN=$(command -v node 2>/dev/null || echo /opt/starlight-lsp/bin/node); exec "$NODE_BIN" '${fullContainerEntry.replace(/'/g, "'\\''")}' ${quotedArgs}`,
  ];
}

function buildContainerBinaryCmd(binary: string, args: string[]): string[] {
  const safeBin = binary.replace(/'/g, "'\\''");
  const quotedArgs = args.map((a) => `'${a.replace(/'/g, "'\\''")}'`).join(" ");
  return [
    "/bin/sh",
    "-c",
    `exec '${safeBin}' ${quotedArgs}`,
  ];
}

export function getDefaultLspServers(): LspServerDescriptor[] {
  const list: LspServerDescriptor[] = [];

  if (hasDefaultTsLspBinary()) {
    list.push({
      id: "typescript",
      name: "TypeScript 7 Native LSP",
      description: "LSP nativo Go (data/lsp) para TypeScript, JavaScript, TSX e JSX.",
      source: "default",
      languages: ["typescript", "javascript", "typescriptreact", "javascriptreact"],
      containerCmd: [
        "/bin/sh",
        "-c",
        "if [ -x /opt/starlight-lsp/default/ts/tsc ]; then exec /opt/starlight-lsp/default/ts/tsc --lsp --stdio; elif [ -x /opt/starlight-lsp/default/ts/tsgo ]; then exec /opt/starlight-lsp/default/ts/tsgo --lsp --stdio; else exec typescript-language-server --stdio; fi",
      ],
    });
  }

  if (hasDefaultBundleFile("html-lsp.cjs")) {
    list.push({
      id: "html",
      name: "HTML Language Server",
      description: "LSP padrão (data/lsp) para documentos HTML.",
      source: "default",
      languages: ["html"],
      containerCmd: buildDefaultNodeBundleCmd("html-lsp.cjs"),
    });
  }

  if (hasDefaultBundleFile("css-lsp.cjs")) {
    list.push({
      id: "css",
      name: "CSS/SCSS/LESS Language Server",
      description: "LSP padrão (data/lsp) para folhas de estilo CSS, SCSS e LESS.",
      source: "default",
      languages: ["css", "scss", "less"],
      containerCmd: buildDefaultNodeBundleCmd("css-lsp.cjs"),
    });
  }

  if (hasDefaultBundleFile("json-lsp.cjs")) {
    list.push({
      id: "json",
      name: "JSON Language Server",
      description: "LSP padrão (data/lsp) para JSON e JSONC.",
      source: "default",
      languages: ["json", "jsonc"],
      containerCmd: buildDefaultNodeBundleCmd("json-lsp.cjs"),
    });
  }

  if (hasDefaultBundleFile("markdown-lsp.cjs")) {
    list.push({
      id: "markdown",
      name: "Markdown Language Server",
      description: "LSP padrão (data/lsp) para documentação Markdown.",
      source: "default",
      languages: ["markdown"],
      containerCmd: buildDefaultNodeBundleCmd("markdown-lsp.cjs"),
    });
  }

  return list;
}

// ===========================================================
// LSPs Instalados no Workspace (workspaces/[workspaceId]/lsp)
// ===========================================================

function workspaceLspManifestPath(workspaceId: string): string {
  return path.join(getWorkspaceLspDir(workspaceId), "installed.json");
}

function readWorkspaceInstalledLspsSync(workspaceId: string): WorkspaceInstalledLspRecord[] {
  try {
    const manifestPath = workspaceLspManifestPath(workspaceId);
    if (!fs.existsSync(manifestPath)) return [];
    const raw = fs.readFileSync(manifestPath, "utf8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function writeWorkspaceInstalledLsps(
  workspaceId: string,
  records: WorkspaceInstalledLspRecord[]
): Promise<void> {
  const dir = getWorkspaceLspDir(workspaceId);
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(
    workspaceLspManifestPath(workspaceId),
    JSON.stringify(records, null, 2) + "\n",
    "utf8"
  );
}

export function getWorkspaceInstalledLspServers(workspaceId: string): LspServerDescriptor[] {
  const lspDir = getWorkspaceLspDir(workspaceId);
  const records = readWorkspaceInstalledLspsSync(workspaceId);
  const list: LspServerDescriptor[] = [];

  for (const rec of records) {
    if (!rec || !rec.id) continue;

    if (rec.installMethod === "container-binary" && rec.containerBinary) {
      list.push({
        id: rec.id,
        name: rec.name,
        description: rec.description || "LSP nativo ativado neste workspace.",
        source: "workspace",
        languages: Array.isArray(rec.languages) ? rec.languages : [],
        containerCmd: buildContainerBinaryCmd(
          rec.containerBinary,
          Array.isArray(rec.args) ? rec.args : []
        ),
      });
      continue;
    }

    if (!rec.entryRelPath) continue;
    const hostEntryPath = path.resolve(lspDir, rec.entryRelPath);
    if (!hostEntryPath.startsWith(path.resolve(lspDir) + path.sep)) continue;
    if (!fs.existsSync(hostEntryPath)) continue;

    list.push({
      id: rec.id,
      name: rec.name,
      description: rec.description || "LSP instalado neste workspace.",
      source: "workspace",
      languages: Array.isArray(rec.languages) ? rec.languages : [],
      containerCmd: buildWorkspaceNodeCmd(
        rec.entryRelPath,
        Array.isArray(rec.args) ? rec.args : ["--stdio"]
      ),
    });
  }

  return list;
}

export function getAvailableLspServers(workspaceId?: string): LspServerDescriptor[] {
  const defaults = getDefaultLspServers();
  if (!workspaceId) return defaults;

  const wsServers = getWorkspaceInstalledLspServers(workspaceId);
  const byId = new Map<string, LspServerDescriptor>();
  for (const d of defaults) byId.set(d.id, d);
  for (const w of wsServers) byId.set(w.id, w);
  return Array.from(byId.values());
}

export function getLspCapabilitiesSummary(workspaceId?: string): LspCapabilitySummary[] {
  return getAvailableLspServers(workspaceId).map((s) => ({
    id: s.id,
    name: s.name,
    description: s.description,
    source: s.source,
    languages: s.languages,
  }));
}

function specToCatalogItem(spec: LspCatalogSpec, installedIds: Set<string>): LspCatalogItem {
  return {
    id: spec.id,
    name: spec.name,
    description: spec.description,
    languages: spec.languages,
    installed: installedIds.has(spec.id),
    installMethod: spec.installMethod,
    source: spec.source,
    packageName: spec.packageName || spec.containerBinary,
    category: spec.category,
    maintainer: spec.maintainer,
    implLanguage: spec.implLanguage,
    repoUrl: spec.repoUrl,
    featured: spec.featured,
  };
}

export function getWorkspaceLspCatalog(workspaceId: string): LspCatalogItem[] {
  const installedIds = new Set(
    getWorkspaceInstalledLspServers(workspaceId).map((s) => s.id)
  );
  return INSTALLABLE_WORKSPACE_LSP_CATALOG.map((spec) =>
    specToCatalogItem(spec, installedIds)
  );
}

// ===========================================================
// Catálogo Oficial Microsoft LSP (implementors/servers/)
// ===========================================================

interface MicrosoftOfficialLspEntry {
  id: string;
  language: string;
  maintainer: string;
  name: string;
  repoUrl: string;
  implLanguage: string;
}

interface MicrosoftCatalogCacheState {
  fetchedAt: number;
  entries: MicrosoftOfficialLspEntry[];
}

let microsoftCatalogMemCache: MicrosoftCatalogCacheState | null = null;
let microsoftCatalogInFlight: Promise<MicrosoftOfficialLspEntry[]> | null = null;

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&#x27;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCharCode(code) : "";
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCharCode(code) : "";
    });
}

function stripHtmlTags(raw: string): string {
  return decodeHtmlEntities(raw.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function extractFirstHref(cellHtml: string): string {
  const m = /href\s*=\s*["']([^"']+)["']/i.exec(cellHtml);
  if (!m) return "";
  const url = decodeHtmlEntities(m[1]).trim();
  if (/^https?:\/\//i.test(url)) return url;
  return "";
}

function slugifyCatalogId(raw: string, fallbackIdx: number): string {
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 44);
  return slug ? `ms-${slug}` : `ms-lsp-${fallbackIdx}`;
}

function parseMicrosoftLspHtml(html: string): MicrosoftOfficialLspEntry[] {
  const tbodyMatch = /<tbody[^>]*>([\s\S]*?)<\/tbody>/i.exec(html);
  const body = tbodyMatch ? tbodyMatch[1] : html;
  const rows = body.match(/<tr[^>]*>[\s\S]*?<\/tr>/gi) || [];

  const entries: MicrosoftOfficialLspEntry[] = [];
  const usedIds = new Set<string>();

  for (let i = 0; i < rows.length; i++) {
    const cells = rows[i].match(/<td[^>]*>[\s\S]*?<\/td>/gi);
    if (!cells || cells.length < 3) continue;

    const language = stripHtmlTags(cells[0]);
    const maintainer = stripHtmlTags(cells[1]);
    const serverName = stripHtmlTags(cells[2]);
    const repoUrl = extractFirstHref(cells[2]);
    const implLanguage = cells[3] ? stripHtmlTags(cells[3]) : "";

    if (!language && !serverName) continue;

    const displayName = serverName || `${language} Language Server`;
    let baseId = slugifyCatalogId(`${language}-${displayName}`, i);
    if (usedIds.has(baseId)) {
      let suffix = 2;
      while (usedIds.has(`${baseId}-${suffix}`)) suffix++;
      baseId = `${baseId}-${suffix}`;
    }
    usedIds.add(baseId);

    entries.push({
      id: baseId,
      language: language || "Outros",
      maintainer: maintainer || "Comunidade",
      name: displayName,
      repoUrl,
      implLanguage: implLanguage || "",
    });
  }

  return entries;
}

function readMicrosoftCatalogDiskCache(): MicrosoftCatalogCacheState | null {
  try {
    if (!fs.existsSync(MICROSOFT_LSP_CACHE_PATH)) return null;
    const raw = fs.readFileSync(MICROSOFT_LSP_CACHE_PATH, "utf8");
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed.fetchedAt === "number" &&
      Array.isArray(parsed.entries) &&
      parsed.entries.length > 0
    ) {
      return parsed as MicrosoftCatalogCacheState;
    }
    return null;
  } catch {
    return null;
  }
}

async function writeMicrosoftCatalogDiskCache(state: MicrosoftCatalogCacheState): Promise<void> {
  try {
    await fsp.mkdir(path.dirname(MICROSOFT_LSP_CACHE_PATH), { recursive: true });
    await fsp.writeFile(
      MICROSOFT_LSP_CACHE_PATH,
      JSON.stringify(state),
      "utf8"
    );
  } catch {
    // ignora falha de escrita do cache em disco
  }
}

async function fetchMicrosoftOfficialLspCatalog(): Promise<{
  entries: MicrosoftOfficialLspEntry[];
  error: string | null;
}> {
  const now = Date.now();
  if (
    microsoftCatalogMemCache &&
    now - microsoftCatalogMemCache.fetchedAt < MICROSOFT_LSP_CACHE_TTL_MS
  ) {
    return { entries: microsoftCatalogMemCache.entries, error: null };
  }

  if (!microsoftCatalogMemCache) {
    const disk = readMicrosoftCatalogDiskCache();
    if (disk && now - disk.fetchedAt < MICROSOFT_LSP_CACHE_TTL_MS) {
      microsoftCatalogMemCache = disk;
      return { entries: disk.entries, error: null };
    }
  }

  if (!microsoftCatalogInFlight) {
    microsoftCatalogInFlight = (async () => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 12000);
      try {
        const res = await fetch(MICROSOFT_LSP_SERVERS_URL, {
          signal: controller.signal,
          headers: {
            Accept: "text/html,application/xhtml+xml",
            "User-Agent": "StarlightPanel-IDE/1.0",
          },
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const html = await res.text();
        const entries = parseMicrosoftLspHtml(html);
        if (entries.length === 0) {
          throw new Error("Tabela de servidores vazia na resposta da Microsoft.");
        }
        const state: MicrosoftCatalogCacheState = {
          fetchedAt: Date.now(),
          entries,
        };
        microsoftCatalogMemCache = state;
        void writeMicrosoftCatalogDiskCache(state);
        return entries;
      } finally {
        clearTimeout(timeout);
        microsoftCatalogInFlight = null;
      }
    })();
  }

  try {
    const entries = await microsoftCatalogInFlight;
    return { entries, error: null };
  } catch (err: any) {
    const fallback = microsoftCatalogMemCache || readMicrosoftCatalogDiskCache();
    if (fallback && fallback.entries.length > 0) {
      return {
        entries: fallback.entries,
        error: null,
      };
    }
    return {
      entries: [],
      error:
        err && err.message
          ? `Não foi possível sincronizar a lista oficial da Microsoft (${err.message}).`
          : "Não foi possível sincronizar a lista oficial da Microsoft.",
    };
  }
}

export async function getFullWorkspaceLspCatalog(workspaceId: string): Promise<{
  items: LspCatalogItem[];
  officialCount: number;
  officialError: string | null;
}> {
  const installedIds = new Set(
    getWorkspaceInstalledLspServers(workspaceId).map((s) => s.id)
  );
  const defaultIds = new Set(getDefaultLspServers().map((s) => s.id));

  const installableItems: LspCatalogItem[] = INSTALLABLE_WORKSPACE_LSP_CATALOG.map((spec) =>
    specToCatalogItem(spec, installedIds)
  );

  // Substrings de repositórios já representados pelas receitas 1-clique
  const coveredRepoSubstrings: string[] = [];
  for (const spec of INSTALLABLE_WORKSPACE_LSP_CATALOG) {
    if (spec.matchRepoSubstrings) {
      for (const s of spec.matchRepoSubstrings) {
        coveredRepoSubstrings.push(s.toLowerCase());
      }
    }
    if (spec.repoUrl) {
      coveredRepoSubstrings.push(
        spec.repoUrl.toLowerCase().replace(/^https?:\/\//, "").replace(/\/+$/, "")
      );
    }
  }

  const { entries: officialEntries, error: officialError } =
    await fetchMicrosoftOfficialLspCatalog();

  const externalItems: LspCatalogItem[] = [];
  for (const entry of officialEntries) {
    const normUrl = (entry.repoUrl || "")
      .toLowerCase()
      .replace(/^https?:\/\//, "")
      .replace(/\/+$/, "");

    if (
      normUrl &&
      coveredRepoSubstrings.some((sub) => normUrl.includes(sub))
    ) {
      continue;
    }

    const isDefaultProvided =
      defaultIds.size > 0 &&
      normUrl.length > 0 &&
      DEFAULT_LSP_REPO_SUBSTRINGS.some((sub) => normUrl.includes(sub));

    const langTokens = entry.language
      .split(/[,/]/)
      .map((t) => t.trim().toLowerCase())
      .filter((t) => t.length > 0)
      .slice(0, 4);

    const descParts: string[] = [];
    if (entry.language) descParts.push(`Linguagem: ${entry.language}`);
    if (entry.maintainer) descParts.push(`Mantenedor: ${entry.maintainer}`);
    if (entry.implLanguage) descParts.push(`Implementado em ${entry.implLanguage}`);

    externalItems.push({
      id: entry.id,
      name: entry.name,
      description: descParts.join(" • ") || "Servidor listado no catálogo oficial do LSP.",
      languages: langTokens.length > 0 ? langTokens : [entry.language.toLowerCase() || "other"],
      installed: false,
      defaultInstalled: isDefaultProvided,
      installMethod: "external",
      source: "microsoft-lsp",
      category: entry.language,
      maintainer: entry.maintainer,
      implLanguage: entry.implLanguage,
      repoUrl: entry.repoUrl || MICROSOFT_LSP_SERVERS_URL,
    });
  }

  return {
    items: [...installableItems, ...externalItems],
    officialCount: officialEntries.length,
    officialError,
  };
}

export function findLspServerForLanguage(
  language: string,
  workspaceId?: string
): LspServerDescriptor | null {
  const norm = (language || "").trim().toLowerCase();
  if (!norm) return null;
  const servers = getAvailableLspServers(workspaceId);
  for (const srv of servers) {
    if (srv.id === norm || srv.languages.includes(norm)) {
      return srv;
    }
  }
  return null;
}

function resolveNpmBinaryPath(): string {
  const nodeDir = path.dirname(process.execPath);
  const npmNextToNode = path.join(nodeDir, process.platform === "win32" ? "npm.cmd" : "npm");
  if (fs.existsSync(npmNextToNode)) return npmNextToNode;
  return process.platform === "win32" ? "npm.cmd" : "npm";
}

function resolveInstalledPackageEntry(
  installPrefixDir: string,
  spec: LspCatalogSpec
): string {
  const pkgName = spec.packageName || "";
  const pkgJsonPath = path.join(
    installPrefixDir,
    "node_modules",
    pkgName,
    "package.json"
  );

  if (pkgName && fs.existsSync(pkgJsonPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
      let binRel: string | null = null;
      if (typeof pkg.bin === "string") {
        binRel = pkg.bin;
      } else if (pkg.bin && typeof pkg.bin === "object") {
        if (spec.binName && typeof pkg.bin[spec.binName] === "string") {
          binRel = pkg.bin[spec.binName];
        } else {
          const firstKey = Object.keys(pkg.bin)[0];
          if (firstKey && typeof pkg.bin[firstKey] === "string") {
            binRel = pkg.bin[firstKey];
          }
        }
      }
      if (binRel) {
        const candidate = path.join(
          installPrefixDir,
          "node_modules",
          pkgName,
          binRel
        );
        if (fs.existsSync(candidate)) {
          return path.posix.join(
            spec.id,
            path
              .relative(installPrefixDir, candidate)
              .split(path.sep)
              .join("/")
          );
        }
      }
    } catch {
      // usa fallback
    }
  }

  return path.posix.join(spec.id, spec.fallbackEntryRelPath || "");
}

// ===========================================================
// Extrator ZIP puro para pacotes VSIX do OpenVSX (ZenStack v2/v3)
// ===========================================================

async function extractVsixArchiveToDir(zipBuf: Buffer, targetDir: string): Promise<void> {
  let eocdOffset = -1;
  const minOffset = Math.max(0, zipBuf.length - 65557);
  for (let i = zipBuf.length - 22; i >= minOffset; i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new RouteError(500, "Arquivo VSIX inválido (cabeçalho ZIP ausente).");
  }

  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  const resolvedRoot = path.resolve(targetDir);
  await fsp.mkdir(resolvedRoot, { recursive: true });

  let offset = cdOffset;
  for (let idx = 0; idx < totalEntries; idx++) {
    if (offset + 46 > zipBuf.length) break;
    if (zipBuf.readUInt32LE(offset) !== 0x02014b50) break;

    const method = zipBuf.readUInt16LE(offset + 10);
    const compSize = zipBuf.readUInt32LE(offset + 20);
    const nameLen = zipBuf.readUInt16LE(offset + 28);
    const extraLen = zipBuf.readUInt16LE(offset + 30);
    const commentLen = zipBuf.readUInt16LE(offset + 32);
    const localHeaderOffset = zipBuf.readUInt32LE(offset + 42);

    const entryName = zipBuf
      .subarray(offset + 46, offset + 46 + nameLen)
      .toString("utf8")
      .replace(/\\/g, "/");

    offset += 46 + nameLen + extraLen + commentLen;

    // Ignora diretórios ou entradas fora de extension/
    if (!entryName || entryName.endsWith("/")) continue;
    if (!entryName.startsWith("extension/")) continue;

    const outPath = path.resolve(resolvedRoot, entryName);
    if (!outPath.startsWith(resolvedRoot + path.sep)) continue;

    if (localHeaderOffset + 30 > zipBuf.length) continue;
    if (zipBuf.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;

    const localNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > zipBuf.length) continue;

    const compressed = zipBuf.subarray(dataStart, dataEnd);
    let content: Buffer;
    if (method === 0) {
      content = Buffer.from(compressed);
    } else if (method === 8) {
      content = zlib.inflateRawSync(compressed);
    } else {
      continue;
    }

    await fsp.mkdir(path.dirname(outPath), { recursive: true });
    await fsp.writeFile(outPath, content);
  }
}

async function installOpenVsxLspPackage(
  targetPrefix: string,
  spec: LspCatalogSpec
): Promise<string> {
  const ns = encodeURIComponent(spec.vsixNamespace || "");
  const ext = encodeURIComponent(spec.vsixExtension || "");
  if (!ns || !ext || !spec.vsixEntryRelPath) {
    throw new RouteError(500, `Especificação OpenVSX incompleta para "${spec.name}".`);
  }

  const metaRes = await fetch(`https://open-vsx.org/api/${ns}/${ext}`, {
    signal: getShutdownAbortSignal(),
    headers: { Accept: "application/json", "User-Agent": "StarlightPanel-IDE/1.0" },
  });
  if (!metaRes.ok) {
    throw new RouteError(
      502,
      `Falha ao consultar OpenVSX para ${spec.name} (HTTP ${metaRes.status}).`
    );
  }
  const metaJson: any = await metaRes.json();
  const downloadUrl: string =
    (metaJson && metaJson.files && typeof metaJson.files.download === "string"
      ? metaJson.files.download
      : "") || "";
  if (!downloadUrl || !/^https?:\/\//i.test(downloadUrl)) {
    throw new RouteError(
      502,
      `URL de download VSIX não encontrada no OpenVSX para ${spec.name}.`
    );
  }

  const vsixRes = await fetch(downloadUrl, {
    signal: getShutdownAbortSignal(),
    headers: { "User-Agent": "StarlightPanel-IDE/1.0" },
  });
  if (!vsixRes.ok) {
    throw new RouteError(
      502,
      `Falha ao baixar VSIX de ${spec.name} (HTTP ${vsixRes.status}).`
    );
  }

  const arrBuf = await vsixRes.arrayBuffer();
  if (arrBuf.byteLength > MAX_LSP_VSIX_BYTES) {
    throw new RouteError(500, `Pacote VSIX de ${spec.name} excede o limite permitido.`);
  }

  await fsp.rm(targetPrefix, { recursive: true, force: true }).catch(() => {});
  await extractVsixArchiveToDir(Buffer.from(arrBuf), targetPrefix);

  return path.posix.join(spec.id, spec.vsixEntryRelPath.replace(/^\/+/, ""));
}

const installingByKey = new Map<string, Promise<void>>();

export async function installWorkspaceLsp(
  workspaceId: string,
  rawLspId: string
): Promise<{ servers: LspCapabilitySummary[]; catalog: LspCatalogItem[] }> {
  const lspId = (rawLspId || "").trim().toLowerCase();
  const spec = INSTALLABLE_WORKSPACE_LSP_CATALOG.find((c) => c.id === lspId);
  if (!spec) {
    throw new RouteError(400, `LSP "${rawLspId}" não encontrado no catálogo instalável.`);
  }

  const lockKey = `${workspaceId}:${spec.id}`;
  if (installingByKey.has(lockKey)) {
    await installingByKey.get(lockKey);
    return {
      servers: getLspCapabilitiesSummary(workspaceId),
      catalog: getWorkspaceLspCatalog(workspaceId),
    };
  }

  const runInstall = (async () => {
    const workspaceLspDir = getWorkspaceLspDir(workspaceId);
    const targetPrefix = path.join(workspaceLspDir, spec.id);

    if (spec.installMethod === "container-binary") {
      if (!spec.containerBinary) {
        throw new RouteError(500, `Binário do container não configurado para "${spec.name}".`);
      }
      const existing = readWorkspaceInstalledLspsSync(workspaceId).filter(
        (r) => r.id !== spec.id
      );
      const next: WorkspaceInstalledLspRecord[] = [
        ...existing,
        {
          id: spec.id,
          name: spec.name,
          description: spec.description,
          packageName: spec.containerBinary,
          installMethod: "container-binary",
          languages: spec.languages,
          containerBinary: spec.containerBinary,
          args: spec.args,
          installedAt: Date.now(),
        },
      ];
      await writeWorkspaceInstalledLsps(workspaceId, next);
      return;
    }

    let entryRelPath = "";

    if (spec.installMethod === "openvsx-vsix") {
      try {
        entryRelPath = await installOpenVsxLspPackage(targetPrefix, spec);
      } catch (err: any) {
        await fsp.rm(targetPrefix, { recursive: true, force: true }).catch(() => {});
        if (err instanceof RouteError) throw err;
        throw new RouteError(
          500,
          `Falha ao instalar ${spec.name}: ${err?.message || "erro desconhecido"}`
        );
      }
    } else {
      // installMethod === "npm"
      if (!spec.packageName) {
        throw new RouteError(500, `Pacote npm não configurado para "${spec.name}".`);
      }
      await fsp.mkdir(targetPrefix, { recursive: true });

      const npmBin = resolveNpmBinaryPath();
      const nodeDir = path.dirname(process.execPath);
      const packages = [spec.packageName, ...(spec.extraPackages || [])];

      try {
        await execFileAsync(
          npmBin,
          [
            "install",
            "--prefix",
            targetPrefix,
            "--no-audit",
            "--no-fund",
            "--omit=dev",
            ...packages,
          ],
          {
            cwd: targetPrefix,
            timeout: 180000,
            signal: getShutdownAbortSignal(),
            env: {
              ...process.env,
              PATH: `${nodeDir}${path.delimiter}${process.env.PATH || ""}`,
            },
          }
        );
      } catch (err: any) {
        await fsp.rm(targetPrefix, { recursive: true, force: true }).catch(() => {});
        const details = [err?.stderr, err?.message]
          .filter((s) => typeof s === "string" && s.trim().length > 0)
          .join("\n")
          .slice(0, 300);
        throw new RouteError(
          500,
          `Falha ao instalar ${spec.name} no workspace: ${details || "erro desconhecido"}`
        );
      }

      entryRelPath = resolveInstalledPackageEntry(targetPrefix, spec);
    }

    const fullHostEntry = path.resolve(workspaceLspDir, entryRelPath);
    if (!fs.existsSync(fullHostEntry)) {
      await fsp.rm(targetPrefix, { recursive: true, force: true }).catch(() => {});
      throw new RouteError(
        500,
        `Binário do LSP "${spec.name}" não encontrado após instalação.`
      );
    }

    const existing = readWorkspaceInstalledLspsSync(workspaceId).filter(
      (r) => r.id !== spec.id
    );
    const next: WorkspaceInstalledLspRecord[] = [
      ...existing,
      {
        id: spec.id,
        name: spec.name,
        description: spec.description,
        packageName: spec.packageName,
        installMethod: spec.installMethod,
        languages: spec.languages,
        entryRelPath,
        args: spec.args,
        installedAt: Date.now(),
      },
    ];
    await writeWorkspaceInstalledLsps(workspaceId, next);
  })().finally(() => {
    installingByKey.delete(lockKey);
  });

  installingByKey.set(lockKey, runInstall);
  await runInstall;

  return {
    servers: getLspCapabilitiesSummary(workspaceId),
    catalog: getWorkspaceLspCatalog(workspaceId),
  };
}

export async function uninstallWorkspaceLsp(
  workspaceId: string,
  serviceId: string,
  rawLspId: string
): Promise<{ servers: LspCapabilitySummary[]; catalog: LspCatalogItem[] }> {
  const lspId = (rawLspId || "").trim().toLowerCase();
  if (!/^[a-z0-9_-]{1,60}$/.test(lspId)) {
    throw new RouteError(400, "ID de LSP inválido.");
  }

  // Encerra sessões ativas desse LSP no serviço
  terminateLspProcessesForService(serviceId, lspId);

  const workspaceLspDir = getWorkspaceLspDir(workspaceId);
  const targetDir = path.resolve(workspaceLspDir, lspId);
  if (targetDir.startsWith(path.resolve(workspaceLspDir) + path.sep)) {
    await fsp.rm(targetDir, { recursive: true, force: true }).catch(() => {});
  }

  const remaining = readWorkspaceInstalledLspsSync(workspaceId).filter(
    (r) => r.id !== lspId
  );
  await writeWorkspaceInstalledLsps(workspaceId, remaining);

  return {
    servers: getLspCapabilitiesSummary(workspaceId),
    catalog: getWorkspaceLspCatalog(workspaceId),
  };
}

// ===========================================================
// Validação de contenção de URIs dentro do containerWorkDir
// ===========================================================

function createContainerUriGuard(service: AppServiceFastMeta) {
  const containerRoot = (service.containerWorkDir || DEFAULT_CONTAINER_WORKDIR).replace(
    /\/+$/,
    ""
  );
  const containerRootUri = pathToFileURL(containerRoot).toString().replace(/\/+$/, "");

  function clampContainerUri(uri: string): string {
    if (!uri.startsWith("file://")) return uri;
    try {
      const normalizedPath = path.posix.normalize(fileURLToPath(uri));
      if (
        normalizedPath === containerRoot ||
        normalizedPath.startsWith(containerRoot + "/")
      ) {
        return pathToFileURL(normalizedPath).toString();
      }
      return containerRootUri;
    } catch {
      return containerRootUri;
    }
  }

  function sanitizeIncoming(value: unknown): unknown {
    if (typeof value === "string") {
      if (value.startsWith("file://")) {
        return clampContainerUri(value);
      }
      return value;
    }
    if (Array.isArray(value)) {
      return value.map(sanitizeIncoming);
    }
    if (value && typeof value === "object") {
      const obj = value as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(obj)) {
        const v = obj[key];
        if (key === "rootPath" && typeof v === "string") {
          const norm = path.posix.normalize(v);
          out[key] =
            norm === containerRoot || norm.startsWith(containerRoot + "/")
              ? norm
              : containerRoot;
        } else {
          out[key] = sanitizeIncoming(v);
        }
      }
      return out;
    }
    return value;
  }

  return { sanitizeIncoming };
}

// ===========================================================
// Framing JSON-RPC 2.0 sobre stdio (Content-Length)
// ===========================================================

function writeLspFrame(stream: Duplex, payload: unknown): void {
  if (!stream || stream.destroyed || !stream.writable) return;
  const json = JSON.stringify(payload);
  const byteLen = Buffer.byteLength(json, "utf8");
  const header = `Content-Length: ${byteLen}\r\n\r\n`;
  stream.write(header, "ascii");
  stream.write(json, "utf8");
}

function createLspStdoutParser(onMessage: (msg: unknown) => void): (chunk: Buffer) => void {
  let buffer: Buffer = Buffer.alloc(0);
  const headerDelimiter = Buffer.from("\r\n\r\n", "ascii");

  return (chunk: Buffer) => {
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);

    while (true) {
      const headerEnd = buffer.indexOf(headerDelimiter);
      if (headerEnd === -1) return;

      const headerStr = buffer.subarray(0, headerEnd).toString("ascii");
      const match = /Content-Length:\s*(\d+)/i.exec(headerStr);
      if (!match) {
        buffer = buffer.subarray(headerEnd + 4);
        continue;
      }

      const contentLength = parseInt(match[1], 10);
      const bodyStart = headerEnd + 4;
      const bodyEnd = bodyStart + contentLength;
      if (buffer.length < bodyEnd) return;

      const bodyStr = buffer.subarray(bodyStart, bodyEnd).toString("utf8");
      buffer = buffer.subarray(bodyEnd);

      try {
        const parsed = JSON.parse(bodyStr);
        onMessage(parsed);
      } catch {
        // Ignora frame JSON inválido
      }
    }
  };
}

// ===========================================================
// Bridge WebSocket <-> Processo LSP executando DENTRO do Container da IDE
// ===========================================================

async function bridgeLspInContainer(
  ws: WebSocket,
  service: AppServiceFastMeta,
  cwdContainerPath: string,
  descriptor: LspServerDescriptor
): Promise<void> {
  const uriGuard = createContainerUriGuard(service);
  let closed = false;
  let execStream: Duplex | null = null;
  let localChild: ChildProcess | null = null;
  const pendingOutgoingToLsp: unknown[] = [];

  if (lspActivityListener) {
    lspActivityListener(service.id);
  }

  let sessionHandle: ActiveLspSessionHandle | null = null;
  let missedPongs = 0;
  let keepaliveTimer: NodeJS.Timeout | null = null;

  function cleanup(reason?: string): void {
    if (closed) return;
    closed = true;

    if (sessionHandle) {
      const set = activeSessionsByService.get(service.id);
      if (set) {
        set.delete(sessionHandle);
        if (set.size === 0) activeSessionsByService.delete(service.id);
      }
      if (lspConnectionChangeListener) {
        lspConnectionChangeListener(service.id, getActiveLspSessionCount(service.id));
      }
    }

    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }

    if (execStream) {
      try {
        writeLspFrame(execStream, {
          jsonrpc: "2.0",
          id: 999999,
          method: "shutdown",
          params: null,
        });
        writeLspFrame(execStream, { jsonrpc: "2.0", method: "exit" });
      } catch {
        // ignora
      }
      try {
        execStream.end();
      } catch {
        // ignora
      }
      try {
        execStream.destroy();
      } catch {
        // ignora
      }
      execStream = null;
    }

    if (localChild) {
      const child = localChild;
      localChild = null;
      try {
        child.kill("SIGTERM");
      } catch {
        // ignora
      }
      setTimeout(() => {
        try {
          if (child.exitCode === null) child.kill("SIGKILL");
        } catch {
          // ignora
        }
      }, 800).unref();
    }

    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      try {
        ws.close(1000, reason || "LSP session closed");
      } catch {
        try {
          ws.terminate();
        } catch {
          // ignora
        }
      }
    }
  }

  sessionHandle = {
    serviceId: service.id,
    lspId: descriptor.id,
    ws,
    terminate: (reason?: string) => cleanup(reason),
  };

  let serviceSet = activeSessionsByService.get(service.id);
  if (!serviceSet) {
    serviceSet = new Set();
    activeSessionsByService.set(service.id, serviceSet);
  }
  serviceSet.add(sessionHandle);
  if (lspConnectionChangeListener) {
    lspConnectionChangeListener(service.id, serviceSet.size);
  }

  // Keepalive nativo RFC-6455 (ping/pong do protocolo WebSocket — sem requisições HTTP)
  ws.on("pong", () => {
    missedPongs = 0;
  });
  keepaliveTimer = setInterval(() => {
    if (closed || ws.readyState !== WebSocket.OPEN) return;
    if (missedPongs >= 2) {
      try {
        ws.terminate();
      } catch {
        // ignora
      }
      cleanup("LSP WebSocket sem resposta");
      return;
    }
    missedPongs++;
    try {
      ws.ping();
    } catch {
      // ignora
    }
  }, 30000);
  keepaliveTimer.unref();

  ws.on("close", () => cleanup());
  ws.on("error", () => cleanup());

  ws.on("message", (rawData) => {
    if (lspActivityListener) {
      lspActivityListener(service.id);
    }
    try {
      const text =
        typeof rawData === "string"
          ? rawData
          : Buffer.isBuffer(rawData)
            ? rawData.toString("utf8")
            : Buffer.concat(rawData as Buffer[]).toString("utf8");
      const msg = JSON.parse(text);
      const sanitized = uriGuard.sanitizeIncoming(msg);
      if (execStream && !closed) {
        writeLspFrame(execStream, sanitized);
      } else if (!closed) {
        pendingOutgoingToLsp.push(sanitized);
      }
    } catch {
      // ignora payload malformado
    }
  });

  try {
    const parseStdout = createLspStdoutParser((msg) => {
      if (lspActivityListener) {
        lspActivityListener(service.id);
      }
      if (ws.readyState !== WebSocket.OPEN) return;
      try {
        ws.send(JSON.stringify(msg));
      } catch {
        // ignora erro de envio em socket fechando
      }
    });

    if (process.env.IDE_RUNNING_IN_CONTAINER === "1") {
      // Já estamos dentro do container único da IDE: inicia o LSP diretamente como processo filho local
      const [bin, ...args] = descriptor.containerCmd;
      const child = spawn(bin, args, {
        cwd: fs.existsSync(cwdContainerPath) ? cwdContainerPath : service.workDir,
        env: { ...process.env, NO_COLOR: "1" },
        stdio: ["pipe", "pipe", "pipe"],
      });

      if (closed) {
        try {
          child.kill("SIGTERM");
        } catch {
          // ignora
        }
        return;
      }

      localChild = child;
      execStream = child.stdin as unknown as Duplex;

      child.stdout.on("data", (chunk: Buffer) => {
        parseStdout(chunk);
      });
      child.stderr.on("data", () => {});
      child.on("exit", () => {
        cleanup("LSP process exited");
      });
      child.on("error", () => {
        cleanup("LSP process error");
      });

      while (pendingOutgoingToLsp.length > 0 && !closed && execStream) {
        const nextMsg = pendingOutgoingToLsp.shift();
        writeLspFrame(execStream, nextMsg);
      }
      return;
    }

    if (!ideContainerEnsurer) {
      throw new Error("Gerenciador de container da IDE não inicializado.");
    }

    const containerInfo = await ideContainerEnsurer(service.id);
    if (closed) return;

    const container = docker.getContainer(containerInfo.containerName);

    const exec = await container.exec({
      Cmd: descriptor.containerCmd,
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      Tty: false,
      WorkingDir: cwdContainerPath,
      Env: ["NO_COLOR=1"],
    });

    if (closed) return;

    const stream: Duplex = await exec.start({
      hijack: true,
      stdin: true,
      Tty: false,
    });

    if (closed) {
      try {
        stream.destroy();
      } catch {
        // ignora
      }
      return;
    }

    execStream = stream;

    const stdoutPass = new PassThrough();
    const stderrPass = new PassThrough();
    docker.modem.demuxStream(stream, stdoutPass, stderrPass);

    stdoutPass.on("data", (chunk: Buffer) => {
      parseStdout(chunk);
    });

    stderrPass.on("data", () => {});

    stream.on("end", () => {
      cleanup("Container LSP process exited");
    });

    stream.on("error", () => {
      cleanup("Container LSP stream error");
    });

    while (pendingOutgoingToLsp.length > 0 && !closed && execStream) {
      const nextMsg = pendingOutgoingToLsp.shift();
      writeLspFrame(execStream, nextMsg);
    }
  } catch (err: any) {
    cleanup(
      err?.message
        ? String(err.message).slice(0, 120)
        : "Falha ao iniciar LSP no container"
    );
  }
}

// ===========================================================
// Integração do WebSocket Server no servidor HTTPS Express
// ===========================================================

const LSP_WS_PATH_REGEX = /^\/ws\/ide\/([^/]+)\/lsp$/i;

function rejectUpgrade(socket: Duplex, statusLine: string): void {
  try {
    socket.write(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\n\r\n`);
  } catch {
    // ignora
  }
  socket.destroy();
}

export function attachLspWebSocketServer(
  server: http.Server | https.Server,
  sessionMiddleware: RequestHandler
): void {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url || "/", "https://localhost");
    } catch {
      return;
    }

    const match = LSP_WS_PATH_REGEX.exec(parsedUrl.pathname);
    if (!match) {
      return;
    }

    let rawServiceId: string;
    try {
      rawServiceId = decodeURIComponent(match[1]);
    } catch {
      rejectUpgrade(socket, "400 Bad Request");
      return;
    }

    const language = parsedUrl.searchParams.get("language") || "";
    const queryPath = parsedUrl.searchParams.get("path") || undefined;

    const dummyRes = {
      getHeader: () => undefined,
      setHeader: () => dummyRes,
      removeHeader: () => undefined,
      end: () => undefined,
      writeHead: () => dummyRes,
    } as any;

    sessionMiddleware(req as any, dummyRes, () => {
      const sess = (req as any).session;
      if (!sess || sess.authenticated !== true || !sess.user) {
        rejectUpgrade(socket, "401 Unauthorized");
        return;
      }

      const originCheck = validateWebSocketOrigin(req, {
        trustForwardedHost: process.env.IDE_RUNNING_IN_CONTAINER === "1",
      });
      if (!originCheck.ok) {
        rejectUpgrade(socket, "403 Forbidden");
        return;
      }

      let service: AppServiceFastMeta;
      let cwdContainerPath: string;
      try {
        service = findAppServiceFastMetaByServiceId(rawServiceId);
        const resolved = resolveSafeServicePath(service, queryPath);
        cwdContainerPath = resolved.displayPath;
      } catch {
        rejectUpgrade(socket, "404 Not Found");
        return;
      }

      const descriptor = findLspServerForLanguage(language, service.workspaceId);
      if (!descriptor) {
        rejectUpgrade(socket, "404 Not Found");
        return;
      }

      wss.handleUpgrade(req, socket, head, (ws) => {
        void bridgeLspInContainer(ws, service, cwdContainerPath, descriptor);
      });
    });
  });

  const shutdownAll = () => {
    for (const sid of Array.from(activeSessionsByService.keys())) {
      terminateLspProcessesForService(sid);
    }
    for (const client of wss.clients) {
      try {
        client.terminate();
      } catch {
        // ignora
      }
    }
    try {
      wss.close();
    } catch {
      // ignora
    }
  };

  server.on("close", shutdownAll);
  registerShutdownHook(shutdownAll);
}
