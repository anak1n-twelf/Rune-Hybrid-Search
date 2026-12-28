"use strict";
// tools/install.ps1 (Windows) and tools/install.sh, run for real on throwaway folders.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const root = path.join(__dirname, "..");
const shell = process.env.HS_TEST_SH || "sh";
const windows = process.platform === "win32" && !process.env.HS_TEST_SH;
const dirs = [];
test.after(() => dirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

function fresh() {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "hybrid-search-install-")));
  dirs.push(base);
  const at = (...parts) => path.join(base, ...parts);
  fs.mkdirSync(at("source"));
  for (const name of ["plugin.toml", "init.js", "lib", "locales", "server", "tools"]) {
    fs.cpSync(path.join(root, name), at("source", name), { recursive: true });
  }
  return { base, at, source: at("source"), plugins: at("rune", "plugins"), server: at("home", "server") };
}

function install(f, plugins = f.plugins) {
  const env = { ...process.env, USERPROFILE: f.at("home"), HOME: f.at("home"), HYBRID_SEARCH_SERVER_DIR: f.server };
  const script = (name) => path.join(f.source, "tools", name);
  return windows
    ? spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script("install.ps1"),
        "-Source", f.source, "-PluginsDir", plugins, "-ServerDir", f.server], { env, encoding: "utf8" })
    : spawnSync(shell, [script("install.sh"), plugins, f.source], { env, encoding: "utf8" });
}

function old(f) {
  fs.mkdirSync(path.join(f.plugins, "hybrid-search"), { recursive: true });
  fs.mkdirSync(f.server, { recursive: true });
  fs.writeFileSync(path.join(f.plugins, "hybrid-search", "plugin.toml"), "old");
  fs.writeFileSync(path.join(f.plugins, "hybrid-search", "removed.js"), "old");
  fs.writeFileSync(path.join(f.server, "core.js"), "old");
  fs.writeFileSync(path.join(f.server, "mine.txt"), "mine");
}

const read = (...parts) => fs.readFileSync(path.join(...parts), "utf8");

test("installs, and replaces an older version leaving nothing behind", () => {
  const f = fresh();
  for (const prepare of [() => {}, () => { fs.rmSync(f.at("rune"), { recursive: true }); fs.rmSync(f.server, { recursive: true }); old(f); }]) {
    prepare();
    const run = install(f);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(read(f.plugins, "hybrid-search", "lib", "files.js"), read(f.source, "lib", "files.js"));
    assert.equal(read(f.server, "core.js"), read(f.source, "server", "core.js"));
    assert.equal(fs.existsSync(path.join(f.plugins, "hybrid-search", "removed.js")), false);
    assert.deepEqual(fs.readdirSync(f.at("rune")), ["plugins"]);
    assert.deepEqual(fs.readdirSync(f.plugins), ["hybrid-search"]);
  }
  assert.deepEqual(fs.readdirSync(f.server).sort(), ["core.js", "index.ts", "mine.txt", "package.json"]);
});

test("an install that fails half-way leaves the previous version as it was", () => {
  const f = fresh();
  old(f);
  // A folder where a server file goes: the last step cannot work.
  fs.mkdirSync(path.join(f.server, "package.json.d"));
  if (windows) {
    // Held open without sharing, so it cannot be renamed.
    const held = path.join(f.server, "core.js");
    const lock = "$s = [IO.File]::Open($env:HS_HELD, 'Open', 'Read', 'None'); & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass " +
      "-File $env:HS_SCRIPT -Source $env:HS_SOURCE -PluginsDir $env:HS_PLUGINS -ServerDir $env:HS_SERVER; $code = $LASTEXITCODE; $s.Close(); exit $code";
    const run = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", lock], {
      encoding: "utf8",
      env: { ...process.env, USERPROFILE: f.at("home"), HS_HELD: held, HS_SCRIPT: path.join(f.source, "tools", "install.ps1"),
        HS_SOURCE: f.source, HS_PLUGINS: f.plugins, HS_SERVER: f.server },
    });
    assert.notEqual(run.status, 0);
  } else {
    fs.rmSync(path.join(f.source, "server", "package.json"));
    assert.notEqual(install(f).status, 0);
  }
  assert.equal(read(f.plugins, "hybrid-search", "plugin.toml"), "old");
  assert.equal(read(f.plugins, "hybrid-search", "removed.js"), "old");
  assert.equal(read(f.server, "core.js"), "old");
  assert.deepEqual(fs.readdirSync(f.at("rune")), ["plugins"]);
  assert.deepEqual(fs.readdirSync(f.server).sort(), ["core.js", "mine.txt", "package.json.d"]);
});

test("never replaces the folder it installs from, even through a link above it", (t) => {
  const f = fresh();
  fs.renameSync(f.source, f.at("hybrid-search"));
  f.source = f.at("hybrid-search");
  try {
    fs.symlinkSync(f.base, f.at("..", path.basename(f.base) + "-link"), "junction");
  } catch (err) {
    return t.skip("links cannot be made here");
  }
  const link = f.at("..", path.basename(f.base) + "-link");
  try {
    const run = install(f, link);
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /separate\s+checkout/);
    assert.ok(fs.existsSync(path.join(f.source, "init.js")));
  } finally {
    fs.rmSync(link, { force: true, recursive: false });
  }
});

test("refuses to install next to an active package entry, ignores commented and unrelated entries", () => {
  const configOf = (f) => path.join(f.at("home"), ".config", "opencode", "opencode.jsonc");
  const writeConfig = (f, text) => {
    fs.mkdirSync(path.dirname(configOf(f)), { recursive: true });
    fs.writeFileSync(configOf(f), text);
  };

  const active = fresh();
  writeConfig(active, '{\n  // a comment\n  "plugins": ["git+https://github.com/anak1n-twelf/Rune-Hybrid-Search.git#main"]\n}\n');
  let run = install(active);
  assert.notEqual(run.status, 0);
  assert.match(run.stderr + run.stdout, /installed as a package/i);
  assert.equal(fs.existsSync(path.join(active.plugins, "hybrid-search")), false);
  assert.equal(fs.existsSync(active.server), false);

  const singular = fresh();
  writeConfig(singular, '{\n  "plugin": ["github:anak1n-twelf/Rune-Hybrid-Search#main"]\n}\n');
  run = install(singular);
  assert.notEqual(run.status, 0);
  assert.match(run.stderr + run.stdout, /installed as a package/i);

  const commented = fresh();
  writeConfig(commented, '{\n  // "plugins": ["github:anak1n-twelf/Rune-Hybrid-Search#main"],\n  /* "plugins": ["rune-hybrid-search"] */\n  "plugins": ["some-other-plugin"]\n}\n');
  run = install(commented);
  assert.equal(run.status, 0, run.stderr);
  assert.ok(fs.existsSync(path.join(commented.plugins, "hybrid-search", "plugin.toml")));
  assert.ok(fs.existsSync(path.join(commented.server, "index.ts")));

  const none = fresh();
  writeConfig(none, '{\n  "plugins": ["some-other-plugin"]\n}\n');
  run = install(none);
  assert.equal(run.status, 0, run.stderr);
  assert.ok(fs.existsSync(path.join(none.plugins, "hybrid-search", "plugin.toml")));
});
