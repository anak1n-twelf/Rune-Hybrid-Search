"use strict";
// The real PowerShell (Windows) or sh (elsewhere) scripts of lib/files.js, run against a throwaway folder.
// The host's Process service is replaced by a child process with the same contract; the keys are made up.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const filesLib = require("../lib/files.js");

const windows = process.platform === "win32" && !process.env.HS_TEST_SH;
const KEY_NAMES = ["BRAVE_SEARCH_API_KEY", "FIRECRAWL_API_KEY", "JINA_API_KEY", "TINYFISH_API_KEY", "TAVILY_API_KEY"];
const dirs = [];

function runAsync(spec) {
  return new Promise((resolve) => {
    const env = { ...process.env, ...spec.env };
    for (const name of KEY_NAMES) delete env[name];
    const program = spec.program === "sh" && process.env.HS_TEST_SH ? process.env.HS_TEST_SH : spec.program;
    const child = spawn(program, spec.args, { env, windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (err) => resolve({ ok: false, stdout, stderr, error: String(err) }));
    child.on("close", (code) => resolve({ ok: code === 0, code, stdout, stderr }));
    child.stdin.end(spec.stdin ?? "");
  });
}

function fresh() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hybrid-search-files-"));
  dirs.push(dir);
  const calls = [];
  const files = filesLib.create({
    platform: windows ? "win32" : "linux",
    dir,
    process: { RunAsync: (spec) => (calls.push(spec), runAsync(spec)) },
  });
  return { dir, files, calls, at: (name) => path.join(dir, name) };
}

const leftovers = (dir) => fs.readdirSync(dir).filter((name) => name.includes(".tmp"));
const json = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

test.after(() => dirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

test("readAll: an empty folder is 'missing', not an error, and nothing is created", async () => {
  const { dir, files, calls } = fresh();
  const all = await files.readAll();
  assert.equal(calls.length, 1, "one process for everything");
  assert.equal(all.config.state, "missing");
  assert.equal(all.config.value.mode, "hybrid");
  assert.deepEqual([all.last.state, all.retry.state, all.secretsState], ["missing", "missing", "missing"]);
  // Windows reports a key set in the user's own environment as env, so only a file key would be a leak.
  assert.deepEqual(Object.keys(all.keys), KEY_NAMES);
  for (const name of KEY_NAMES) assert.ok(["env", "none"].includes(all.keys[name]), name + ": " + all.keys[name]);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("readAll: files of 0.3.0 load; one damaged file does not hide the others", async () => {
  const { files, at } = fresh();
  fs.writeFileSync(at("config.json"), "\uFEFF" + JSON.stringify({ version: 1, mode: "single", single: "tavily" }));
  fs.writeFileSync(at("last.json"), JSON.stringify({ at: 5, mode: "single", ms: 7 }, null, 2) + "\n");
  fs.writeFileSync(at("secrets.json"), JSON.stringify({ JINA_API_KEY: "jina-made-up", TAVILY_API_KEY: "" }));
  let all = await files.readAll();
  assert.equal(all.config.state, "ok");
  assert.equal(all.config.value.single, "tavily");
  assert.equal(all.last.value.ms, 7);
  assert.ok(["file", "env"].includes(all.keys.JINA_API_KEY), "file key detected: " + all.keys.JINA_API_KEY);
  assert.ok(["none", "env"].includes(all.keys.TAVILY_API_KEY), "empty key is not a key: " + all.keys.TAVILY_API_KEY);
  assert.ok(!JSON.stringify(all).includes("made-up"), "no key value ever comes back");

  fs.writeFileSync(at("config.json"), '{"mode": "single", ');
  all = await files.readAll();
  assert.equal(all.config.state, "invalid");
  assert.equal(all.config.value, null);
  assert.equal(all.last.value.ms, 7);
  assert.ok(["file", "env"].includes(all.keys.JINA_API_KEY));
  await assert.rejects(files.readConfig(), (err) => err.reason === "invalid");
});

test("writeConfig replaces the file and leaves no temporary one", async () => {
  const { dir, files, at } = fresh();
  await files.writeConfig({ mode: "fallback" });
  await files.writeConfig({ mode: "single", single: "exa" });
  assert.equal(json(at("config.json")).mode, "single");
  assert.equal((await files.readConfig()).mode, "single");
  assert.deepEqual(leftovers(dir), []);
});

test("a write that cannot finish is reported, and leaves no temporary file", async () => {
  const { dir, files, at } = fresh();
  // A folder where the file should go: neither the swap nor a rename over it can work.
  for (const name of ["config.json", "secrets.json"]) {
    fs.mkdirSync(at(name));
    fs.writeFileSync(path.join(at(name), "inside"), "x");
  }
  // sh moves a file into an existing folder instead of failing, so only the key counts there.
  if (windows) await assert.rejects(files.writeConfig({ mode: "fallback" }));
  await assert.rejects(files.saveKey("JINA_API_KEY", "made-up"));
  assert.deepEqual(leftovers(dir), []);
});

test("saveKey and deleteKey keep every other key, with user-only permissions", async () => {
  const { dir, files, at } = fresh();
  fs.writeFileSync(at("secrets.json"), JSON.stringify({ FIRECRAWL_API_KEY: "fc-made-up", other: { a: { b: { c: 1 } } } }));
  fs.writeFileSync(at("secrets.json.tmp"), "left by 0.3.0");
  await files.saveKey("JINA_API_KEY", "  jina-made-up \n");
  assert.deepEqual(json(at("secrets.json")), {
    FIRECRAWL_API_KEY: "fc-made-up",
    other: { a: { b: { c: 1 } } },
    JINA_API_KEY: "jina-made-up",
  });
  await files.deleteKey("FIRECRAWL_API_KEY");
  assert.equal(json(at("secrets.json")).FIRECRAWL_API_KEY, undefined);
  assert.equal(json(at("secrets.json")).JINA_API_KEY, "jina-made-up");
  await files.deleteKey("BRAVE_SEARCH_API_KEY");
  assert.deepEqual(leftovers(dir), []);
  if (windows) {
    const script = "$a = [System.IO.File]::GetAccessControl($env:HS_FILE); $a.AreAccessRulesProtected; @($a.Access).Count; " +
      "@($a.Access)[0].IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value -eq [Security.Principal.WindowsIdentity]::GetCurrent().User.Value";
    const acl = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      env: { ...process.env, HS_FILE: at("secrets.json") },
      encoding: "utf8",
    });
    assert.deepEqual(acl.stdout.trim().split(/\s+/), ["True", "1", "True"], acl.stderr);
  } else if (process.platform !== "win32") {
    assert.equal(fs.statSync(at("secrets.json")).mode & 0o777, 0o600);
  }
});

test("the first key creates the folder and the file", async () => {
  const { dir, files } = fresh();
  const nested = path.join(dir, "new folder");
  const inner = filesLib.create({ platform: windows ? "win32" : "linux", dir: nested, process: { RunAsync: runAsync } });
  await inner.deleteKey("JINA_API_KEY");
  assert.equal(fs.existsSync(path.join(nested, "secrets.json")), false);
  await inner.saveKey("JINA_API_KEY", "jina-made-up");
  assert.deepEqual(json(path.join(nested, "secrets.json")), { JINA_API_KEY: "jina-made-up" });
  assert.equal(typeof files.readAll, "function");
});

test("a damaged secrets.json is left exactly as it was, and the error names no content", async () => {
  for (const content of ['{"BRAVE_SEARCH_API_KEY": "brave-made-up", ', '["brave-made-up"]']) {
    const { files, at } = fresh();
    fs.writeFileSync(at("secrets.json"), content);
    for (const change of [() => files.saveKey("JINA_API_KEY", "jina-made-up"), () => files.deleteKey("JINA_API_KEY")]) {
      await assert.rejects(change(), (err) => {
        assert.equal(err.reason, "secrets");
        assert.ok(!err.message.includes("made-up"), err.message);
        return true;
      });
      assert.equal(fs.readFileSync(at("secrets.json"), "utf8"), content);
    }
    if (windows) assert.equal((await files.readAll()).secretsState, "invalid");
  }
});