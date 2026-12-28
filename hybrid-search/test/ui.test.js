"use strict";

// Node-only checks for the Hybrid Search Rune plugin: no Rune, no network,
// no real home directory and no real key.
// Run with: node build/hybrid-search/test/ui.test.js
//
// @opencode/plugin and @opencode/ui are stubbed through Module._load, the
// Server service and the Process service are fakes that record every call,
// and the fake ctx records AddSettingsPage. The I18n stub reads the real
// locales/en.json, so a missing key fails a check.

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const Module = require("node:module");

const SECRET = "TEST-SECRET-999"; // placeholder only, never a real key
const locale = require("../locales/en.json");
const esLocale = require("../locales/es.json");
const KEY_NAMES = [
  "BRAVE_SEARCH_API_KEY",
  "FIRECRAWL_API_KEY",
  "JINA_API_KEY",
  "TINYFISH_API_KEY",
  "TAVILY_API_KEY",
];

// ---------------------------------------------------------------------------------------------------------------
// Stubs

function node(type, props, children) {
  let kids = children || [];
  if (!Array.isArray(kids)) {
    kids = [kids];
  }
  return { type: type, props: props || {}, children: kids };
}

const ui = {
  col: (props, children) => node("col", props, children),
  row: (props, children) => node("row", props, children),
  box: (props, children) => node("box", props, children),
  text: (content, props) => node("text", props, [content]),
  field: (props) => node("field", props),
  button: (props) => node("button", props),
  switch: (props) => node("switch", props),
  select: (props) => node("select", props),
  iconButton: (props) => node("iconButton", props),
  icon: (name, props) => node("icon", props),
  badge: (props) => node("badge", props),
  divider: () => node("divider"),
  settingsList: (props, children) => node("settingsList", props, children),
  settingsRow: (props, control) => node("settingsRow", props, control),
};

const pluginStub = { defineWindow: (fn) => fn };
const load = Module._load;
Module._load = function (request) {
  if (request === "@opencode/plugin") {
    return pluginStub;
  }
  if (request === "@opencode/ui") {
    return ui;
  }
  return load.apply(this, arguments);
};

const i18n = {
  Locale: () => ({ id: "en", tag: "en-US" }),
  Date: (ms, style) => style + ":" + ms,
  T(key, args) {
    const value = locale[key];
    if (typeof value !== "string") {
      throw new Error("missing locale key " + JSON.stringify(key));
    }
    if (!args) {
      return value;
    }
    return value.replace(/\{\{(\w+)\}\}/g, (whole, name) =>
      args[name] !== undefined ? String(args[name]) : whole,
    );
  },
};

// Every render rebuilds, so a tree always shows the current state; settings.test.js covers the memo.
const view = { dark: false, Memo: (key, version, build) => build() };

function makeHostSignal() {
  const listeners = [];
  return {
    Connect(callback) {
      const entry = { callback: callback, connected: true };
      listeners.push(entry);
      return {
        get Connected() {
          return entry.connected;
        },
        Disconnect() {
          entry.connected = false;
        },
      };
    },
    Fire(...args) {
      for (const entry of listeners.slice()) {
        if (entry.connected) {
          entry.callback(...args);
        }
      }
    },
  };
}

function makeCtx(options) {
  const opts = options || {};
  const pages = [];
  const editors = [];
  const menus = [];
  const layoutOpens = [];
  const serverCalls = [];
  const processCalls = [];
  const fileKeys = new Map(Object.entries(opts.fileKeys || {}));
  const envKeys = new Set(opts.envKeys || []);
  let lastObj = opts.last || null;
  let configText = typeof opts.configText === "string" ? opts.configText : "";

  let version = 0;
  const signal = {
    Fire() {
      version += 1;
    },
    Version() {
      return version;
    },
  };
  const routeChanged = makeHostSignal();
  const visibilityChanged = makeHostSignal();
  const serverConnected = makeHostSignal();
  let currentRoute = opts.route || { kind: "settings", settingsPage: "hybrid-search" };

  const layout = {
    OpenSettings(pageId) {
      if (opts.layoutOpenThrows === true) {
        throw new Error("layout rejected the page id");
      }
      layoutOpens.push(pageId);
    },
  };

  const server = {
    calls: serverCalls,
    Connected: serverConnected,
    RequestAsync: async (method, path, body) => {
      serverCalls.push({ method: method, path: path, body: body });
      if (method === "GET" && path === "/api/websearch/provider") {
        return {
          ok: true,
          status: 200,
          json: {
            data: [
              { id: "hybrid", name: "Hybrid Search" },
              { id: "brave", name: "Brave Search" },
              { id: "exa" },
              { id: "parallel", name: "Parallel" },
            ],
          },
        };
      }
      if (method === "POST" && path === "/api/websearch") {
        lastObj = {
          at: 1765630000000,
          mode: "hybrid",
          query_chars: 13,
          ms: 123,
          search: { used: "brave", tried: [{ id: "brave", ok: true, ms: 100, count: 1 }] },
          extract: [{ id: "jina", ok: 1, fail: 0 }],
          results: 1,
          error: null,
        };
        return {
          ok: true,
          status: 200,
          json: { results: [{ title: "Example Title", url: "https://example.invalid/" }] },
        };
      }
      return { ok: false, status: 404, json: {} };
    },
  };

  const proc = {
    calls: processCalls,
    RunAsync: async (req) => {
      processCalls.push(req);
      const script = ((req && req.args) || []).join(" ");
      const env = (req && req.env) || {};
      if (typeof env.HS_JSON === "string") {
        configText = env.HS_JSON;
        return { ok: true, code: 0, stdout: "", stderr: "" };
      }
      if (typeof req.stdin === "string" && typeof env.HS_NAME === "string") {
        fileKeys.set(env.HS_NAME, req.stdin);
        return { ok: true, code: 0, stdout: "", stderr: "" };
      }
      if (typeof env.HS_NAME === "string" && script.includes("secrets.json")) {
        fileKeys.delete(env.HS_NAME);
        return { ok: true, code: 0, stdout: "", stderr: "" };
      }
      let stdout = "";
      const emit = (name, state, text) => {
        stdout += "<<HS:" + name + ":" + state + ">>\n" + text + "\n";
      };
      if (script.includes("'config.json'")) {
        emit("config", configText === "" ? "missing" : "ok", configText);
      }
      if (script.includes("'last.json'")) {
        emit("last", lastObj ? "ok" : "missing", lastObj ? JSON.stringify(lastObj) : "");
      }
      if (script.includes("'retry.json'")) {
        emit("retry", "missing", "");
      }
      if (script.includes("'secrets.json'")) {
        const out = {};
        for (const name of KEY_NAMES) {
          out[name] = envKeys.has(name) ? "env" : fileKeys.has(name) ? "file" : "none";
        }
        emit("keys", fileKeys.size > 0 ? "ok" : "missing", JSON.stringify(out));
      }
      return { ok: true, code: 0, stdout: stdout, stderr: "" };
    },
  };

  const app = {
    Route: () => currentRoute,
    RouteChanged: routeChanged,
    VisibilityChanged: visibilityChanged,
  };

  const ctx = {
    contract: "1.22",
    platform: "win32",
    AddSettingsPage: (spec) => {
      pages.push(spec);
    },
    AddMenuItem: (spec) => {
      if (opts.addMenuItemThrows === true) {
        throw new Error("menu rejected the item");
      }
      menus.push(spec);
    },
    CreateEditor: () => {
      const editor = {
        text: "",
        Text() {
          return editor.text;
        },
        SetText(value) {
          editor.text = typeof value === "string" ? value : "";
        },
      };
      editors.push(editor);
      return editor;
    },
    CreateSignal: () => signal,
    GetService: (name) => {
      if (name === "Server") {
        return server;
      }
      if (name === "Process") {
        return proc;
      }
      if (name === "I18n") {
        return i18n;
      }
      if (name === "App" && opts.rejectApp !== true) {
        return app;
      }
      if (name === "Layout" && opts.rejectLayout !== true) {
        return layout;
      }
      throw new Error("no service " + name);
    },
  };
  return {
    ctx: ctx,
    pages: pages,
    editors: editors,
    menus: menus,
    layoutOpens: layoutOpens,
    server: server,
    serverCalls: serverCalls,
    proc: proc,
    processCalls: processCalls,
    fileKeys: fileKeys,
    envKeys: envKeys,
    signal: signal,
    signals: {
      routeChanged: routeChanged,
      visibilityChanged: visibilityChanged,
      serverConnected: serverConnected,
    },
    setRoute: (route) => {
      currentRoute = route;
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Tree helpers

function walk(root, visit) {
  if (!root || typeof root !== "object") {
    return;
  }
  visit(root);
  for (const child of root.children || []) {
    walk(child, visit);
  }
}

function collect(root, type) {
  const found = [];
  walk(root, (n) => {
    if (n.type === type) {
      found.push(n);
    }
  });
  return found;
}

function texts(root) {
  const all = [];
  walk(root, (n) => {
    if (n.type === "text") {
      all.push(String(n.children[0]));
    }
  });
  return all;
}

function propStrings(root) {
  const all = [];
  walk(root, (n) => {
    for (const value of Object.values(n.props || {})) {
      if (typeof value === "string") {
        all.push(value);
      }
    }
  });
  return all;
}

function byKey(root, type, key) {
  for (const n of collect(root, type)) {
    if (n.props.key === key) {
      return n;
    }
  }
  return undefined;
}

// task.spawn is absent here, so spawn uses Promise.resolve; drain a few turns.
async function tick() {
  for (let i = 0; i < 8; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Tests

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log("ok   " + name);
  } catch (error) {
    failed += 1;
    console.log("FAIL " + name + "\n     " + (error && error.message ? error.message : String(error)));
  }
}

async function main() {
  console.log("ui: lib/model.js, lib/files.js, lib/settings.js and init.js with fakes\n");

  const model = require("../lib/model");
  const filesLib = require("../lib/files");
  const init = require("../init.js");

  await test("model: normalizeConfig defaults, clamps and filters ids", () => {
    assert.deepStrictEqual(model.normalizeConfig(null), model.DEFAULTS);
    assert.deepStrictEqual(model.normalizeConfig({ mode: "nope", enrich: 99, maxContent: 10, timeoutMs: 999999, maxResults: 0 }), {
      version: 1,
      mode: "hybrid",
      single: "exa",
      search: model.DEFAULTS.search,
      extract: model.DEFAULTS.extract,
      enrich: 5,
      maxContent: 500,
      timeoutMs: 30000,
      maxResults: 1,
    });
    const cfg = model.normalizeConfig({
      mode: "single",
      single: "hybrid",
      enrich: "bad",
      search: [
        { id: "brave", enabled: true },
        { id: "brave", enabled: false },
        { id: "hybrid", enabled: true },
        { id: "BAD ID", enabled: true },
        { id: "exa" },
        "exa",
      ],
      extract: [],
    });
    assert.strictEqual(cfg.mode, "single");
    assert.strictEqual(cfg.single, "exa");
    assert.strictEqual(cfg.enrich, 3);
    assert.deepStrictEqual(cfg.search, [
      { id: "brave", enabled: true },
      { id: "exa", enabled: false },
    ]);
    assert.deepStrictEqual(cfg.extract, model.DEFAULTS.extract);
  });

  await test("model: move, toggle and mergeKnown", () => {
    const list = [
      { id: "a", enabled: true },
      { id: "b", enabled: false },
      { id: "c", enabled: true },
    ];
    model.move(list, 0, 1);
    assert.deepStrictEqual(list.map((e) => e.id), ["b", "a", "c"]);
    model.move(list, 0, -1);
    assert.deepStrictEqual(list.map((e) => e.id), ["b", "a", "c"], "out of bounds is a no-op");
    model.toggle(list, "b", true);
    assert.strictEqual(list[0].enabled, true);
    model.toggle(list, "missing", true);
    assert.strictEqual(list.length, 3);

    const search = model.cloneDefaults().search;
    model.mergeKnown(search, ["parallel", "brave", { id: "claude-agent" }, "hybrid"], "search");
    assert.deepStrictEqual(search.slice(3), [
      { id: "parallel", enabled: false },
      { id: "claude-agent", enabled: false },
    ]);

    // Perplexity is a newer OpenCode provider: listed, off, like any unknown id.
    const withPerplexity = model.mergeKnown([], ["brave", "perplexity"], "search");
    assert.deepStrictEqual(withPerplexity, [
      { id: "brave", enabled: true },
      { id: "perplexity", enabled: false },
    ]);

    const extract = [{ id: "firecrawl", enabled: true }];
    model.mergeKnown(extract, model.EXTRACTOR_IDS, "extract");
    assert.deepStrictEqual(extract, [
      { id: "firecrawl", enabled: true },
      { id: "jina", enabled: true },
      { id: "tavily", enabled: false },
      { id: "tinyfetch", enabled: false },
    ]);

    const fromEmptySearch = model.mergeKnown([], ["brave", "unknown-x"]);
    assert.deepStrictEqual(fromEmptySearch, [
      { id: "brave", enabled: true },
      { id: "unknown-x", enabled: false },
    ]);
    const fromEmptyExtract = model.mergeKnown([{ id: "jina", enabled: true }], ["tavily"]);
    assert.deepStrictEqual(fromEmptyExtract[1], { id: "tavily", enabled: false });
  });

  await test("model: key helpers and summarizeLast carry no values", () => {
    assert.deepStrictEqual(model.KEYS, KEY_NAMES);
    assert.strictEqual(model.keyStatusFor(true, true), "env");
    assert.strictEqual(model.keyStatusFor(false, true), "file");
    assert.strictEqual(model.keyStatusFor(false, false), "none");
    assert.strictEqual(model.isConfigured("file"), true);
    assert.strictEqual(model.isConfigured("none"), false);
    assert.strictEqual(model.keyForProvider("brave"), "BRAVE_SEARCH_API_KEY");
    assert.strictEqual(model.keyForProvider("extract.tinyfetch"), "TINYFISH_API_KEY");
    assert.strictEqual(model.keyForProvider("extract.firecrawl"), "FIRECRAWL_API_KEY");
    // Bare search ids are managed by OpenCode, even when an extractor shares the name.
    assert.strictEqual(model.keyForProvider("tinyfetch"), null);
    assert.strictEqual(model.keyForProvider("firecrawl"), null);
    assert.strictEqual(model.keyForProvider("exa"), null);
    assert.strictEqual(model.providerForKey("TINYFISH_API_KEY"), "tinyfish");
    const summary = model.summarizeLast({
      mode: "hybrid",
      ms: 1840,
      search: { used: "brave", tried: [] },
      extract: [{ id: "firecrawl", ok: 2, fail: 1 }],
      results: 8,
      error: null,
    });
    assert.deepStrictEqual(summary, {
      mode: "hybrid",
      used: "brave",
      results: 8,
      ms: 1840,
      extract: ["firecrawl"],
      paused: [],
      error: false,
    });
    assert.strictEqual(model.summarizeLast(null), null);
    assert.strictEqual(model.summarizeLast({ query: "secret", urls: ["https://x"] }), null);

    const pausedSummary = model.summarizeLast({
      mode: "hybrid",
      ms: 64,
      search: {
        used: "exa",
        tried: [],
        paused: [
          { id: "brave", until: 1500 },
          { id: "brave", until: 1200 },
        ],
      },
      extract: [],
      results: 2,
      error: null,
      cooldowns: [
        { id: "brave", until: 3000, reason: "quota" },
        { id: "tavily", until: 2500 },
        { id: "BAD ID", until: 4000 },
        { id: "jina", until: "soon" },
      ],
    });
    assert.deepStrictEqual(pausedSummary.paused, [
      { id: "brave", until: 3000 },
      { id: "tavily", until: 2500 },
    ]);
    const onlyPaused = model.summarizeLast({
      cooldowns: [{ id: "brave", until: 5000, reason: "quota" }],
    });
    assert.ok(onlyPaused, "a cooldown-only summary is still usable");
    assert.deepStrictEqual(onlyPaused.paused, [{ id: "brave", until: 5000 }]);
    assert.strictEqual(onlyPaused.mode, "");
    assert.strictEqual(onlyPaused.used, "");
    assert.deepStrictEqual(model.extractProviderIds(["a", { providerID: "b" }]), ["a", "b"]);
    assert.deepStrictEqual(
      model.extractProviderIds({ data: [{ id: "hybrid" }, { id: "brave" }] }),
      ["hybrid", "brave"],
    );
  });

  await test("model: pause kinds and server versions", () => {
    const until = Date.now() + 60 * 1000;
    const summary = model.summarizeLast({
      version: "0.5.0",
      mode: "hybrid",
      ms: 50,
      search: { used: "exa", paused: [{ id: "firecrawl", until: until, kind: "transient" }] },
      results: 1,
      cooldowns: [
        { id: "extract.firecrawl", until: until, reason: "quota" },
        { id: "brave", until: until, kind: "something-else" },
        { id: "tavily", until: until, kind: "transient" },
        { id: "jina", until: until - 1000 },
        { id: "tavily", until: until + 5000, kind: "transient" },
      ],
    });
    assert.deepStrictEqual(summary.paused, [
      { id: "firecrawl", until: until, kind: "transient" },
      { id: "extract.firecrawl", until: until },
      { id: "brave", until: until },
      { id: "tavily", until: until + 5000, kind: "transient" },
      { id: "jina", until: until - 1000 },
    ]);

    assert.strictEqual(model.VERSION, "0.5.0");
    assert.strictEqual(model.serverVersionWarning(null), null);
    assert.strictEqual(model.serverVersionWarning({ cooldowns: [{ id: "brave", until: until }] }), null);
    assert.deepStrictEqual(model.serverVersionWarning({ search: { used: "exa" } }), { ran: "" });
    assert.deepStrictEqual(model.serverVersionWarning({ version: "0.4.3", search: { used: "exa" } }), { ran: "0.4.3" });
    assert.strictEqual(model.serverVersionWarning({ version: "0.5.0", search: { used: "exa" } }), null);
  });

  // Files through the fake Process service.
  const fh = makeCtx({ envKeys: ["JINA_API_KEY"], fileKeys: { FIRECRAWL_API_KEY: "preset" } });
  const files = filesLib.create(fh.ctx);

  await test("files: writeConfig sends the JSON only by env, atomically", async () => {
    fh.processCalls.length = 0;
    const written = await files.writeConfig({ mode: "fallback", enrich: 2 });
    assert.strictEqual(written.mode, "fallback");
    assert.strictEqual(fh.processCalls.length, 1);
    const call = fh.processCalls[0];
    assert.strictEqual(call.program, "powershell.exe");
    assert.deepStrictEqual(call.args.slice(0, 3), ["-NoProfile", "-NonInteractive", "-Command"]);
    const script = call.args[3];
    assert.ok(script.includes("config.json.tmp"), script);
    assert.ok(script.includes("[IO.File]::Replace"), script);
    assert.ok(script.includes("HS_DIR"), script);
    const parsed = JSON.parse(call.env.HS_JSON);
    assert.strictEqual(parsed.mode, "fallback");
    assert.strictEqual(parsed.enrich, 2);
    assert.ok(Object.prototype.hasOwnProperty.call(call.env, "HS_DIR"));
    assert.ok(!call.args.join(" ").includes(call.env.HS_JSON), "the JSON must not be in args");
    const readBack = await files.readConfig();
    assert.strictEqual(readBack.mode, "fallback");
  });

  await test("files: saveKey sends the value only by stdin, with a user-only ACL", async () => {
    fh.processCalls.length = 0;
    await files.saveKey("BRAVE_SEARCH_API_KEY", "  " + SECRET + "  ");
    assert.strictEqual(fh.processCalls.length, 1);
    const call = fh.processCalls[0];
    assert.strictEqual(call.stdin, SECRET);
    assert.ok(!call.args.join(" ").includes(SECRET), "secret must not be in args");
    assert.ok(!JSON.stringify(call.env).includes(SECRET), "secret must not be in env");
    assert.strictEqual(call.env.HS_NAME, "BRAVE_SEARCH_API_KEY");
    const script = call.args[3];
    assert.ok(script.includes("SetAccessRuleProtection($true, $false)"), script);
    assert.ok(script.includes("FileSystemAccessRule"), script);
    assert.ok(script.includes("GetCurrent().User"), script);
    assert.ok(script.includes("HS_NAME"), script);
    const before = fh.processCalls.length;
    await assert.rejects(() => files.saveKey("BRAVE_SEARCH_API_KEY", "   "));
    await assert.rejects(() => files.saveKey("NOPE_API_KEY", SECRET));
    assert.strictEqual(fh.processCalls.length, before, "refused saves make no process call");
  });

  await test("files: keyStatus returns env/file/none and never a value", async () => {
    const status = await files.keyStatus();
    assert.deepStrictEqual(status, {
      BRAVE_SEARCH_API_KEY: "file",
      FIRECRAWL_API_KEY: "file",
      JINA_API_KEY: "env",
      TINYFISH_API_KEY: "none",
      TAVILY_API_KEY: "none",
    });
    assert.ok(!JSON.stringify(status).includes(SECRET));
    assert.ok(!JSON.stringify(status).includes("preset"));
  });

  await test("plugin.toml: id, contract and one-line description", () => {
    const toml = fs.readFileSync(path.join(__dirname, "..", "plugin.toml"), "utf8");
    assert.ok(toml.includes('id = "hybrid-search"'), toml);
    assert.ok(toml.includes('name = "Hybrid Search"'), toml);
    assert.ok(toml.includes('version = "0.5.0"'), toml);
    assert.ok(toml.includes('contract = "1.22"'), toml);
    assert.ok(toml.includes('capabilities = ["process", "server-write"]'), toml);
  });

  // The settings page through init.js.
  const uh = makeCtx();
  assert.strictEqual(typeof init, "function", "init.js must export the window factory");
  init(uh.ctx);
  const page = uh.pages[0];

  await test("page: registered once with the six sections", async () => {
    assert.strictEqual(uh.pages.length, 1);
    assert.strictEqual(page.id, "hybrid-search");
    assert.strictEqual(page.title, locale["page.title"]);
    assert.strictEqual(page.icon, "magnifying-glass");
    assert.deepStrictEqual(
      page.entries.map((entry) => entry.id),
      ["status", "mode", "search", "extract", "keys", "test"],
    );
    let tree = page.render(view, 420);
    await tick();
    tree = page.render(view, 420);
    await tick();
    const lists = collect(tree, "settingsList").map((n) => n.props.title);
    for (const key of ["status.title", "mode.title", "search.title", "extract.title", "keys.title", "test.title"]) {
      assert.ok(lists.includes(locale[key]), key + " missing in " + lists.join(" | "));
    }
    tree = page.render(view, 420);
    assert.ok(texts(tree).join("\n").includes(locale["page.intro"]));
    assert.ok(propStrings(tree).includes(locale["status.active"]), "hybrid provider means Active");
  });

  await test("render: native controls, secure key fields, no value drawn", async () => {
    const tree = page.render(view, 420);
    await tick();
    const fields = collect(tree, "field").filter((f) => String(f.props.key).startsWith("hs-key-field-"));
    assert.strictEqual(fields.length, 5);
    for (const field of fields) {
      assert.strictEqual(field.props.secure, true, field.props.key);
      assert.ok(!String(field.props.placeholder).includes(SECRET));
    }
    assert.ok(byKey(tree, "select", "hs-mode-select"), "mode select");
    assert.ok(byKey(tree, "select", "hs-enrich-select"), "enrich select in hybrid mode");
    assert.ok(byKey(tree, "select", "hs-max-content-select"), "maxContent select in hybrid mode");
    assert.ok(byKey(tree, "switch", "hs-search-sw-brave"), "search switch");
    assert.ok(byKey(tree, "iconButton", "hs-search-up-brave"), "move up button");
    assert.ok(byKey(tree, "iconButton", "hs-extract-down-jina"), "move down button");
    assert.ok(!JSON.stringify(texts(tree)).includes(SECRET));
    assert.ok(!propStrings(tree).includes(SECRET));
  });

  await test("mode: single shows a provider select and hides extractors; hybrid restores them", async () => {
    let tree = page.render(view, 420);
    await tick();
    await byKey(tree, "select", "hs-mode-select").props.onChange({ value: "single" });
    tree = page.render(view, 420);
    await tick();
    assert.ok(byKey(tree, "select", "hs-single-select"), "single provider select");
    assert.ok(
      !collect(tree, "settingsList").some((n) => n.props.title === locale["extract.title"]),
      "extractors are hybrid-only",
    );
    await byKey(tree, "select", "hs-mode-select").props.onChange({ value: "hybrid" });
    tree = page.render(view, 420);
    await tick();
    assert.ok(byKey(tree, "select", "hs-enrich-select"), "extractors back in hybrid mode");
  });

  await test("order: switch and move persist through writeConfig", async () => {
    let tree = page.render(view, 420);
    await tick();
    const searchIds = () =>
      collect(page.render(view, 420), "settingsRow")
        .map((n) => n.props.id)
        .filter((id) => typeof id === "string" && id.startsWith("hs-search-"));
    const initial = searchIds();
    assert.ok(initial.includes("hs-search-parallel"), "server providers are merged: " + initial.join(","));

    const sw = byKey(page.render(view, 420), "switch", "hs-search-sw-parallel");
    assert.strictEqual(sw.props.checked, false, "new server providers start disabled");
    uh.processCalls.length = 0;
    await sw.props.onChange({ checked: true });
    await tick();
    assert.ok(
      uh.processCalls.some((c) => typeof c.env.HS_JSON === "string" && JSON.parse(c.env.HS_JSON).search.some((e) => e.id === "parallel" && e.enabled === true)),
      "toggle wrote the config",
    );

    const up = byKey(page.render(view, 420), "iconButton", "hs-search-up-parallel");
    await up.props.onPress();
    const after = searchIds();
    assert.ok(after.indexOf("hs-search-parallel") < after.indexOf("hs-search-exa"), after.join(","));
  });

  await test("test: Probar posts to /api/websearch as hybrid, then reads last.json", async () => {
    let tree = page.render(view, 420);
    await tick();
    byKey(tree, "field", "hs-test-query-field").props.editor.SetText("  hello hybrid  ");
    uh.serverCalls.length = 0;
    uh.processCalls.length = 0;
    const button = byKey(page.render(view, 420), "button", "hs-test-run-button");
    await button.props.onPress();
    const posts = uh.serverCalls.filter((c) => c.method === "POST");
    assert.strictEqual(posts.length, 1);
    assert.strictEqual(posts[0].path, "/api/websearch");
    assert.deepStrictEqual(posts[0].body, { query: "hello hybrid", providerID: "hybrid" });
    assert.ok(
      uh.processCalls.some((c) => c.args.join(" ").includes("last.json")),
      "readLast ran through Process after the POST",
    );
    tree = page.render(view, 420);
    await tick();
    const shown = propStrings(tree).join("\n") + texts(tree).join("\n");
    assert.ok(shown.includes("1 result(s)"), shown);
    assert.ok(shown.includes("123 ms"), shown);
    assert.ok(shown.includes("Example Title"), shown);
  });

  await test("menu: composer.add opens the Hybrid Search settings page", () => {
    const mh = makeCtx();
    init(mh.ctx);
    assert.strictEqual(mh.menus.length, 1);
    const item = mh.menus[0];
    assert.strictEqual(item.menu, "composer.add");
    assert.strictEqual(item.id, "hybrid-search-settings");
    assert.strictEqual(item.title, locale["menu.openSettings"]);
    assert.strictEqual(item.icon, "magnifying-glass");
    assert.strictEqual(typeof item.run, "function");
    item.run();
    assert.deepStrictEqual(mh.layoutOpens, ["hybrid-search"]);
  });

  await test("menu: rejected contributions and missing App/Layout do not stop the page", () => {
    const gh = makeCtx({ addMenuItemThrows: true, rejectApp: true });
    assert.doesNotThrow(() => init(gh.ctx));
    assert.strictEqual(gh.pages.length, 1, "settings page still registered");
    assert.strictEqual(gh.menus.length, 0);

    const lh = makeCtx({ layoutOpenThrows: true });
    init(lh.ctx);
    assert.strictEqual(lh.menus.length, 1);
    assert.doesNotThrow(() => lh.menus[0].run());
    assert.deepStrictEqual(lh.layoutOpens, []);
  });

  await test("refresh: route, visibility and server reconnect reload the page", async () => {
    const rh = makeCtx();
    init(rh.ctx);
    const rpage = rh.pages[0];
    rpage.render(view, 420);
    await tick();
    rpage.render(view, 420);
    await tick();
    const providerGets = () =>
      rh.serverCalls.filter((c) => c.method === "GET" && c.path === "/api/websearch/provider").length;
    const base = providerGets();
    assert.ok(base >= 1, "initial load fetched providers");

    rh.signals.routeChanged.Fire({ kind: "settings", settingsPage: "other" });
    await tick();
    assert.strictEqual(providerGets(), base, "another settings page is ignored");

    rh.signals.routeChanged.Fire({ kind: "settings", settingsPage: "hybrid-search" });
    await tick();
    assert.strictEqual(providerGets(), base + 1, "returning to the page refreshes");

    rh.setRoute({ kind: "settings", settingsPage: "hybrid-search" });
    rh.signals.visibilityChanged.Fire(true);
    await tick();
    assert.strictEqual(providerGets(), base + 1, "what was just read is not read again");
    const realNow = Date.now;
    Date.now = () => realNow() + 60 * 1000;
    try {
      rh.signals.visibilityChanged.Fire(true);
      await tick();
    } finally {
      Date.now = realNow;
    }
    assert.strictEqual(providerGets(), base + 2, "window visible after a while refreshes");

    rh.signals.visibilityChanged.Fire(false);
    await tick();
    assert.strictEqual(providerGets(), base + 2, "window hidden does not refresh");

    rh.signals.serverConnected.Fire(true);
    await tick();
    assert.strictEqual(providerGets(), base + 3, "server reconnect refreshes");

    rh.setRoute({ kind: "session", sessionId: "s1" });
    rh.signals.visibilityChanged.Fire(true);
    await tick();
    assert.strictEqual(providerGets(), base + 3, "visible on another route does not refresh");
  });

  await test("status: paused providers show badges with their renewal time", async () => {
    const untilBrave = Date.now() + 20 * 24 * 60 * 60 * 1000;
    const untilTavily = Date.now() + 21 * 24 * 60 * 60 * 1000;
    const sh = makeCtx({
      last: {
        at: 1765630000000,
        mode: "hybrid",
        ms: 120,
        search: {
          used: "exa",
          tried: [],
          paused: [{ id: "brave", until: untilBrave }],
        },
        extract: [],
        results: 3,
        error: null,
        cooldowns: [
          { id: "brave", until: untilBrave, reason: "quota" },
          { id: "tavily", until: untilTavily, reason: "quota" },
          { id: "exa", until: Date.now() - 1000, reason: "quota" },
        ],
      },
    });
    init(sh.ctx);
    const spage = sh.pages[0];
    let tree = spage.render(view, 420);
    await tick();
    tree = spage.render(view, 420);
    await tick();
    tree = spage.render(view, 420);
    const badges = collect(tree, "badge");
    assert.strictEqual(badges.length, 2, "one badge per paused provider, none for a pause already over");
    const byKey = {};
    for (const badge of badges) {
      byKey[badge.props.key] = badge;
      assert.strictEqual(badge.props.variant, "warning");
      assert.ok(String(badge.props.text).includes("Paused until"), badge.props.text);
    }
    assert.ok(byKey["hs-paused-brave"], "Brave badge");
    const pausedRows = collect(tree, "settingsRow").filter((row) => String(row.props.id).startsWith("status-paused-"));
    assert.deepStrictEqual(pausedRows.map((row) => row.props.id), ["status-paused-brave", "status-paused-tavily"], "one row each, so they never overflow");
    assert.ok(byKey["hs-paused-tavily"], "Tavily badge");
    assert.ok(
      byKey["hs-paused-tavily"].props.text.includes("monthDayTime:" + untilTavily),
      "a renewal on another day says which: " + byKey["hs-paused-tavily"].props.text,
    );
    const shown = propStrings(tree).join("\n");
    assert.ok(shown.includes("Brave"), "provider label in row");
    assert.ok(shown.includes("Tavily"), "provider label in row");
  });

  await test("status: no badges when last.json has no paused providers", async () => {
    const nh = makeCtx();
    init(nh.ctx);
    const npage = nh.pages[0];
    npage.render(view, 420);
    await tick();
    const tree = npage.render(view, 420);
    assert.strictEqual(collect(tree, "badge").length, 0);
  });

  await test("locales: every key used by the code exists in en.json and es.json", () => {
    assert.deepStrictEqual(Object.keys(esLocale).sort(), Object.keys(locale).sort());
    const root = path.join(__dirname, "..");
    const sources = ["init.js", "lib/settings.js", "lib/model.js", "lib/files.js"]
      .map((rel) => fs.readFileSync(path.join(root, rel), "utf8"))
      .join("\n");
    const used = new Set();
    const pattern = /\bt\(\s*"([^"]+)"/g;
    let match;
    while ((match = pattern.exec(sources)) !== null) {
      if (!match[1].endsWith(".")) {
        used.add(match[1]);
      }
    }
    // Dynamic prefixes used in settings.js: provider.<id> and key.<status>.
    for (const id of ["brave", "claude-agent", "exa", "firecrawl", "jina", "parallel", "perplexity", "tavily", "tinyfish", "tinyfetch"]) {
      used.add("provider." + id);
    }
    for (const status of ["env", "file", "none"]) {
      used.add("key." + status);
    }
    assert.ok(used.size > 30, "scan found too few keys: " + used.size);
    for (const key of used) {
      assert.strictEqual(typeof locale[key], "string", "en.json missing " + key);
      assert.notStrictEqual(locale[key], "", "en.json empty " + key);
      assert.strictEqual(typeof esLocale[key], "string", "es.json missing " + key);
      assert.notStrictEqual(esLocale[key], "", "es.json empty " + key);
      const enPlaceholders = (locale[key].match(/\{\{(\w+)\}\}/g) || []).sort();
      const esPlaceholders = (esLocale[key].match(/\{\{(\w+)\}\}/g) || []).sort();
      assert.deepStrictEqual(esPlaceholders, enPlaceholders, "placeholder mismatch for " + key);
    }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) {
    process.exitCode = 1;
  }
}

main();
