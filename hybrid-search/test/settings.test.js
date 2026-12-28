"use strict";
// The settings page against a fake files backend whose reads and writes finish when the test says so.
const test = require("node:test");
const assert = require("node:assert");
const Module = require("node:module");
const locale = require("../locales/en.json");

const node = (type) => (props, children) => ({ type, props: props || {}, children: [].concat(children || []) });
const ui = { text: (content, props) => ({ type: "text", props: props || {}, children: [content] }) };
for (const type of ["col", "row", "field", "button", "switch", "select", "iconButton", "badge", "settingsList", "settingsRow"]) {
  ui[type] = node(type);
}
const load = Module._load;
Module._load = function (request) {
  return request === "@opencode/ui" ? ui : load.apply(this, arguments);
};
const model = require("../lib/model.js");
const settings = require("../lib/settings.js");

const KEYS_NONE = Object.fromEntries(model.KEYS.map((name) => [name, "none"]));
const DAY = 24 * 60 * 60 * 1000;

function deferred() {
  const out = {};
  out.promise = new Promise((resolve, reject) => Object.assign(out, { resolve, reject }));
  return out;
}

async function tick() {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

function hostSignal() {
  const list = [];
  return { Connect: (fn) => list.push(fn), Fire: (...args) => list.forEach((fn) => fn(...args)) };
}

function setup(options = {}) {
  const disk = {
    config: { state: "ok", value: model.normalizeConfig(options.config || null) },
    last: { state: options.last ? "ok" : "missing", value: options.last || null },
    retry: { state: "missing", value: null },
    keys: Object.assign({}, KEYS_NONE, options.keys),
    secretsState: "ok",
  };
  const h = { disk, log: [], writes: [], retries: [], locale: "en", gate: null, active: 0, overlap: false, route: options.route };
  // One operation on the files: waits for h.gate when a test set one.
  async function op(name, run) {
    h.log.push(name);
    h.active += 1;
    if (h.active > 1) h.overlap = true;
    const gate = h.gate;
    try {
      const result = run();
      if (gate) await gate.promise;
      else await null;
      if (result instanceof Error) throw result;
      return result;
    } finally {
      h.active -= 1;
    }
  }
  const copy = (value) => JSON.parse(JSON.stringify(value));
  h.files = {
    readConfig: () => op("readConfig", () => copy(disk.config.value)),
    readAll: () => op("readAll", () => h.readFails ? new Error("timed out") : copy(disk)),
    readLast: () => op("readLast", () => copy(disk.last.value)),
    keyStatus: () => op("keyStatus", () => copy(disk.keys)),
    writeConfig: (cfg) => op("writeConfig", () => { h.writes.push(copy(cfg)); disk.config = { state: "ok", value: copy(cfg) }; }),
    writeRetry: (providers) => op("writeRetry", () => { h.retries.push(copy(providers)); disk.retry = { state: "ok", value: { providers: copy(providers) } }; }),
    saveKey: (name) => op("saveKey", () => h.keyError || void (disk.keys[name] = "file")),
    deleteKey: (name) => op("deleteKey", () => h.keyError || void (disk.keys[name] = "none")),
  };
  const providers = options.providers || [{ id: "hybrid" }, { id: "brave" }, { id: "exa" }, { id: "parallel" }];
  h.server = {
    Connected: hostSignal(),
    RequestAsync: async () => ({ ok: true, json: { data: providers } }),
  };
  const app = { Route: () => h.route || { kind: "settings", settingsPage: "hybrid-search" }, RouteChanged: hostSignal(), VisibilityChanged: hostSignal() };
  h.app = app;
  let version = 0;
  const i18n = {
    Locale: () => ({ id: h.locale }),
    Date: (ms, style) => style + ":" + ms,
    T: (key, args) => {
      assert.equal(typeof locale[key], "string", "missing locale key " + key);
      return h.locale + ":" + locale[key].replace(/\{\{(\w+)\}\}/g, (_, name) => String(args[name]));
    },
  };
  const ctx = {
    CreateSignal: () => ({ Fire: () => (version += 1), Version: () => version }),
    CreateEditor: () => {
      let text = "";
      return { Text: () => text, SetText: (value) => (text = value) };
    },
    GetService: (name) => {
      if (name === "I18n") return i18n;
      if (name === "App") return app;
      throw new Error("no service " + name);
    },
  };
  h.page = settings.create(ctx, { files: h.files, server: h.server });
  h.state = h.page._state;
  h.actions = h.page._actions;
  // The host's memo: the last tree again while the version is the same.
  h.builds = 0;
  let memo = null;
  h.view = {
    dark: false,
    Memo: (key, next, build) => {
      if (!memo || memo.version !== next) {
        h.builds += 1;
        memo = { version: next, tree: build() };
      }
      return memo.tree;
    },
  };
  h.render = () => h.page.render(h.view, 420);
  h.find = (key) => {
    let found;
    (function walk(item) {
      if (!item || typeof item !== "object" || found) return;
      if (item.props.key === key || item.props.id === key) found = item;
      else item.children.forEach(walk);
    })(h.render());
    return found;
  };
  return h;
}

test("a failed read never writes defaults, and locks the settings until a read works (H1, H11)", async () => {
  const h = setup({ config: { mode: "single", single: "tavily" } });
  h.readFails = true;
  await tick();
  assert.ok(h.find("status-load-error"));
  assert.equal(h.find("hs-mode-select").props.disabled, true);
  await h.actions.setMode("fallback");
  await tick();
  assert.deepEqual(h.writes, []);

  h.readFails = false;
  await h.actions.loadState();
  assert.equal(h.find("status-load-error"), undefined, "the error goes away with the problem");
  assert.equal(h.find("hs-mode-select").props.value, "single");
  await h.actions.setMode("fallback");
  assert.equal(h.writes.length, 1);
  assert.equal(h.writes[0].single, "tavily");
});

test("a damaged config.json is reported and not replaced (H1)", async () => {
  const h = setup();
  h.disk.config = { state: "invalid", value: null };
  await tick();
  assert.equal(h.find("status-load-error").props.title, "en:" + locale["error.configInvalid"]);
  await h.actions.toggleEntry("search", "exa", false);
  assert.deepEqual(h.writes, []);
});

test("a load writes nothing; new providers are listed as off (H1)", async () => {
  const h = setup();
  await tick();
  assert.equal(h.find("hs-search-sw-parallel").props.checked, false);
  assert.deepEqual(h.log, ["readAll"]);
});

test("changes are written one at a time, the last one last, and share a write while they wait (H4)", async () => {
  const h = setup();
  await tick();
  const gate = (h.gate = deferred());
  const writes = [h.actions.setMode("single")];
  await tick();
  h.gate = null;
  writes.push(h.actions.setMode("fallback"), h.actions.setMode("hybrid"), h.actions.setMode("single"), h.actions.setSingle("brave"));
  await tick();
  assert.equal(h.writes.length, 1, "the second write waits for the first");
  gate.resolve();
  await Promise.all(writes);
  assert.equal(h.overlap, false);
  assert.equal(h.writes.length, 2);
  assert.equal(h.disk.config.value.mode, "single");
  assert.equal(h.disk.config.value.single, "brave");
});

test("a change made during a load, or while it waits its turn, is not undone (H4)", async () => {
  const during = setup();
  await tick();
  let gate = (during.gate = deferred());
  let loading = during.actions.loadState();
  await tick();
  let change = during.actions.setMode("single");
  gate.resolve();
  during.gate = null;
  await Promise.all([loading, change]);
  assert.equal(during.state.cfg.mode, "single");
  assert.equal(during.disk.config.value.mode, "single");

  const waiting = setup();
  await tick();
  gate = waiting.gate = deferred();
  const key = waiting.page._editors.keys.JINA_API_KEY;
  key.SetText("made-up");
  const saving = waiting.actions.saveKey("JINA_API_KEY");
  await tick();
  waiting.gate = null;
  loading = waiting.actions.loadState();
  change = waiting.actions.setMode("single");
  gate.resolve();
  await Promise.all([saving, loading, change]);
  assert.equal(waiting.state.cfg.mode, "single");
  assert.equal(waiting.disk.config.value.mode, "single");
});

test("two keys saved at once run one after the other (H4)", async () => {
  const h = setup();
  await tick();
  h.page._editors.keys.JINA_API_KEY.SetText("made-up-1");
  h.page._editors.keys.TAVILY_API_KEY.SetText("made-up-2");
  await Promise.all([h.actions.saveKey("JINA_API_KEY"), h.actions.saveKey("TAVILY_API_KEY")]);
  assert.equal(h.overlap, false);
  assert.equal(h.state.keys.JINA_API_KEY, "file");
  assert.equal(h.state.keys.TAVILY_API_KEY, "file");
  assert.equal(h.page._editors.keys.JINA_API_KEY.Text(), "");
});

test("a key that could not be saved stays in its field, with the reason (H2, H3)", async () => {
  const h = setup();
  await tick();
  h.page._editors.keys.JINA_API_KEY.SetText("made-up");
  h.keyError = Object.assign(new Error("exit 4"), { reason: "secrets" });
  await h.actions.saveKey("JINA_API_KEY");
  assert.equal(h.page._editors.keys.JINA_API_KEY.Text(), "made-up");
  assert.equal(h.find("key-error-JINA_API_KEY").props.title, "en:" + locale["error.secretsUnusable"]);
  assert.equal(h.state.keys.JINA_API_KEY, "none");
});

test("pauses: dated when not today, gone when over, lifted by hand or by a new key (H5, H10)", async () => {
  const until = Date.now() + 20 * DAY;
  const last = {
    at: Date.now() - 1000,
    mode: "hybrid",
    ms: 1,
    search: { used: "exa" },
    results: 1,
    cooldowns: [{ id: "brave", until }, { id: "tavily", until }, { id: "exa", until: Date.now() - 1 }],
  };
  const h = setup({ last });
  await tick();
  assert.ok(h.find("hs-paused-tavily").props.text.includes("monthDayTime:" + until));
  assert.equal(h.find("hs-paused-exa"), undefined);
  await h.find("hs-retry-tavily").props.onPress();
  assert.deepEqual(Object.keys(h.retries[0]), ["tavily"]);
  assert.equal(h.find("hs-paused-tavily"), undefined);
  assert.ok(h.find("hs-paused-brave"));

  h.page._editors.keys.BRAVE_SEARCH_API_KEY.SetText("made-up");
  await h.actions.saveKey("BRAVE_SEARCH_API_KEY");
  assert.deepEqual(Object.keys(h.retries[1]).sort(), ["brave", "tavily"]);
  assert.equal(h.find("hs-paused-brave"), undefined);
});

test("two pauses lifted at once keep both (H4, H5)", async () => {
  const until = Date.now() + 20 * DAY;
  const last = {
    at: Date.now() - 1000,
    mode: "hybrid",
    ms: 1,
    search: { used: "exa" },
    results: 1,
    cooldowns: [{ id: "brave", until }, { id: "tavily", until }],
  };
  const h = setup({ last });
  await tick();
  const gate = (h.gate = deferred());
  const first = h.actions.retry("brave");
  const second = h.actions.retry("tavily");
  await tick();
  gate.resolve();
  h.gate = null;
  await Promise.all([first, second]);
  assert.deepEqual(Object.keys(h.retries[1]).sort(), ["brave", "tavily"]);
  assert.equal(h.find("hs-paused-brave"), undefined);
  assert.equal(h.find("hs-paused-tavily"), undefined);
  assert.deepEqual(Object.keys(h.state.retry).sort(), ["brave", "tavily"]);
});

test("deleting the key of a paused extractor lifts its pause too (H5)", async () => {
  const until = Date.now() + 20 * DAY;
  const last = {
    at: Date.now() - 1000,
    mode: "hybrid",
    ms: 1,
    search: { used: "exa" },
    results: 1,
    cooldowns: [{ id: "extract.firecrawl", until }],
  };
  const h = setup({ last, keys: { FIRECRAWL_API_KEY: "file" } });
  await tick();
  assert.ok(h.find("hs-paused-extract.firecrawl"));
  assert.equal(h.state.keys.FIRECRAWL_API_KEY, "file");
  await h.actions.deleteKey("FIRECRAWL_API_KEY");
  assert.deepEqual(Object.keys(h.retries[0]), ["extract.firecrawl"]);
  assert.equal(h.find("hs-paused-extract.firecrawl"), undefined);
  assert.equal(h.state.keys.FIRECRAWL_API_KEY, "none");
});

test("render starts no work and rebuilds only when something it draws changed (H13)", async () => {
  const h = setup({ route: { kind: "session" } });
  h.render();
  await tick();
  assert.deepEqual(h.log, [], "nothing is read away from the page");
  h.route = { kind: "settings", settingsPage: "hybrid-search" };
  h.app.RouteChanged.Fire(h.route);
  await tick();
  assert.deepEqual(h.log, ["readAll"]);

  const first = h.render();
  const builds = h.builds;
  for (let i = 0; i < 50; i += 1) assert.equal(h.render(), first);
  assert.equal(h.builds, builds);
  h.locale = "es";
  assert.ok(h.find("status-active").props.title.startsWith("es:"));
  await h.actions.setMode("single");
  assert.ok(h.find("hs-single-select"));
  await h.actions.toggleEntry("search", "exa", false);
  assert.equal(h.find("hs-search-sw-exa").props.checked, false);
});

test("opening the page loads it with either name the host gives its route", async () => {
  for (const settingsPage of ["hybrid-search", "hybrid-search.hybrid-search"]) {
    const h = setup({ route: { kind: "session" } });
    await tick();
    h.route = { kind: "settings", settingsPage };
    h.app.RouteChanged.Fire(h.route);
    await tick();
    assert.deepEqual(h.log, ["readAll"], settingsPage);
    assert.equal(h.state.loaded, true, settingsPage);
  }
  const other = setup({ route: { kind: "settings", settingsPage: "other.hybrid-search" } });
  await tick();
  assert.deepEqual(other.log, [], "another plugin's page is ignored");
});

test("a row's buttons act on the provider they were drawn for, wherever it is now", async () => {
  const h = setup();
  await tick();
  const up = h.find("hs-search-up-exa").props.onPress;
  await up();
  await up();
  assert.deepEqual(h.state.cfg.search.slice(0, 3).map((entry) => entry.id), ["exa", "brave", "tavily"]);
});

test("search and extractor pauses with the same name stay apart", async () => {
  const until = Date.now() + 20 * DAY;
  const last = {
    at: Date.now() - 1000,
    mode: "hybrid",
    ms: 1,
    search: { used: "exa", paused: [{ id: "firecrawl", until }] },
    results: 1,
    cooldowns: [
      { id: "firecrawl", until },
      { id: "extract.firecrawl", until },
      { id: "extract.jina", until: until + 1000 },
    ],
  };
  const h = setup({ last, keys: { FIRECRAWL_API_KEY: "file", JINA_API_KEY: "file" } });
  await tick();
  const searchBadge = h.find("hs-paused-firecrawl");
  const extractBadge = h.find("hs-paused-extract.firecrawl");
  const jinaBadge = h.find("hs-paused-extract.jina");
  assert.ok(searchBadge && extractBadge && jinaBadge, "both keyed by their own pause id");
  assert.ok(searchBadge.props.text.includes("Paused until"), searchBadge.props.text);
  assert.ok(!h.find("hs-retry-firecrawl").props.label.includes("page reading"));
  assert.ok(h.find("hs-retry-extract.firecrawl").props.label.includes("Firecrawl (page reading)"));
  assert.ok(h.find("hs-retry-extract.jina").props.label.includes("Jina (page reading)"));
  assert.notEqual(searchBadge.props.key, extractBadge.props.key);

  await h.find("hs-retry-extract.firecrawl").props.onPress();
  assert.deepEqual(Object.keys(h.retries[0]), ["extract.firecrawl"], "Retry writes exactly the id shown");
  assert.equal(h.find("hs-paused-extract.firecrawl"), undefined);
  assert.ok(h.find("hs-paused-firecrawl"), "the search provider with the same name is untouched");
  assert.ok(h.find("hs-retry-extract.jina"));

  // Saving the plugin key lifts its extractor pause, never the OpenCode-managed search provider.
  const saved = setup({ last, keys: { FIRECRAWL_API_KEY: "file" } });
  await tick();
  saved.page._editors.keys.FIRECRAWL_API_KEY.SetText("made-up");
  await saved.actions.saveKey("FIRECRAWL_API_KEY");
  assert.deepEqual(Object.keys(saved.retries[0]), ["extract.firecrawl"]);
  assert.equal(saved.find("hs-paused-extract.firecrawl"), undefined);
  assert.ok(saved.find("hs-paused-firecrawl"), "search firecrawl keeps its pause");
  assert.ok(saved.find("hs-paused-extract.jina"), "other extractors keep theirs");
});

test("transient pauses read calmly, stay retryable, and unknown kinds count as quota", async () => {
  const now = Date.now();
  const until = now + 3 * DAY;
  const last = {
    at: now - 1000,
    mode: "hybrid",
    ms: 1,
    search: { used: "exa" },
    results: 1,
    cooldowns: [
      { id: "brave", until, kind: "transient" },
      { id: "extract.jina", until, kind: "transient" },
      { id: "tavily", until: now + 20 * DAY, reason: "quota" },
      { id: "exa", until: now + 20 * DAY, kind: "surprise" },
    ],
  };
  const h = setup({ last });
  await tick();
  const brave = h.find("hs-paused-brave");
  assert.equal(brave.props.text, "en:Temporary failure, tried last until monthDayTime:" + until);
  assert.equal(brave.props.variant, undefined, "no unverified badge variant");
  const jina = h.find("hs-paused-extract.jina");
  assert.equal(
    jina.props.text,
    "en:Temporary failure, tried last until monthDayTime:" + until,
  );
  const tavily = h.find("hs-paused-tavily");
  assert.ok(tavily.props.text.includes("Paused until"), tavily.props.text);
  assert.equal(tavily.props.variant, "warning");
  const exa = h.find("hs-paused-exa");
  assert.ok(exa.props.text.includes("Paused until"), "unknown kind is a quota pause");
  assert.equal(exa.props.variant, "warning");

  await h.find("hs-retry-brave").props.onPress();
  assert.deepEqual(Object.keys(h.retries[0]), ["brave"]);
  assert.equal(h.find("hs-paused-brave"), undefined);
  assert.ok(h.find("hs-paused-extract.jina"));
});

test("an outdated server component is named only when the last search came from one", async () => {
  const base = { at: Date.now() - 1000, mode: "hybrid", ms: 1, search: { used: "exa" }, results: 1 };

  const none = setup();
  await tick();
  assert.equal(none.find("status-server-version"), undefined, "no last.json, no warning");

  const current = setup({ last: Object.assign({}, base, { version: "0.5.0" }) });
  await tick();
  assert.equal(current.find("status-server-version"), undefined);

  const missing = setup({ last: base });
  await tick();
  const missingRow = missing.find("status-server-version");
  assert.ok(missingRow);
  assert.equal(missingRow.props.title, "en:" + locale["status.serverOutdatedTitle"]);
  assert.ok(missingRow.props.description.includes("older version"), missingRow.props.description);
  assert.ok(missingRow.props.description.includes("0.5.0"), missingRow.props.description);
  assert.ok(missingRow.props.description.includes("restart OpenCode"), missingRow.props.description);
  assert.ok(missingRow.props.description.includes("zip or manual"), missingRow.props.description);

  const old = setup({ last: Object.assign({}, base, { version: "0.4.3" }) });
  await tick();
  const oldRow = old.find("status-server-version");
  assert.ok(oldRow.props.description.includes("0.4.3"), oldRow.props.description);
  assert.ok(oldRow.props.description.includes("0.5.0"), oldRow.props.description);

  const noSearch = setup({ last: { cooldowns: [{ id: "brave", until: Date.now() + DAY }] } });
  await tick();
  assert.equal(noSearch.find("status-server-version"), undefined, "no search in last.json, no warning");

  const serverDown = setup({ last: Object.assign({}, base, { version: "0.4.3" }) });
  serverDown.server.RequestAsync = async () => ({ ok: false, status: 503 });
  await tick();
  assert.ok(serverDown.find("status-missing"));
  assert.ok(serverDown.find("status-server-version"), "shown even when the server is not detected");

  // A test search answered by the updated server clears the warning.
  old.page._editors.query.SetText("probe");
  old.disk.last = { state: "ok", value: Object.assign({}, base, { version: "0.5.0" }) };
  await old.actions.runTest();
  assert.equal(old.find("status-server-version"), undefined);
});

test("Perplexity is listed disabled and labelled as managed by OpenCode", async () => {
  const h = setup({
    providers: [{ id: "hybrid" }, { id: "brave" }, { id: "exa" }, { id: "perplexity" }],
  });
  await tick();
  const sw = h.find("hs-search-sw-perplexity");
  assert.ok(sw, "perplexity row merged from the server list");
  assert.equal(sw.props.checked, false);
  const row = h.find("hs-search-perplexity");
  assert.equal(row.props.title, "en:" + locale["provider.perplexity"]);
  assert.equal(row.props.description, "en:" + locale["key.managedSearch"]);
});

