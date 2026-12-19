"use strict";

// Settings page for Hybrid Search: status, mode, ordered search providers,
// ordered extractors (hybrid mode only), keys and a test search.
//
// render never awaits: file and server reads run in a spawned task and the
// page redraws on the `changed` signal, as in nyx-media. Key values are
// never drawn; only their status word is.

const ui = require("@opencode/ui");
const model = require("./model");
const filesLib = require("./files");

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
    providersLoaded: false,
    serverPresent: undefined,
    last: null,
    keys: {},
    loaded: false,
    loading: false,
    loadError: undefined,
    cfgError: undefined,
    keyErrors: {},
    savingKeys: {},
    deletingKeys: {},
    testBusy: false,
    testError: undefined,
    testResult: undefined,
  };

  let i18n = null;
  let i18nRead = false;
  function t(key, args) {
    if (!i18nRead) {
      i18nRead = true;
      try {
        i18n = ctx.GetService("I18n");
      } catch (err) {
        i18n = null;
      }
    }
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

  function message(error) {
    return error && typeof error.message === "string" && error.message !== ""
      ? error.message
      : String(error);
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
    const name = model.keyForProvider(id);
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

  // Every change is written through immediately; the returned promise lets
  // tests (and only tests) await the write.
  function persist() {
    state.cfg = model.normalizeConfig(state.cfg);
    const files = getFiles();
    changed.Fire();
    if (!files || typeof files.writeConfig !== "function") {
      state.cfgError = t("error.noFiles");
      changed.Fire();
      return Promise.resolve();
    }
    return Promise.resolve(files.writeConfig(state.cfg)).then(
      () => {
        state.cfgError = undefined;
        changed.Fire();
      },
      () => {
        state.cfgError = t("error.saveConfig");
        changed.Fire();
      },
    );
  }

  async function loadState() {
    if (state.loading) {
      return;
    }
    state.loading = true;
    let merged = false;
    const files = getFiles();
    try {
      if (files && typeof files.readConfig === "function") {
        state.cfg = model.normalizeConfig(await files.readConfig());
      }
    } catch (err) {
      state.loadError = t("error.load");
    }
    const server = getServer();
    if (!server) {
      state.providersLoaded = true;
      state.serverPresent = false;
    } else {
      try {
        const res = await server.RequestAsync("GET", "/api/websearch/provider");
        const payload = res && res.json !== undefined ? res.json : res;
        const rawList = Array.isArray(payload)
          ? payload
          : payload && Array.isArray(payload.data)
            ? payload.data
            : [];
        const labels = {};
        for (const item of rawList) {
          if (item && typeof item === "object") {
            const id = item.id || item.providerID || item.provider;
            if (typeof id === "string" && typeof item.name === "string" && item.name !== "") {
              labels[id] = item.name;
            }
          }
        }
        state.providerLabels = labels;
        state.providers = model.extractProviderIds(payload);
        state.providersLoaded = true;
        state.serverPresent = state.providers.indexOf("hybrid") !== -1;
        const beforeSearch = state.cfg.search.length;
        const beforeExtract = state.cfg.extract.length;
        model.mergeKnown(state.cfg.search, knownSearchIds(), "search");
        model.mergeKnown(state.cfg.extract, model.EXTRACTOR_IDS, "extract");
        merged = state.cfg.search.length !== beforeSearch || state.cfg.extract.length !== beforeExtract;
      } catch (err) {
        state.providersLoaded = true;
        state.serverPresent = false;
        state.loadError = t("error.load");
      }
    }
    try {
      if (files && typeof files.readLast === "function") {
        state.last = await files.readLast();
      }
    } catch (err) {
      state.last = null;
    }
    try {
      if (files && typeof files.keyStatus === "function") {
        state.keys = await files.keyStatus();
      }
    } catch (err) {
      state.keys = {};
    }
    state.loaded = true;
    state.loading = false;
    if (merged && files && typeof files.writeConfig === "function") {
      try {
        await files.writeConfig(model.normalizeConfig(state.cfg));
      } catch (err) {
        state.cfgError = t("error.saveConfig");
      }
    }
    changed.Fire();
  }

  function wantLoad() {
    if (!state.loaded && !state.loading) {
      state.loading = true;
      spawn(async () => {
        state.loading = false;
        await loadState();
      });
    }
  }

  function refresh() {
    if (state.loading) {
      return;
    }
    state.loaded = false;
    state.providersLoaded = false;
    wantLoad();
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

  function isHybridSettingsRoute(route) {
    return Boolean(route && typeof route === "object" && route.kind === "settings" && route.settingsPage === "hybrid-search");
  }

  // Refresh only while this settings page is the current route when the host
  // exposes App.Route(); without it, refresh is harmless.
  function refreshIfOnPage() {
    const app = getApp();
    if (app && typeof app.Route === "function") {
      try {
        if (!isHybridSettingsRoute(app.Route())) {
          return;
        }
      } catch (err) {
        // Fall through to refresh: an unreadable route must not block it.
      }
    }
    refresh();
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

  // Coming back to the page, the window becoming visible or the server
  // reconnecting reloads config, providers, keys and last.json. The host
  // disconnects these connections when this plugin half goes away.
  try {
    const app = getApp();
    if (app) {
      connectHostSignal(app.RouteChanged, (route) => {
        if (isHybridSettingsRoute(route)) {
          refresh();
        }
      });
      connectHostSignal(app.VisibilityChanged, (visible) => {
        if (visible === true) {
          refreshIfOnPage();
        }
      });
    }
    const serverForEvents = getServer();
    if (serverForEvents) {
      connectHostSignal(serverForEvents.Connected, (connected) => {
        if (connected === true) {
          refreshIfOnPage();
        }
      });
    }
  } catch (err) {
    // Auto-refresh is best effort; the page still loads and refreshes manually.
  }

  async function reloadKeys() {
    const files = getFiles();
    if (files && typeof files.keyStatus === "function") {
      state.keys = await files.keyStatus();
    }
  }

  function saveKeyAction(name) {
    return (async () => {
      if (state.savingKeys[name]) {
        return;
      }
      const editor = keyEditors[name];
      const value = editor && typeof editor.Text === "function" ? editor.Text().trim() : "";
      if (value === "") {
        state.keyErrors[name] = t("error.emptyKey");
        changed.Fire();
        return;
      }
      const files = getFiles();
      if (!files || typeof files.saveKey !== "function") {
        state.keyErrors[name] = t("error.noFiles");
        changed.Fire();
        return;
      }
      state.savingKeys[name] = true;
      state.keyErrors[name] = undefined;
      changed.Fire();
      try {
        await files.saveKey(name, value);
        if (editor && typeof editor.SetText === "function") {
          editor.SetText("");
        }
        try {
          await reloadKeys();
        } catch (err) {
          state.keys[name] = "file";
        }
      } catch (err) {
        state.keyErrors[name] = t("error.saveKey");
      }
      state.savingKeys[name] = false;
      changed.Fire();
    })();
  }

  function deleteKeyAction(name) {
    return (async () => {
      if (state.deletingKeys[name]) {
        return;
      }
      const files = getFiles();
      if (!files || typeof files.deleteKey !== "function") {
        state.keyErrors[name] = t("error.noFiles");
        changed.Fire();
        return;
      }
      state.deletingKeys[name] = true;
      state.keyErrors[name] = undefined;
      changed.Fire();
      try {
        await files.deleteKey(name);
        const editor = keyEditors[name];
        if (editor && typeof editor.SetText === "function") {
          editor.SetText("");
        }
        try {
          await reloadKeys();
        } catch (err) {
          state.keys[name] = "none";
        }
      } catch (err) {
        state.keyErrors[name] = t("error.deleteKey");
      }
      state.deletingKeys[name] = false;
      changed.Fire();
    })();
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
          state.last = last;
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
    state.cfg.mode = value === "single" || value === "fallback" ? value : "hybrid";
    return persist();
  }

  function setSingle(value) {
    if (model.isValidId(value)) {
      state.cfg.single = value;
    }
    return persist();
  }

  function toggleEntry(kind, id, enabled) {
    const list = kind === "extract" ? state.cfg.extract : state.cfg.search;
    model.toggle(list, id, enabled === true);
    return persist();
  }

  function moveEntry(kind, index, delta) {
    const list = kind === "extract" ? state.cfg.extract : state.cfg.search;
    model.move(list, index, delta);
    return persist();
  }

  function setEnrich(value) {
    state.cfg.enrich = model.clampInt(Number(value), model.DEFAULTS.enrich, 0, 5);
    return persist();
  }

  function setMaxContent(value) {
    state.cfg.maxContent = model.clampInt(Number(value), model.DEFAULTS.maxContent, 500, 20000);
    return persist();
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

  function formatRenewal(until) {
    const date = new Date(until);
    if (!Number.isFinite(date.getTime())) {
      return "-";
    }
    try {
      return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    } catch (err) {
      return date.toISOString();
    }
  }

  function pausedBadges() {
    const last = model.summarizeLast(state.last);
    if (!last || last.paused.length === 0) {
      return [];
    }
    return last.paused.map((entry) =>
      ui.badge({
        key: "hs-paused-" + entry.id,
        text: t("status.pausedUntil", {
          provider: providerLabel(entry.id),
          time: formatRenewal(entry.until),
        }),
        variant: "warning",
      }),
    );
  }

  function statusSection() {
    const rows = [];
    if (!state.providersLoaded) {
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
      const controls = pausedBadges();
      controls.push(refreshButton("hs-status"));
      rows.push(
        ui.settingsRow(
          {
            id: "status-active",
            title: t("status.active"),
            description: lastDescription(),
          },
          controls.length === 1
            ? controls[0]
            : ui.row({ key: "hs-status-controls", gap: 6, align: "center", wrap: true }, controls),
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
          label: String(id),
          onChange: (event) => {
            const checked =
              event && typeof event.checked === "boolean" ? event.checked : entry.enabled !== true;
            toggleEntry(kind, id, checked);
          },
        }),
        ui.iconButton({
          key: prefix + "-up-" + id,
          icon: "chevron-up",
          variant: "ghost-muted",
          size: "small",
          label: t("action.up"),
          help: t("action.up"),
          disabled: index <= 0,
          onPress: () => moveEntry(kind, index, -1),
        }),
        ui.iconButton({
          key: prefix + "-down-" + id,
          icon: "chevron-down",
          variant: "ghost-muted",
          size: "small",
          label: t("action.down"),
          help: t("action.down"),
          disabled: index >= list.length - 1,
          onPress: () => moveEntry(kind, index, 1),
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

  function render(_view) {
    const _ = changed.Version();
    wantLoad();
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

  const entries = [
    { id: "status", title: t("status.title") },
    { id: "mode", title: t("mode.title") },
    { id: "search", title: t("search.title") },
    { id: "extract", title: t("extract.title") },
    { id: "keys", title: t("keys.title") },
    { id: "test", title: t("test.title") },
  ];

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
      persist: persist,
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
