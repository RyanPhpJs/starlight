import crypto from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import * as esbuild from "esbuild";
import { sassPlugin } from "esbuild-sass-plugin"

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

const assetsDir = path.join(rootDir, "public", "assets");
const entryFile = path.join(rootDir, "src", "client", "main.tsx");
const cssSrcFile = path.join(rootDir, "src", "client", "styles", "panel.css");
const manifestFile = path.join(assetsDir, "manifest.json");

function contentHash8(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex").slice(0, 8);
}

// Limpa assets anteriores para evitar acúmulo de hashes antigos
fs.rmSync(assetsDir, { recursive: true, force: true });
fs.mkdirSync(assetsDir, { recursive: true });

const result = await esbuild.build({
  entryPoints: [entryFile],
  bundle: true,
  write: false,
  format: "iife",
  platform: "browser",
  target: ["chrome80", "es2018"],
  jsx: "automatic",
  minify: true,
  sourcemap: false,
  define: {
    "process.env.NODE_ENV": '"production"',
  },
  plugins: [
    sassPlugin({
      type: 'style'
    })
  ]
});

if (!result.outputFiles || result.outputFiles.length === 0) {
  throw new Error("[build:client] Nenhum arquivo JS foi gerado pelo esbuild.");
}

const jsBuffer = Buffer.from(result.outputFiles[0].contents);
const jsHash = contentHash8(jsBuffer);
const jsFilename = `app.${jsHash}.js`;
fs.writeFileSync(path.join(assetsDir, jsFilename), jsBuffer);

const cssBuffer = fs.readFileSync(cssSrcFile);
const cssHash = contentHash8(cssBuffer);
const cssFilename = `panel.${cssHash}.css`;
fs.writeFileSync(path.join(assetsDir, cssFilename), cssBuffer);

const manifest = {
  "app.js": `/assets/${jsFilename}`,
  "panel.css": `/assets/${cssFilename}`,
};

fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2) + "\n", "utf-8");

console.log(
  `[build:client] Assets gerados em public/assets/: ${jsFilename}, ${cssFilename}`
);
