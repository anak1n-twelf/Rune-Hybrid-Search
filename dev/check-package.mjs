#!/usr/bin/env node
// Checks the root package.json that lets `opencode plugin add` install Hybrid Search:
// name and version match plugin.toml, both export targets exist, ./gui-experimental
// points at plugin.toml, and the tight files list covers every runtime file.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const errors = [];
const fail = (message) => errors.push(message);
const pluginDir = join(root, "hybrid-search");

let pkg;
try {
  pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
} catch (err) {
  console.error("check-package: cannot read package.json: " + err.message);
  process.exit(1);
}

const toml = readFileSync(join(pluginDir, "plugin.toml"), "utf8");
const tomlVersion = (/^version\s*=\s*"([^"]+)"/m.exec(toml) || [])[1];
const tomlId = (/^id\s*=\s*"([^"]+)"/m.exec(toml) || [])[1];

if (pkg.name !== "rune-hybrid-search") fail("package.json name must be rune-hybrid-search (lowercase repo name)");
if (!tomlVersion) fail("plugin.toml has no version");
if (pkg.version !== tomlVersion) fail("package.json version " + pkg.version + " differs from plugin.toml " + tomlVersion);
if (pkg.license !== "MIT") fail("package.json license must be MIT");
if (!pkg.repository || typeof pkg.repository.url !== "string" || !pkg.repository.url.includes("Rune-Hybrid-Search")) {
  fail("package.json repository must point at anak1n-twelf/Rune-Hybrid-Search");
}
if (pkg.type === "module") fail("root package.json must not set type module: the GUI files are CommonJS");
if (typeof pkg.description !== "string" || pkg.description.length === 0) fail("package.json description is missing");

const exportsField = pkg.exports || {};
const gui = exportsField["./gui-experimental"];
if (typeof gui !== "string" || gui.length === 0) {
  fail("exports[\"./gui-experimental\"] is missing");
} else {
  if (basename(gui) !== "plugin.toml") fail("exports[\"./gui-experimental\"] must point at plugin.toml, got " + gui);
  if (!existsSync(resolve(root, gui))) fail("exports[\"./gui-experimental\"] target is missing: " + gui);
}
const server = exportsField["."];
if (typeof server !== "string" || server.length === 0) {
  fail("exports[\".\"] is missing (this plugin ships a server part)");
} else {
  if (!existsSync(resolve(root, server))) fail("exports[\".\"] target is missing: " + server);
  if (!pkg.dependencies || !pkg.dependencies["@opencode/plugin"]) {
    fail("server part imports @opencode/plugin, so package.json must depend on it");
  }
}

const serverIndex = existsSync(resolve(root, server || "")) ? readFileSync(resolve(root, server), "utf8") : "";
if (tomlId && serverIndex && !serverIndex.includes('id: "' + tomlId + '"')) {
  fail("server part id in " + server + " does not match plugin.toml id " + tomlId);
}

const nested = JSON.parse(readFileSync(join(pluginDir, "server", "package.json"), "utf8"));
if (nested.type !== "module") fail("hybrid-search/server/package.json must keep type module for the server part");

const files = pkg.files;
if (!Array.isArray(files) || files.length === 0) {
  fail("package.json has no files list");
} else {
  for (const entry of files) {
    if (typeof entry !== "string" || entry.length === 0) {
      fail("files contains an empty or non-string entry");
      continue;
    }
    const target = resolve(root, entry);
    if (!existsSync(target)) fail("files entry does not exist: " + entry);
  }
}

const runtime = [
  "plugin.toml",
  "init.js",
  "lib/files.js",
  "lib/model.js",
  "lib/settings.js",
  "locales/en.json",
  "locales/es.json",
  "server/index.ts",
  "server/core.js",
  "server/package.json",
  "LICENSE",
  "PRIVACY.md",
  "THIRD_PARTY_NOTICES.md",
];
const walk = (dir) => {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
};
for (const full of walk(join(pluginDir, "icons"))) runtime.push("icons/" + relative(join(pluginDir, "icons"), full).split("\\").join("/"));

const covered = (entry, rel) => {
  if (entry === rel) return true;
  if (entry.endsWith("/")) return rel.startsWith(entry);
  if (!entry.includes("*")) return false;
  const pattern = "^" + entry.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, ".*").replace(/\*/g, "[^/]*") + "$";
  return new RegExp(pattern).test(rel);
};
if (Array.isArray(files)) {
  for (const rel of runtime) {
    if (!existsSync(join(pluginDir, rel))) {
      fail("runtime file is missing from hybrid-search/: " + rel);
      continue;
    }
    if (!files.some((entry) => typeof entry === "string" && covered(entry, "hybrid-search/" + rel))) {
      fail("runtime file not covered by package.json files: hybrid-search/" + rel);
    }
  }
}

if (errors.length > 0) {
  for (const message of errors) console.error("check-package: " + message);
  process.exit(1);
}
console.log("check-package: OK (" + pkg.name + " " + pkg.version + ", exports ., ./gui-experimental)");
