"use strict";

// Pure config model shared in shape with the server component (DESIGN.md).
// No host calls here: normalization, list moves and key-status helpers only.

const KEYS = [
  "BRAVE_SEARCH_API_KEY",
  "FIRECRAWL_API_KEY",
  "JINA_API_KEY",
  "TINYFISH_API_KEY",
  "TAVILY_API_KEY",
];

const EXTRACTOR_IDS = ["firecrawl", "jina", "tavily", "tinyfetch"];

// Pause id of an extractor in cooldowns.json, retry.json and last.json cooldowns.
const EXTRACT_PREFIX = "extract.";

const VERSION = "0.5.0";

const ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

function cloneList(list) {
  return (list || []).map((entry) => ({ id: entry.id, enabled: entry.enabled === true }));
}

const DEFAULTS = {
  version: 1,
  mode: "hybrid",
  single: "exa",
  search: [
    { id: "brave", enabled: true },
    { id: "tavily", enabled: true },
    { id: "exa", enabled: true },
  ],
  extract: [
    { id: "firecrawl", enabled: true },
    { id: "jina", enabled: true },
    { id: "tavily", enabled: false },
    { id: "tinyfetch", enabled: false },
  ],
  enrich: 3,
  maxContent: 4000,
  timeoutMs: 8000,
  maxResults: 8,
};

function cloneDefaults() {
  return {
    version: 1,
    mode: DEFAULTS.mode,
    single: DEFAULTS.single,
    search: cloneList(DEFAULTS.search),
    extract: cloneList(DEFAULTS.extract),
    enrich: DEFAULTS.enrich,
    maxContent: DEFAULTS.maxContent,
    timeoutMs: DEFAULTS.timeoutMs,
    maxResults: DEFAULTS.maxResults,
  };
}

function isValidId(id) {
  return typeof id === "string" && ID_PATTERN.test(id) && id !== "hybrid";
}

function clampInt(value, fallback, min, max) {
  const n = typeof value === "number" ? value : NaN;
  if (!Number.isFinite(n)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function normalizeList(rawList, fallbackList) {
  if (!Array.isArray(rawList)) {
    return cloneList(fallbackList);
  }
  const seen = {};
  const out = [];
  for (const entry of rawList) {
    if (!entry || typeof entry !== "object") {
      continue;
    }
    const id = entry.id;
    if (!isValidId(id) || seen[id]) {
      continue;
    }
    seen[id] = true;
    out.push({ id: id, enabled: entry.enabled === true });
  }
  return out.length > 0 ? out : cloneList(fallbackList);
}

function normalizeConfig(raw) {
  let parsed = raw;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch (err) {
      parsed = null;
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return cloneDefaults();
  }
  const mode =
    parsed.mode === "single" || parsed.mode === "fallback" || parsed.mode === "hybrid"
      ? parsed.mode
      : "hybrid";
  return {
    version: 1,
    mode: mode,
    single: isValidId(parsed.single) ? parsed.single : DEFAULTS.single,
    search: normalizeList(parsed.search, DEFAULTS.search),
    extract: normalizeList(parsed.extract, DEFAULTS.extract),
    enrich: clampInt(parsed.enrich, DEFAULTS.enrich, 0, 5),
    maxContent: clampInt(parsed.maxContent, DEFAULTS.maxContent, 500, 20000),
    timeoutMs: clampInt(parsed.timeoutMs, DEFAULTS.timeoutMs, 1000, 30000),
    maxResults: clampInt(parsed.maxResults, DEFAULTS.maxResults, 1, 10),
  };
}

// Swaps the entry at index with the one delta places away, in place.
// Out-of-range moves are ignored. Returns the same list.
function move(list, index, delta) {
  if (!Array.isArray(list)) {
    return list;
  }
  const from = Math.trunc(Number(index));
  const step = Math.trunc(Number(delta));
  if (!Number.isFinite(from) || !Number.isFinite(step) || step === 0) {
    return list;
  }
  const to = from + step;
  if (from < 0 || from >= list.length || to < 0 || to >= list.length) {
    return list;
  }
  const item = list[from];
  list[from] = list[to];
  list[to] = item;
  return list;
}

function toggle(list, id, enabled) {
  if (!Array.isArray(list)) {
    return list;
  }
  for (const entry of list) {
    if (entry && entry.id === id) {
      entry.enabled = enabled === true;
      break;
    }
  }
  return list;
}

function defaultsForKind(kind, list) {
  if (kind === "extract") {
    return DEFAULTS.extract;
  }
  if (kind === "search") {
    return DEFAULTS.search;
  }
  // No kind given: infer from extract-only ids already in the list.
  const ids = (list || []).map((entry) => entry && entry.id);
  const looksExtract = ids.some((id) => id === "firecrawl" || id === "jina" || id === "tinyfetch");
  return looksExtract ? DEFAULTS.extract : DEFAULTS.search;
}

function defaultEnabled(id, kind, list) {
  const defaults = defaultsForKind(kind, list);
  for (const entry of defaults) {
    if (entry.id === id) {
      return entry.enabled === true;
    }
  }
  return false;
}

// Appends ids not already present, in order. New ids are disabled unless the
// chosen DEFAULTS list enables them. Accepts strings or provider objects.
function mergeKnown(list, ids, kind) {
  const target = Array.isArray(list) ? list : [];
  if (!Array.isArray(ids)) {
    return target;
  }
  const present = {};
  for (const entry of target) {
    if (entry && typeof entry.id === "string") {
      present[entry.id] = true;
    }
  }
  for (const raw of ids) {
    const id = typeof raw === "string" ? raw : raw && (raw.id || raw.providerID || raw.provider);
    if (!isValidId(id) || present[id]) {
      continue;
    }
    present[id] = true;
    target.push({ id: id, enabled: defaultEnabled(id, kind, target) });
  }
  return target;
}

// Pause id -> the one secrets.json / env key that belongs to it. Only the Brave search is this plugin's own
// among search providers; every extractor is. Bare search ids (firecrawl, tavily, ...) are managed by OpenCode.
const KEY_BY_PROVIDER = {
  brave: "BRAVE_SEARCH_API_KEY",
  "extract.firecrawl": "FIRECRAWL_API_KEY",
  "extract.jina": "JINA_API_KEY",
  "extract.tinyfetch": "TINYFISH_API_KEY",
  "extract.tavily": "TAVILY_API_KEY",
};

const PROVIDER_BY_KEY = {
  BRAVE_SEARCH_API_KEY: "brave",
  FIRECRAWL_API_KEY: "firecrawl",
  JINA_API_KEY: "jina",
  TINYFISH_API_KEY: "tinyfish",
  TAVILY_API_KEY: "tavily",
};

function keyForProvider(providerId) {
  return Object.prototype.hasOwnProperty.call(KEY_BY_PROVIDER, providerId)
    ? KEY_BY_PROVIDER[providerId]
    : null;
}

function providerForKey(name) {
  return Object.prototype.hasOwnProperty.call(PROVIDER_BY_KEY, name) ? PROVIDER_BY_KEY[name] : null;
}

function isKnownKey(name) {
  return KEYS.indexOf(name) !== -1;
}

// env wins over file, mirroring the server priority. Coerces truthiness only.
function keyStatusFor(envHas, fileHas) {
  if (envHas === true) {
    return "env";
  }
  return fileHas === true ? "file" : "none";
}

function keyStatusFromMap(map, name) {
  const status = map && typeof map === "object" ? map[name] : undefined;
  return status === "env" || status === "file" ? status : "none";
}

function isConfigured(status) {
  return status === "env" || status === "file";
}

// Search / extract providers that work without their own key, in limited form.
const FREE_WITHOUT_KEY = {
  exa: true,
  jina: true,
  tavily: true,
  tinyfish: true,
};

const KEY_REQUIRED = {
  brave: true,
  firecrawl: true,
  tinyfetch: true,
};

function keyRequirement(providerId) {
  if (KEY_REQUIRED[providerId]) {
    return "required";
  }
  if (FREE_WITHOUT_KEY[providerId]) {
    return "optional";
  }
  return "managed";
}

// Paused providers from last.json: search.paused (skipped) and cooldowns
// (active at the end of the search), deduplicated by id keeping the later
// renewal. Only ids and renewal timestamps are kept, never a reason text.
// With `now`, pauses already over are left out, and so are those lifted by
// hand (`retry`: id -> when) since that search.
function summarizePaused(last, now, retry) {
  const search = last.search && typeof last.search === "object" ? last.search : null;
  const byId = {};
  const order = [];
  function add(entry) {
    if (!entry || typeof entry !== "object") {
      return;
    }
    const id = typeof entry.id === "string" && ID_PATTERN.test(entry.id) ? entry.id : null;
    const until = typeof entry.until === "number" ? entry.until : NaN;
    if (!id || !Number.isFinite(until) || until <= 0) {
      return;
    }
    // Missing or unknown kinds are quota pauses, as they were before kinds existed.
    const kind = entry.kind === "transient" ? "transient" : "quota";
    if (!Object.prototype.hasOwnProperty.call(byId, id)) {
      order.push(id);
      byId[id] = { until: until, kind: kind };
    } else if (until > byId[id].until) {
      byId[id] = { until: until, kind: kind };
    }
  }
  if (search && Array.isArray(search.paused)) {
    for (const entry of search.paused) {
      add(entry);
    }
  }
  if (Array.isArray(last.cooldowns)) {
    for (const entry of last.cooldowns) {
      add(entry);
    }
  }
  const searchedAt = typeof last.at === "number" ? last.at : 0;
  return order
    .filter((id) => typeof now !== "number" || (byId[id].until > now && !(retry && retry[id] > searchedAt)))
    .map((id) => {
      const entry = byId[id];
      // Quota entries keep their old shape (no kind); transient ones say so.
      return entry.kind === "transient"
        ? { id: id, until: entry.until, kind: "transient" }
        : { id: id, until: entry.until };
    });
}

// The server component that ran the last search, when last.json exists, holds a search, and its "version" is
// missing or differs from this page's. Returns null when there is nothing to warn about, else { ran } where ran
// is that version and "" means it recorded none.
function serverVersionWarning(last) {
  if (!last || typeof last !== "object" || Array.isArray(last)) {
    return null;
  }
  const search = last.search && typeof last.search === "object" && !Array.isArray(last.search) ? last.search : null;
  if (!search) {
    return null;
  }
  const ran = typeof last.version === "string" ? last.version : "";
  return ran === VERSION ? null : { ran: ran };
}

// Fields of last.json the page shows (ids, counts, timings; never a query or URL).
// Returns null when there is nothing usable; the page phrases it through i18n.
function summarizeLast(last, now, retry) {
  if (!last || typeof last !== "object" || Array.isArray(last)) {
    return null;
  }
  const used = last.search && typeof last.search === "object" ? last.search.used : null;
  const extract = [];
  if (Array.isArray(last.extract)) {
    for (const entry of last.extract) {
      if (entry && typeof entry.id === "string") {
        extract.push(entry.id);
      }
    }
  }
  const paused = summarizePaused(last, now, retry);
  const out = {
    mode: typeof last.mode === "string" ? last.mode : "",
    used: typeof used === "string" ? used : "",
    results: typeof last.results === "number" && Number.isFinite(last.results) ? last.results : 0,
    ms: typeof last.ms === "number" && Number.isFinite(last.ms) ? Math.trunc(last.ms) : 0,
    extract: extract,
    paused: paused,
    error: Boolean(last.error),
  };
  return out.mode === "" && out.used === "" && !out.error && out.paused.length === 0 ? null : out;
}

// Accepts every result shape the server is known to return.
function resultList(payload) {
  if (Array.isArray(payload)) {
    return payload;
  }
  if (!payload || typeof payload !== "object") {
    return [];
  }
  if (Array.isArray(payload.results)) {
    return payload.results;
  }
  if (Array.isArray(payload.data)) {
    return payload.data;
  }
  if (payload.data && Array.isArray(payload.data.results)) {
    return payload.data.results;
  }
  return [];
}

function firstTitle(payload) {
  const list = resultList(payload);
  if (list.length === 0) {
    return "";
  }
  const first = list[0];
  return first && typeof first.title === "string" ? first.title : "";
}

function providerRows(payload) {
  if (Array.isArray(payload)) {
    return payload;
  }
  return payload && Array.isArray(payload.data) ? payload.data : [];
}

// Provider id -> the name the server gives it, for those that have one.
function extractProviderLabels(payload) {
  const labels = {};
  for (const item of providerRows(payload)) {
    const id = item && typeof item === "object" ? item.id || item.providerID || item.provider : undefined;
    if (typeof id === "string" && typeof item.name === "string" && item.name !== "") {
      labels[id] = item.name;
    }
  }
  return labels;
}

// Provider ids out of a GET /api/websearch/provider payload: array, {data:[...]},
// string ids or {id|providerID, name} objects. "hybrid" is kept if present.
function extractProviderIds(payload) {
  const list = providerRows(payload);
  const out = [];
  const seen = {};
  for (const item of list) {
    const id = typeof item === "string" ? item : item && (item.id || item.providerID || item.provider);
    if (typeof id !== "string" || id === "" || seen[id]) {
      continue;
    }
    seen[id] = true;
    out.push(id);
  }
  return out;
}

module.exports = {
  VERSION: VERSION,
  EXTRACT_PREFIX: EXTRACT_PREFIX,
  KEYS: KEYS,
  EXTRACTOR_IDS: EXTRACTOR_IDS,
  DEFAULTS: DEFAULTS,
  cloneDefaults: cloneDefaults,
  isValidId: isValidId,
  clampInt: clampInt,
  normalizeConfig: normalizeConfig,
  move: move,
  toggle: toggle,
  mergeKnown: mergeKnown,
  keyForProvider: keyForProvider,
  providerForKey: providerForKey,
  isKnownKey: isKnownKey,
  keyStatusFor: keyStatusFor,
  keyStatusFromMap: keyStatusFromMap,
  isConfigured: isConfigured,
  keyRequirement: keyRequirement,
  summarizeLast: summarizeLast,
  serverVersionWarning: serverVersionWarning,
  resultList: resultList,
  firstTitle: firstTitle,
  extractProviderIds: extractProviderIds,
  extractProviderLabels: extractProviderLabels,
};
