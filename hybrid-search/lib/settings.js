"use strict";

// Settings page for Hybrid Search: status, mode, ordered search providers,
// ordered extractors (hybrid mode only), keys and a test search.
//
// render only draws: the page loads when it is opened (App.RouteChanged) and
// redraws on the `changed` signal. Key values are never drawn; only their
// status word is.

const ui = require("@opencode/ui");
const model = require("./model");
const filesLib = require("./files");

// Coming back to the window within this time keeps what is on screen.
const STALE_MS = 30 * 1000;
const RENEWAL_WATCH_MS = 60 * 60 * 1000;

function create(ctx, deps) {
  const given = deps && typeof deps === "object" ? deps : {};

  let changed = null;
  try {
    changed = ctx && typeof ctx.CreateSignal === "function" ? ctx.CreateSignal() : null;
  } catch (err) {
    changed = null;
  }
  if (!changed) {
    let version = 0;
    changed = {
      Fire: () => {
        version += 1;
      },
      Version: () => version,
    };
  }

  function makeEditor() {
    try {
      if (ctx && typeof ctx.CreateEditor === "function") {
        return ctx.CreateEditor("");
      }
    } catch (err) {
      // Fall through to a memory editor.
    }
    const mem = {
      text: "",
      Text: () => mem.text,
      SetText: (value) => {
        mem.text = typeof value === "string" ? value : "";
      },
    };
    return mem;
  }

  const keyEditors = {};
  for (const name of model.KEYS) {
    keyEditors[name] = makeEditor();
  }
  const queryEditor = makeEditor();

  const state = {
    cfg: model.normalizeConfig(null),
    providers: [],
    providerLabels: {},
    serverPresent: false,
    last: null,
    // Version the last search ran on when it differs from this page ("" when unrecorded); null when there is
    // nothing to warn about. Kept beside last so render only reads it.
    serverRan: null,
    retry: {},
    retrying: {},
    keys: {},
    keysReady: false,
    // What config.json holds is known, so it is safe to replace.
    cfgReady: false,
    loaded: false,
    loading: false,
    loadError: undefined,
    cfgError: undefined,
    retryError: undefined,
    keyErrors: {},
    savingKeys: {},
    deletingKeys: {},
    testBusy: false,
    testError: undefined,
    testResult: undefined,
  };
  // Count the changes made here, so a slower read never undoes them.
  let cfgRevision = 0;
  let lastRevision = 0;
  let retryRevision = 0;
  let loadedAt = 0;

  let i18n = null;
  let i18nRead = false;
  function getI18n() {
    if (!i18nRead) {
      i18nRead = true;
      try {
        i18n = ctx.GetService("I18n");
      } catch (err) {
        i18n = null;
      }
    }
    return i18n;
  }

  function t(key, args) {
    getI18n();
    if (!i18n || typeof i18n.T !== "function") {
      return key;
    }
    try {
      const text = i18n.T(key, args);
      return typeof text === "string" ? text : key;
    } catch (err) {
      return key;
    }
  }

  function spawn(fn) {
    if (typeof task !== "undefined" && task !== null && typeof task.spawn === "function") {
      task.spawn(fn);
      return;
    }
    Promise.resolve().then(fn);
  }

  let serverCache = null;
  let serverRead = false;
  function getServer() {
    if (given.server && typeof given.server.RequestAsync === "function") {
      return given.server;
    }
    if (!serverRead) {
      serverRead = true;
      try {
        serverCache = ctx.GetService("Server") || null;
      } catch (err) {
        serverCache = null;
      }
    }
    return serverCache && typeof serverCache.RequestAsync === "function" ? serverCache : null;
  }

  let filesCache = null;
  function getFiles() {
    if (given.files && typeof given.files.readConfig === "function") {
      return given.files;
    }
    if (given.fileService && typeof given.fileService.readConfig === "function") {
      return given.fileService;
    }
    if (!filesCache) {
      try {
        filesCache = filesLib.create(ctx);
      } catch (err) {
        filesCache = null;
      }
    }
    return filesCache;
  }

  function providerLabel(id) {
    if (state.providerLabels[id]) {
      return state.providerLabels[id];
    }
    const key = "provider." + id;
    const text = t(key);
    return text && text !== key ? text : String(id);
  }

  // Pause ids name the extractor with its prefix: "extract.firecrawl".
  function pauseLabel(id) {
    if (id.indexOf(model.EXTRACT_PREFIX) === 0) {
      return t("status.extractorLabel", { provider: providerLabel(id.slice(model.EXTRACT_PREFIX.length)) });
    }
    return providerLabel(id);
  }

  function knownSearchIds() {
    const ids = [];
    const seen = {};
    for (const id of state.providers) {
      if (id !== "hybrid" && !seen[id]) {
        seen[id] = true;
        ids.push(id);
      }
    }
    if (!seen.brave) {
      ids.push("brave");
    }
    return ids;
  }

  function providerKeyDescription(kind, id) {
    // Built-in search providers run inside OpenCode with the key connected there
    // (or keyless); only Brave reads this plugin's own key.
    if (kind === "search" && id !== "brave") {
      return id === "claude-agent" ? t("key.claudeLogin") : t("key.managedSearch");
    }
    const name = model.keyForProvider(kind === "extract" ? model.EXTRACT_PREFIX + id : id);
    const status = name ? model.keyStatusFromMap(state.keys, name) : "none";
    if (name && model.isConfigured(status)) {
      return t("key.configured");
    }
    const requirement = model.keyRequirement(id);
    if (requirement === "optional") {
      return t("key.freeLimited");
    }
    if (requirement === "required") {
      return t("key.needs");
    }
    return t("key.notRequired");
  }

  // Every read and write of the plugin's files goes through here, one at a time and in the order it was asked
  // for: two writes can never finish swapped, and a read sees the writes made before it.
  let queue = Promise.resolve();
  function enqueue(job) {
    const result = queue.then(job);
    queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  let pendingWrite = null;

  // Every change is saved at once. Changes made while a write waits its turn share it: only the last state is
  // written. The returned promise lets tests (and only tests) await the write.
  function persist() {
    state.cfg = model.normalizeConfig(state.cfg);
    cfgRevision += 1;
    changed.Fire();
    if (!pendingWrite) {
      pendingWrite = enqueue(() => {
        pendingWrite = null;
        return getFiles().writeConfig(state.cfg);
      }).then(
        () => setCfgError(undefined),
        () => setCfgError(t("error.saveConfig")),
      );
    }
    return pendingWrite;
  }

  function setCfgError(text) {
    if (state.cfgError !== text) {
      state.cfgError = text;
      changed.Fire();
    }
  }

  function setRetryError(text) {
    if (state.retryError !== text) {
      state.retryError = text;
      changed.Fire();
    }
  }

  // Applies an edit, unless what is on disk is unknown: saving then would replace the user's settings.
  function edit(change) {
    if (!state.cfgReady) {
      return Promise.resolve();
    }
    change(state.cfg);
    return persist();
  }

  // Providers the file does not mention are listed as off, which is what the server does with them. They reach
  // config.json with the first change the user makes, never from a load.
  function listKnown() {
    const lists = [
      [state.cfg.search, knownSearchIds(), "search"],
      [state.cfg.extract, model.EXTRACTOR_IDS, "extract"],
    ];
    for (const [list, ids, kind] of lists) {
      const known = list.length;
      model.mergeKnown(list, ids, kind);
      for (const entry of list.slice(known)) {
        entry.enabled = false;
      }
    }
  }

  function setLast(last) {
    state.last = last;
    const outdated = model.serverVersionWarning(last);
    state.serverRan = outdated ? outdated.ran : null;
    lastRevision += 1;
    watchRenewals();
  }

  // Redraws when the next pause ends while the page is open.
  let renewalTimer = null;
  function watchRenewals() {
    if (renewalTimer !== null) {
      clearTimeout(renewalTimer);
      renewalTimer = null;
    }
    const now = Date.now();
    let next = Infinity;
    for (const entry of pausedNow(now)) {
      next = Math.min(next, entry.until);
    }
    // Longer waits are picked up by the refresh on returning to the page.
    if (next - now <= RENEWAL_WATCH_MS) {
      renewalTimer = setTimeout(() => {
        renewalTimer = null;
        changed.Fire();
        watchRenewals();
      }, next - now + 50);
    }
  }

  function pausedNow(now) {
    const last = model.summarizeLast(state.last, now, state.retry);
    return last ? last.paused : [];
  }

  async function loadFiles() {
    const files = getFiles();
    if (!files) {
      state.cfgReady = false;
      return t("error.load");
    }
    // Taken now and not when the read's turn comes: a change made while it waits is written after it.
    const revision = { cfg: cfgRevision, last: lastRevision, retry: retryRevision };
    let read = null;
    try {
      read = await enqueue(() => files.readAll());
    } catch (err) {
      if (revision.cfg === cfgRevision) {
        state.cfgReady = false;
      }
      return t("error.load");
    }
    // A change made since then is newer than what was read.
    if (revision.cfg === cfgRevision) {
      state.cfgReady = read.config.value !== null;
      if (state.cfgReady) {
        state.cfg = read.config.value;
      }
    }
    state.keys = read.keys;
    state.keysReady = true;
    if (revision.retry === retryRevision) {
      state.retry = (read.retry.value && read.retry.value.providers) || {};
    }
    if (revision.last === lastRevision) {
      setLast(read.last.value);
    }
    if (read.config.state === "invalid") {
      return t("error.configInvalid");
    }
    if (read.secretsState === "invalid" || read.secretsState === "unreadable") {
      return t("error.secretsUnusable");
    }
    return read.config.state === "unreadable" ? t("error.load") : undefined;
  }

  async function loadProviders() {
    const server = getServer();
    if (!server) {
      state.serverPresent = false;
      return undefined;
    }
    try {
      const res = await server.RequestAsync("GET", "/api/websearch/provider");
      if (res && res.ok === false) {
        throw new Error("the provider list was refused");
      }
      const payload = res && res.json !== undefined ? res.json : res;
      state.providerLabels = model.extractProviderLabels(payload);
      state.providers = model.extractProviderIds(payload);
      state.serverPresent = state.providers.indexOf("hybrid") !== -1;
      return undefined;
    } catch (err) {
      state.serverPresent = false;
      return t("error.load");
    }
  }

  // Files and server are read at the same time and drawn together. Asked for again while running, it runs once
  // more at the end only when `again` says that what it is reading may already be out of date.
  let loadAgain = false;
  async function loadState(again) {
    if (state.loading) {
      loadAgain = loadAgain || again === true;
      return;
    }
    state.loading = true;
    state.loadError = undefined;
    changed.Fire();
    const errors = await Promise.all([loadFiles(), loadProviders()]);
    state.loadError = errors[0] !== undefined ? errors[0] : errors[1];
    listKnown();
    state.loaded = true;
    state.loading = false;
    loadedAt = Date.now();
    changed.Fire();
    if (loadAgain) {
      loadAgain = false;
      await loadState();
    }
  }

  function refresh(again) {
    spawn(() => loadState(again));
  }

  let appCache = null;
  let appRead = false;
  function getApp() {
    if (!appRead) {
      appRead = true;
      try {
        appCache = ctx.GetService("App") || null;
      } catch (err) {
        appCache = null;
      }
    }
    return appCache;
  }

  // Newer hosts put the plugin id before the page id: "hybrid-search.hybrid-search".
  function isHybridSettingsRoute(route) {
    if (!route || typeof route !== "object" || route.kind !== "settings") {
      return false;
    }
    return route.settingsPage === "hybrid-search" || route.settingsPage === "hybrid-search.hybrid-search";
  }

  // An unreadable route counts as being on the page: a load too many beats a page that never loads.
  function onPage() {
    const app = getApp();
    if (!app || typeof app.Route !== "function") {
      return true;
    }
    try {
      return isHybridSettingsRoute(app.Route());
    } catch (err) {
      return true;
    }
  }

  function connectHostSignal(signal, handler) {
    if (!signal || typeof signal.Connect !== "function") {
      return;
    }
    try {
      signal.Connect(handler);
    } catch (err) {
      // The host rejected this listener; the manual Refresh button still works.
    }
  }

  // The page loads when it is opened, and again when the server reconnects or when the window comes back after
  // a while. The host disconnects these when this plugin half goes away.
  function connectEvents() {
    const app = getApp();
    if (app) {
      connectHostSignal(app.RouteChanged, (route) => {
        if (isHybridSettingsRoute(route)) {
          refresh();
        }
      });
      connectHostSignal(app.VisibilityChanged, (visible) => {
        if (visible === true && Date.now() - loadedAt >= STALE_MS && onPage()) {
          refresh();
        }
      });
    }
    const server = getServer();
    if (server) {
      connectHostSignal(server.Connected, (connected) => {
        if (connected === true && onPage()) {
          refresh(true);
        }
      });
    }
    if (onPage()) {
      refresh();
    }
  }

  // Runs a key change in the queue and draws its outcome. `busy` is the map that marks the key while it runs.
  async function changeKey(name, busy, errorKey, job, done) {
    busy[name] = true;
    state.keyErrors[name] = undefined;
    changed.Fire();
    try {
      await enqueue(job);
      await done();
    } catch (err) {
      state.keyErrors[name] = t(err && err.reason === "secrets" ? "error.secretsUnusable" : errorKey);
    }
    busy[name] = false;
    changed.Fire();
  }

  // A provider whose pause was caused by this key is retried at once: the old key says nothing about the new one,
  // and a deleted key cannot be the exhausted one.
  async function liftForKey(name) {
    const paused = pausedNow(Date.now()).filter((entry) => model.keyForProvider(entry.id) === name);
    if (paused.length > 0) {
      await liftPauses(paused.map((entry) => entry.id));
    }
  }

  // A change to the file never hides an environment variable of the same name, which wins.
  async function setKeyStatus(name, status) {
    if (state.keysReady) {
      if (state.keys[name] !== "env") {
        state.keys[name] = status;
      }
      return;
    }
    try {
      state.keys = await enqueue(() => getFiles().keyStatus());
      state.keysReady = true;
    } catch (err) {
      state.keys[name] = status;
    }
  }

  async function saveKeyAction(name) {
    if (state.savingKeys[name]) {
      return;
    }
    const editor = keyEditors[name];
    const value = editor.Text().trim();
    const files = getFiles();
    if (value === "" || !files) {
      state.keyErrors[name] = t(value === "" ? "error.emptyKey" : "error.noFiles");
      changed.Fire();
      return;
    }
    await changeKey(name, state.savingKeys, "error.saveKey", () => files.saveKey(name, value), async () => {
      // Whatever was typed while it was being saved stays.
      if (editor.Text().trim() === value) {
        editor.SetText("");
      }
      await setKeyStatus(name, "file");
      await liftForKey(name);
    });
  }

  async function deleteKeyAction(name) {
    if (state.deletingKeys[name]) {
      return;
    }
    const files = getFiles();
    if (!files) {
      state.keyErrors[name] = t("error.noFiles");
      changed.Fire();
      return;
    }
    await changeKey(name, state.deletingKeys, "error.deleteKey", () => files.deleteKey(name), async () => {
      keyEditors[name].SetText("");
      await setKeyStatus(name, "none");
      await liftForKey(name);
    });
  }

  async function liftPauses(ids) {
    try {
      await enqueue(async () => {
        // Built inside the queue: a lift still waiting keeps what an earlier lift recorded.
        const next = Object.assign({}, state.retry);
        const at = Date.now();
        for (const id of ids) {
          next[id] = at;
        }
        await getFiles().writeRetry(next);
        state.retry = next;
        retryRevision += 1;
      });
      setRetryError(undefined);
    } catch (err) {
      setRetryError(t("error.retry"));
    }
    watchRenewals();
  }

  // Lifts a quota pause by hand, for providers whose plan was topped up before the date they had given.
  async function retryAction(id) {
    if (state.retrying[id]) {
      return;
    }
    state.retrying[id] = true;
    changed.Fire();
    await liftPauses([id]);
    state.retrying[id] = false;
    changed.Fire();
  }

  async function runTest() {
    if (state.testBusy) {
      return;
    }
    const query = queryEditor && typeof queryEditor.Text === "function" ? queryEditor.Text().trim() : "";
    if (query === "") {
      state.testError = t("test.empty");
      state.testResult = undefined;
      changed.Fire();
      return;
    }
    const server = getServer();
    if (!server) {
      state.testError = t("error.noServer");
      changed.Fire();
      return;
    }
    state.testBusy = true;
    state.testError = undefined;
    state.testResult = undefined;
    changed.Fire();
    let res = null;
    let failedStatus = null;
    try {
      res = await server.RequestAsync("POST", "/api/websearch", { query: query, providerID: "hybrid" });
    } catch (err) {
      failedStatus = 0;
    }
    const files = getFiles();
    try {
      if (files && typeof files.readLast === "function") {
        const last = await files.readLast();
        if (last) {
          setLast(last);
        }
      }
    } catch (err) {
      // The search answer still stands without a last.json summary.
    }
    if (failedStatus === null && res && res.ok === false) {
      failedStatus = typeof res.status === "number" ? res.status : 0;
    }
    if (failedStatus !== null) {
      state.testError =
        failedStatus > 0 ? t("test.failedStatus", { status: failedStatus }) : t("test.failed");
    } else {
      const payload = res && res.json !== undefined ? res.json : res;
      const ms =
        state.last && typeof state.last.ms === "number" ? state.last.ms : "-";
      state.testResult = {
        count: model.resultList(payload).length,
        firstTitle: model.firstTitle(payload),
        ms: ms,
      };
    }
    state.testBusy = false;
    changed.Fire();
  }

  function setMode(value) {
    return edit((cfg) => {
      cfg.mode = value === "single" || value === "fallback" ? value : "hybrid";
    });
  }

  function setSingle(value) {
    return edit((cfg) => {
      if (model.isValidId(value)) {
        cfg.single = value;
      }
    });
  }

  function listOf(cfg, kind) {
    return kind === "extract" ? cfg.extract : cfg.search;
  }

  function toggleEntry(kind, id, enabled) {
    return edit((cfg) => model.toggle(listOf(cfg, kind), id, enabled === true));
  }

  // By id: the row may have moved since it was drawn.
  function moveEntry(kind, id, delta) {
    return edit((cfg) => {
      const list = listOf(cfg, kind);
      model.move(list, list.findIndex((entry) => entry.id === id), delta);
    });
  }

  function setEnrich(value) {
    return edit((cfg) => {
      cfg.enrich = model.clampInt(Number(value), model.DEFAULTS.enrich, 0, 5);
    });
  }

  function setMaxContent(value) {
    return edit((cfg) => {
      cfg.maxContent = model.clampInt(Number(value), model.DEFAULTS.maxContent, 500, 20000);
    });
  }

  function refreshButton(prefix) {
    return ui.iconButton({
      key: prefix + "-refresh",
      icon: "refresh",
      variant: "ghost-muted",
      size: "small",
      label: t("action.refresh"),
      help: t("action.refresh"),
      disabled: state.loading,
      onPress: () => refresh(),
    });
  }

  function lastDescription() {
    const last = model.summarizeLast(state.last);
    if (!last) {
      return t("status.noLast");
    }
    const mode = last.mode !== "" ? t("mode." + last.mode) : "-";
    if (last.error) {
      return t("status.lastError", { mode: mode, ms: last.ms });
    }
    const base = t("status.last", {
      mode: mode,
      provider: last.used !== "" ? providerLabel(last.used) : "-",
      count: last.results,
      ms: last.ms,
    });
    return last.extract.length > 0
      ? base + " " + t("status.lastExtract", { extractors: last.extract.map(providerLabel).join(", ") })
      : base;
  }

  // The time alone when it is today; otherwise the day too, as the app writes it.
  function formatRenewal(until) {
    const today = new Date(until).toDateString() === new Date().toDateString();
    const service = getI18n();
    if (service && typeof service.Date === "function") {
      return service.Date(until, today ? "time" : "monthDayTime");
    }
    return new Date(until).toLocaleString();
  }

  // One row per pause: several badges beside the summary do not fit in a settings row.
  function pausedRows() {
    return pausedNow(Date.now()).map((entry) => {
      const id = entry.id;
      const provider = pauseLabel(id);
      const time = formatRenewal(entry.until);
      const badge =
        entry.kind === "transient"
          ? { key: "hs-paused-" + id, text: t("status.pausedTransient", { time: time }) }
          : { key: "hs-paused-" + id, text: t("status.pausedUntil", { time: time }), variant: "warning" };
      return ui.settingsRow(
        { id: "status-paused-" + id, title: provider, description: "" },
        ui.row({ key: "hs-paused-controls-" + id, gap: 6, align: "center" }, [
          ui.badge(badge),
          ui.button({
            key: "hs-retry-" + id,
            text: t("action.retry"),
            label: t("action.retryProvider", { provider: provider }),
            variant: "ghost",
            size: "small",
            loading: state.retrying[id] === true,
            onPress: () => retryAction(id),
          }),
        ]),
      );
    });
  }

  function statusSection() {
    const rows = [];
    if (!state.loaded) {
      rows.push(
        ui.settingsRow(
          { id: "status", title: t("status.loading"), description: "" },
          refreshButton("hs-status"),
        ),
      );
    } else if (!state.serverPresent) {
      rows.push(
        ui.settingsRow(
          { id: "status-missing", title: t("status.missingTitle"), description: t("status.missingDescription") },
          refreshButton("hs-status"),
        ),
      );
    } else {
      rows.push(
        ui.settingsRow(
          {
            id: "status-active",
            title: t("status.active"),
            description: lastDescription(),
          },
          refreshButton("hs-status"),
        ),
      );
      for (const row of pausedRows()) {
        rows.push(row);
      }
    }
    if (state.serverRan !== null) {
      const detail =
        state.serverRan === ""
          ? t("status.serverOlder", { page: model.VERSION })
          : t("status.serverOutdated", { ran: state.serverRan, page: model.VERSION });
      rows.push(
        ui.settingsRow(
          {
            id: "status-server-version",
            title: t("status.serverOutdatedTitle"),
            description: detail + " " + t("status.serverOutdatedHelp"),
          },
          ui.text("", { size: 12 }),
        ),
      );
    }
    if (state.cfgError !== undefined) {
      rows.push(
        ui.settingsRow(
          { id: "status-error", title: state.cfgError, description: "" },
          ui.text("", { size: 12 }),
        ),
      );
    } else if (state.retryError !== undefined) {
      rows.push(
        ui.settingsRow(
          { id: "status-retry-error", title: state.retryError, description: "" },
          ui.text("", { size: 12 }),
        ),
      );
    } else if (state.loadError !== undefined) {
      rows.push(
        ui.settingsRow(
          { id: "status-load-error", title: state.loadError, description: "" },
          ui.text("", { size: 12 }),
        ),
      );
    }
    return ui.settingsList({ key: "hs-status-list", title: t("status.title") }, rows);
  }

  function modeSection() {
    const rows = [
      ui.settingsRow(
        { id: "mode", title: t("mode.label"), description: t("mode.help") },
        ui.select({
          key: "hs-mode-select",
          value: state.cfg.mode,
          disabled: !state.cfgReady,
          options: [
            { value: "hybrid", label: t("mode.hybrid") },
            { value: "fallback", label: t("mode.fallback") },
            { value: "single", label: t("mode.single") },
          ],
          onChange: (event) => setMode(event && event.value),
        }),
      ),
    ];
    if (state.cfg.mode === "single") {
      const options = knownSearchIds().map((id) => ({ value: id, label: providerLabel(id) }));
      if (!options.some((option) => option.value === state.cfg.single)) {
        options.push({ value: state.cfg.single, label: providerLabel(state.cfg.single) });
      }
      rows.push(
        ui.settingsRow(
          { id: "single-provider", title: t("mode.singleProvider"), description: t("mode.singleHelp") },
          ui.select({
            key: "hs-single-select",
            value: state.cfg.single,
            disabled: !state.cfgReady,
            options: options,
            onChange: (event) => setSingle(event && event.value),
          }),
        ),
      );
    }
    return ui.settingsList({ key: "hs-mode-list", title: t("mode.title") }, rows);
  }

  function orderRow(kind, entry, index, list) {
    const prefix = kind === "extract" ? "hs-extract" : "hs-search";
    const id = entry.id;
    return ui.settingsRow(
      { id: prefix + "-" + id, title: providerLabel(id), description: providerKeyDescription(kind, id) },
      ui.row({ key: prefix + "-controls-" + id, gap: 4, align: "center" }, [
        ui.switch({
          key: prefix + "-sw-" + id,
          checked: entry.enabled === true,
          disabled: !state.cfgReady,
          label: String(id),
          onChange: (event) => toggleEntry(kind, id, event.checked),
        }),
        ui.iconButton({
          key: prefix + "-up-" + id,
          icon: "chevron-up",
          variant: "ghost-muted",
          size: "small",
          label: t("action.up"),
          help: t("action.up"),
          disabled: !state.cfgReady || index <= 0,
          onPress: () => moveEntry(kind, id, -1),
        }),
        ui.iconButton({
          key: prefix + "-down-" + id,
          icon: "chevron-down",
          variant: "ghost-muted",
          size: "small",
          label: t("action.down"),
          help: t("action.down"),
          disabled: !state.cfgReady || index >= list.length - 1,
          onPress: () => moveEntry(kind, id, 1),
        }),
      ]),
    );
  }

  function searchSection() {
    const rows = state.cfg.search.map((entry, index) => orderRow("search", entry, index, state.cfg.search));
    return ui.settingsList({ key: "hs-search-list", title: t("search.title") }, rows);
  }

  function extractSection() {
    const rows = state.cfg.extract.map((entry, index) =>
      orderRow("extract", entry, index, state.cfg.extract),
    );
    const enrichOptions = [0, 1, 2, 3, 4, 5].map((n) => ({ value: String(n), label: String(n) }));
    rows.push(
      ui.settingsRow(
        { id: "extract-enrich", title: t("extract.enrich"), description: t("extract.enrichHelp") },
        ui.select({
          key: "hs-enrich-select",
          value: String(state.cfg.enrich),
          disabled: !state.cfgReady,
          options: enrichOptions,
          onChange: (event) => setEnrich(event && event.value),
        }),
      ),
    );
    const maxOptions = [2000, 4000, 8000, 16000].map((n) => ({ value: String(n), label: String(n) }));
    if (!maxOptions.some((option) => option.value === String(state.cfg.maxContent))) {
      maxOptions.push({
        value: String(state.cfg.maxContent),
        label: String(state.cfg.maxContent),
      });
      maxOptions.sort((a, b) => Number(a.value) - Number(b.value));
    }
    rows.push(
      ui.settingsRow(
        { id: "extract-max-content", title: t("extract.maxContent"), description: t("extract.maxContentHelp") },
        ui.select({
          key: "hs-max-content-select",
          value: String(state.cfg.maxContent),
          disabled: !state.cfgReady,
          options: maxOptions,
          onChange: (event) => setMaxContent(event && event.value),
        }),
      ),
    );
    return ui.settingsList({ key: "hs-extract-list", title: t("extract.title") }, rows);
  }

  function keysSection() {
    const rows = [
      ui.settingsRow(
        { id: "keys-help", title: t("keys.helpTitle"), description: t("key.deleteHint") },
        refreshButton("hs-keys"),
      ),
    ];
    for (const name of model.KEYS) {
      const providerId = model.providerForKey(name);
      const status = model.keyStatusFromMap(state.keys, name);
      rows.push(
        ui.settingsRow(
          {
            id: "key-" + name,
            title: providerLabel(providerId || name),
            description: t("key." + status),
          },
          ui.row({ key: "hs-key-controls-" + name, gap: 6, align: "center", wrap: true }, [
            ui.field({
              key: "hs-key-field-" + name,
              editor: keyEditors[name],
              secure: true,
              label: t("field.key"),
              placeholder: t("field.placeholder"),
              help: t("field.help"),
              invalid: state.keyErrors[name] !== undefined,
              onSubmit: () => saveKeyAction(name),
            }),
            ui.button({
              key: "hs-key-save-" + name,
              text: t("action.save"),
              variant: "contrast",
              size: "small",
              loading: state.savingKeys[name] === true,
              onPress: () => saveKeyAction(name),
            }),
            ui.button({
              key: "hs-key-delete-" + name,
              text: t("action.delete"),
              variant: "ghost",
              size: "small",
              loading: state.deletingKeys[name] === true,
              disabled: status !== "file",
              onPress: () => deleteKeyAction(name),
            }),
          ]),
        ),
      );
      if (state.keyErrors[name] !== undefined) {
        rows.push(
          ui.settingsRow(
            { id: "key-error-" + name, title: state.keyErrors[name], description: "" },
            ui.text("", { size: 12 }),
          ),
        );
      }
    }
    return ui.settingsList({ key: "hs-keys-list", title: t("keys.title") }, rows);
  }

  function testSection() {
    const rows = [
      ui.settingsRow(
        { id: "test-query", title: t("test.query"), description: t("test.help") },
        ui.field({
          key: "hs-test-query-field",
          editor: queryEditor,
          label: t("test.query"),
          placeholder: t("test.placeholder"),
          onSubmit: () => runTest(),
        }),
      ),
      ui.settingsRow(
        { id: "test-run", title: t("test.runTitle"), description: "" },
        ui.row({ key: "hs-test-controls", gap: 6, align: "center" }, [
          ui.button({
            key: "hs-test-run-button",
            text: t("action.test"),
            variant: "contrast",
            size: "small",
            loading: state.testBusy,
            disabled: state.testBusy,
            onPress: () => runTest(),
          }),
          refreshButton("hs-test"),
        ]),
      ),
    ];
    if (state.testError !== undefined) {
      rows.push(
        ui.settingsRow(
          { id: "test-error", title: state.testError, description: "" },
          ui.text("", { size: 12 }),
        ),
      );
    }
    if (state.testResult !== undefined) {
      rows.push(
        ui.settingsRow(
          {
            id: "test-result",
            title: t("test.result", { count: state.testResult.count, ms: state.testResult.ms }),
            description:
              state.testResult.firstTitle !== ""
                ? t("test.firstTitle", { title: state.testResult.firstTitle })
                : "",
          },
          ui.text("", { size: 12 }),
        ),
      );
    }
    return ui.settingsList({ key: "hs-test-list", title: t("test.title") }, rows);
  }

  function drawPage() {
    const children = [
      ui.text(t("page.intro"), { size: 12, color: "text-weak", wrap: true }),
      statusSection(),
      modeSection(),
      searchSection(),
    ];
    if (state.cfg.mode === "hybrid") {
      children.push(extractSection());
    }
    children.push(keysSection());
    children.push(testSection());
    return ui.col({ key: "hybrid-search-settings", gap: 16, pb: 24 }, children);
  }

  // The page draws `state` (every change to it fires `changed`), its texts and the pauses still running, whose
  // dates depend on what day it is.
  // Field text belongs to the editors, which redraw on their own.
  function render(view) {
    const service = getI18n();
    const locale = service && typeof service.Locale === "function" ? service.Locale().id : "";
    const paused = pausedNow(Date.now()).length;
    const day = paused > 0 ? new Date().toDateString() : "";
    const version = [changed.Version(), locale, view.dark, paused, day].join("|");
    return view.Memo("hybrid-search-page", version, drawPage);
  }

  const entries = [
    { id: "status", title: t("status.title") },
    { id: "mode", title: t("mode.title") },
    { id: "search", title: t("search.title") },
    { id: "extract", title: t("extract.title") },
    { id: "keys", title: t("keys.title") },
    { id: "test", title: t("test.title") },
  ];

  connectEvents();

  return {
    t: t,
    render: render,
    entries: entries,
    // For tests.
    _actions: {
      saveKey: saveKeyAction,
      deleteKey: deleteKeyAction,
      runTest: runTest,
      refresh: refresh,
      loadState: loadState,
      retry: retryAction,
      setMode: setMode,
      setSingle: setSingle,
      toggleEntry: toggleEntry,
      moveEntry: moveEntry,
    },
    _state: state,
    _editors: { keys: keyEditors, query: queryEditor },
  };
}

module.exports = { create: create };
