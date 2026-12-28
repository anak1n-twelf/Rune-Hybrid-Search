// Hybrid Search core: config, routing and extractors for OpenCode.
// No dependencies. Keys come from env or secrets.json in configDir().

import { createHash, randomUUID } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const BRAVE_ENDPOINT = "https://api.search.brave.com/res/v1/web/search"
const FIRECRAWL_SCRAPE = "https://api.firecrawl.dev/v2/scrape"
const JINA_READER = "https://r.jina.ai/"
const TAVILY_EXTRACT = "https://api.tavily.com/extract"
const TINYFETCH_ENDPOINT = "https://api.fetch.tinyfish.ai"

export const VERSION = "0.5.0"

export const SEARCH_TIMEOUT_MS = 25000
export const DEFAULT_QUOTA_COOLDOWN_MS = 60 * 60 * 1000
// No plan renews less often than monthly: a later date is a provider error, never a reason to pause for years.
export const MAX_COOLDOWN_MS = 35 * 24 * 60 * 60 * 1000
const TRANSIENT_KIND = "transient"
const TRANSIENT_RATE_LIMIT_MS = 60 * 1000
const TRANSIENT_MIN_MS = 1000
const TRANSIENT_MAX_MS = 60 * 60 * 1000
const TRANSIENT_SERVER_MS = 2 * 60 * 1000
const TRANSIENT_AUTH_MS = 15 * 60 * 1000
const EXTRACT_PAUSE_PREFIX = "extract."
const KEY_MARK_RE = /^(?:none|[0-9a-f]{16})$/
// Provider ids this plugin calls itself -> the key each one uses. Extractors use "extract." + id as pause id.
const COOLDOWN_KEYS = {
  brave: "BRAVE_SEARCH_API_KEY",
  firecrawl: "FIRECRAWL_API_KEY",
  jina: "JINA_API_KEY",
  tavily: "TAVILY_API_KEY",
  tinyfetch: "TINYFISH_API_KEY",
}

const ALLOWED_KEYS = new Set([
  "BRAVE_SEARCH_API_KEY",
  "FIRECRAWL_API_KEY",
  "JINA_API_KEY",
  "TINYFISH_API_KEY",
  "TAVILY_API_KEY",
])

const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/
const MODES = new Set(["single", "fallback", "hybrid"])

const WORD = (source) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${source})(?![\\p{L}\\p{N}])`, "iu")
const DAY = WORD("hoy|today|tonight|right\\s+now|ahora\\s+mismo|última\\s+hora|ultima\\s+hora|breaking|just\\s+in|en\\s+vivo|en\\s+directo|minuto\\s+a\\s+minuto|this\\s+morning")
const WEEK = WORD("noticias?|news|últimas|ultimas|últimos|ultimos|semana|headlines?|titulares?")
const MONTH = WORD("release\\s+dates?|release\\s+notes|changelog|lanzamiento|fecha\\s+de\\s+lanzamiento|cu[aá]ndo\\s+sale|estreno|available\\s+now")

export const DEFAULTS = {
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
}

// --- config ---

export function configDir() {
  const env = process.env.HYBRID_SEARCH_DIR
  if (typeof env === "string" && env.trim().length > 0) return env.trim()
  return join(homedir(), ".config", "opencode", "hybrid-search")
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function cloneDefaults() {
  return JSON.parse(JSON.stringify(DEFAULTS))
}

function intInRange(value, fallback, min, max) {
  let n
  if (typeof value === "number") n = value
  else if (typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value.trim())) n = Number(value.trim())
  else return fallback
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

function normalizeProviderList(value, fallbackList) {
  if (!Array.isArray(value)) return fallbackList.map((e) => ({ ...e }))
  const seen = new Set()
  const out = []
  for (const entry of value) {
    if (!isRecord(entry)) continue
    const id = typeof entry.id === "string" ? entry.id.trim() : ""
    if (!ID_RE.test(id) || id === "hybrid" || seen.has(id)) continue
    seen.add(id)
    out.push({ id, enabled: entry.enabled === true })
  }
  // An empty or all-invalid list falls back to the defaults (same rule as the UI model).
  return out.length > 0 ? out : fallbackList.map((e) => ({ ...e }))
}

export function normalizeConfig(raw) {
  if (!isRecord(raw)) return cloneDefaults()
  const single = typeof raw.single === "string" ? raw.single.trim() : ""
  return {
    version: 1,
    mode: MODES.has(raw.mode) ? raw.mode : "hybrid",
    // "hybrid" is a valid id string here; the router treats it as fallback.
    single: ID_RE.test(single) ? single : DEFAULTS.single,
    search: normalizeProviderList(raw.search, DEFAULTS.search),
    extract: normalizeProviderList(raw.extract, DEFAULTS.extract),
    enrich: intInRange(raw.enrich, DEFAULTS.enrich, 0, 5),
    maxContent: intInRange(raw.maxContent, DEFAULTS.maxContent, 500, 20000),
    timeoutMs: intInRange(raw.timeoutMs, DEFAULTS.timeoutMs, 1000, 30000),
    maxResults: intInRange(raw.maxResults, DEFAULTS.maxResults, 1, 10),
  }
}

// JSON files may be edited by hand (Notepad adds a BOM).
function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""))
}

// Read on every call: config changes apply without restarting the server.
export function loadConfig() {
  try {
    return normalizeConfig(readJson(join(configDir(), "config.json")))
  } catch {
    return cloneDefaults()
  }
}

// Reads secrets.json at most once: one search looks keys up for every URL and extractor.
function keyReader() {
  let secrets
  return (name) => {
    if (!ALLOWED_KEYS.has(name)) return undefined
    if (process.env[name]) return process.env[name]
    if (secrets === undefined) {
      try {
        secrets = readJson(join(configDir(), "secrets.json"))
      } catch {
        secrets = null
      }
    }
    const value = secrets?.[name]
    return typeof value === "string" && value.length > 0 ? value : undefined
  }
}

export function apiKey(name) {
  return keyReader()(name)
}

// Windows refuses a rename for a moment while another process (a reader, an antivirus) has the target open.
const BUSY_CODES = new Set(["EPERM", "EACCES", "EBUSY"])

function pauseSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

// Writes configDir()/<base>.json through a temporary file, which never outlives a failed write.
function writeJsonFile(base, value) {
  const dir = configDir()
  mkdirSync(dir, { recursive: true })
  const tmp = join(dir, `${base}.${randomUUID()}.tmp`)
  try {
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8")
    for (let attempt = 1; ; attempt += 1) {
      try {
        renameSync(tmp, join(dir, `${base}.json`))
        return
      } catch (err) {
        if (attempt >= 3 || !BUSY_CODES.has(err?.code)) throw err
        pauseSync(15)
      }
    }
  } catch (err) {
    try { unlinkSync(tmp) } catch { /* never created */ }
    throw err
  }
}

// --- small helpers ---

function sleep(ms, signal) {
  return new Promise((resolve) => {
    let timer
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener?.("abort", done)
      resolve()
    }
    timer = setTimeout(done, ms)
    if (signal?.aborted) done()
    else signal?.addEventListener?.("abort", done, { once: true })
  })
}

// Aborts after ms, or as soon as `parent` (the caller's own signal, when there is one) does.
function timeoutSignal(ms, parent) {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    if (!parent) return AbortSignal.timeout(ms)
    if (typeof AbortSignal.any === "function") return AbortSignal.any([parent, AbortSignal.timeout(ms)])
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ms)
  if (typeof timer?.unref === "function") timer.unref()
  if (parent?.aborted) controller.abort()
  else parent?.addEventListener?.("abort", () => controller.abort(), { once: true })
  return controller.signal
}

function throwIfCancelled(signal) {
  if (signal?.aborted) throw new Error("Hybrid search cancelled")
}

function resolveFetch(fetchImpl) {
  const f = fetchImpl ?? globalThis.fetch
  if (typeof f !== "function") throw new Error("fetch is not available")
  return f
}

function responseOk(response) {
  if (typeof response?.ok === "boolean") return response.ok
  return typeof response?.status === "number" && response.status >= 200 && response.status < 300
}

function textSlice(value, maxChars) {
  if (typeof value !== "string" || value.length === 0) return undefined
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.trunc(maxChars) : 4000
  return value.slice(0, limit)
}

export function braveFreshness(query) {
  if (typeof query !== "string") return undefined
  if (DAY.test(query)) return "pd"
  if (WEEK.test(query)) return "pw"
  if (MONTH.test(query)) return "pm"
  return undefined
}

function publishedFrom(value) {
  if (typeof value !== "string") return undefined
  const ms = Date.parse(value)
  if (!Number.isFinite(ms)) return undefined
  if (ms < Date.UTC(1995, 0, 1) || ms > Date.now() + 3 * 86400000) return undefined
  return ms
}

function parsePublished(value) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value
  return publishedFrom(value)
}

// --- Brave search (local provider, not built into OpenCode) ---

function normalizeBraveRows(rows) {
  const seen = new Set()
  const out = []
  for (const row of rows) {
    const url = typeof row?.url === "string" ? row.url.trim() : ""
    if (!url || seen.has(url)) continue
    seen.add(url)
    const published = publishedFrom(row.page_age ?? row.age ?? row.date)
    const snippet = row.description ?? row.snippet
    out.push({
      url,
      ...(typeof row.title === "string" && row.title ? { title: row.title } : {}),
      ...(typeof snippet === "string" && snippet ? { snippet } : {}),
      ...(published !== undefined ? { published } : {}),
    })
  }
  return out
}

async function braveSearchWith(query, signal, count = 8, fetchImpl, keyOf = apiKey) {
  const key = keyOf("BRAVE_SEARCH_API_KEY")
  if (!key) throw new Error("BRAVE_SEARCH_API_KEY is not configured")
  const url = new URL(BRAVE_ENDPOINT)
  url.searchParams.set("q", query)
  url.searchParams.set("count", String(Math.min(20, Math.max(1, Math.trunc(count) || 8))))
  const freshness = braveFreshness(query)
  if (freshness) url.searchParams.set("freshness", freshness)
  const response = await resolveFetch(fetchImpl)(url, {
    headers: { accept: "application/json", "x-subscription-token": key },
    signal,
  })
  if (!responseOk(response)) {
    const error = new Error(`Brave Search HTTP ${response.status}`)
    error.provider = "brave"
    error.status = typeof response?.status === "number" ? response.status : undefined
    try { error.headers = response.headers } catch { /* ignore */ }
    error.bodyText = await readErrorBody(response)
    throw error
  }
  const payload = await response.json()
  return normalizeBraveRows(Array.isArray(payload?.web?.results) ? payload.web.results : [])
}

export async function braveSearch(query, signal, count = 8) {
  return braveSearchWith(query, signal, count, undefined)
}

// --- quota exhaustion cooldowns ---

async function readErrorBody(response) {
  try {
    if (typeof response?.text === "function") {
      const text = await response.text()
      return typeof text === "string" ? text.slice(0, 4000) : undefined
    }
    if (typeof response?.json === "function") {
      const payload = await response.json()
      return payload === undefined ? undefined : JSON.stringify(payload).slice(0, 4000)
    }
  } catch { /* ignore */ }
  return undefined
}

function failureFromResponse(response, bodyText) {
  return {
    ...(typeof response?.status === "number" ? { status: response.status } : {}),
    ...(typeof bodyText === "string" && bodyText.length > 0 ? { bodyText } : {}),
    ...(response?.headers ? { headers: response.headers } : {}),
  }
}

// An error may quote the query, and a query about billing must not read as a quota error.
function withoutQuery(failure, query) {
  // No quota phrase is this short, and removing "402" would erase the status itself.
  if (query.length < 8) return failure
  const forms = [query, JSON.stringify(query).slice(1, -1), encodeURIComponent(query.toWellFormed()), encodeURIComponent(query.toWellFormed()).replaceAll("%20", "+")]
  const out = { ...failure }
  for (const field of ["message", "bodyText"]) {
    if (typeof out[field] !== "string") continue
    for (const form of forms) out[field] = out[field].replaceAll(form, " ")
  }
  return out
}

function failureFromError(err) {
  if (!err) return {}
  if (typeof err === "string") return { message: err }
  const message = typeof err.message === "string" ? err.message : String(err)
  const bodyText = typeof err.bodyText === "string"
    ? err.bodyText
    : typeof err.body === "string" ? err.body : undefined
  return {
    message,
    ...(Number.isFinite(err.status) ? { status: err.status } : {}),
    ...(typeof bodyText === "string" && bodyText.length > 0 ? { bodyText } : {}),
    ...(err.headers ? { headers: err.headers } : {}),
    ...(typeof err.code === "string" ? { code: err.code } : {}),
  }
}

function headerValue(headers, name) {
  try {
    if (typeof headers?.get === "function") {
      const value = headers.get(name)
      if (value !== null && value !== undefined) return value
    }
    if (headers && typeof headers === "object") {
      const key = Object.keys(headers).find((k) => k.toLowerCase() === String(name).toLowerCase())
      if (key) return headers[key]
    }
  } catch { /* ignore */ }
  return undefined
}

function parseRenewalText(text, now) {
  if (typeof text !== "string" || text.length === 0) return undefined
  const isoPattern = "(\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?(?:Z|[+-]\\d{2}:?\\d{2}))"
  const fieldRe = new RegExp("(?:resets?_?at|resetAt|renew(?:al|s)?(?:_?at|_?date)?|billingPeriodEnd|currentPeriodEnd|nextReset)[\"']?\\s*[:=]?\\s*[\"']?" + isoPattern, "ig")
  let match
  while ((match = fieldRe.exec(text)) !== null) {
    const ms = Date.parse(match[1])
    if (Number.isFinite(ms) && ms > now) return ms
  }
  const nearRe = new RegExp("(?:reset|renew|period|quota)[^\\n]{0,80}?" + isoPattern, "ig")
  while ((match = nearRe.exec(text)) !== null) {
    const ms = Date.parse(match[1])
    if (Number.isFinite(ms) && ms > now) return ms
  }
  const epochRe = /(?:resets?_?at|resetAt|renewal(?:At|_at|Date)?|billingPeriodEnd|currentPeriodEnd|nextReset)["']?\s*[:=]\s*["']?(\d{13})\b/ig
  while ((match = epochRe.exec(text)) !== null) {
    const ms = Number(match[1])
    if (Number.isFinite(ms) && ms > now) return ms
  }
  return undefined
}

function parseBraveReset(headers, now) {
  const raw = headerValue(headers, "x-ratelimit-reset")
  if (raw === undefined || raw === null) return undefined
  const values = String(raw).split(",")
    .map((part) => Number(part.trim()))
    .filter((n) => Number.isFinite(n) && n > 0)
  if (values.length === 0) return undefined
  // Brave sends one reset per rate window (e.g. 1 second and 31 days); the renewal is the longest one.
  return now + Math.max(...values) * 1000
}

function parseRetryAfter(headers, now) {
  const raw = headerValue(headers, "retry-after")
  if (raw === undefined || raw === null) return undefined
  const text = String(raw).trim()
  if (/^\d+$/.test(text)) {
    const seconds = Number(text)
    // Only long Retry-After values can represent a quota renewal; short ones are rate limits.
    if (seconds >= 3600) return now + seconds * 1000
    return undefined
  }
  const ms = Date.parse(text)
  return Number.isFinite(ms) && ms > now ? ms : undefined
}

const QUOTA_TEXT_RE = /insufficient[_\s-]*credits?|not\s+enough\s+credits?|out\s+of\s+credits?|no\s+credits?\s+(?:left|remaining)|credits?\s+(?:exhausted|depleted|exceeded|ran\s+out|run\s+out)|credit\s+balance|payment\s+required|quota[_\s-]*(?:exceeded|exhausted|limited|depleted|reached)|quota_limited|usage\s+limit|plan\s+limit|billing\s+limit|free\s+(?:usage|tier)\s+limit|(?:usage|plan|monthly|daily|credit|quota|billing)\s+limit\s+reached/i

function inferStatus(text) {
  if (typeof text !== "string" || text.length === 0) return undefined
  // A bare number proves nothing: messages quote queries and page text ("432 hz music").
  const explicit = /\bHTTP(?:\/\d(?:\.\d)?)?[\s:]*(\d{3})\b/i.exec(text)
    ?? /\bstatus(?:[\s_-]*code)?["']?\s*[:=]\s*["']?(\d{3})\b/i.exec(text)
    // OpenCode's HTTP client: "StatusCode error (402 POST https://...)".
    ?? /\((\d{3}) [A-Z]+ https?:/.exec(text)
  if (explicit) return Number(explicit[1])
  if (/payment\s+required/i.test(text)) return 402
  return undefined
}

function quotaReason(text, status) {
  const code = /"(?:code|error_code|errorCode)"\s*:\s*"([A-Za-z0-9_.-]{1,64})"/i.exec(text || "")
  if (code) return code[1]
  if (Number.isFinite(status)) return `HTTP ${status}`
  return "quota exhausted"
}

// Returns { id, until, reason, status?, recordedAt } when the failure is quota/credit exhaustion.
// Plain rate limits, timeouts, auth errors and server errors return null here: see classifyTransientPause.
export function classifyQuotaExhaustion(id, failure, now = Date.now()) {
  if (!isRecord(failure)) return null
  const text = [failure.message, failure.bodyText, failure.code]
    .filter((part) => typeof part === "string" && part.length > 0)
    .join("\n")
  const status = Number.isFinite(failure.status) ? failure.status : inferStatus(text)
  if (status === 401 || status === 403 || status === 400 || status === 404 || status === 422) return null
  if (status === 429) {
    if (!QUOTA_TEXT_RE.test(text)) return null
  } else if (!(status === 402 || status === 432 || status === 433 || status === 434 || QUOTA_TEXT_RE.test(text))) {
    return null
  }
  let until = parseRenewalText(text, now)
  if (until === undefined && id === "brave") until = parseBraveReset(failure.headers, now)
  if (until === undefined) until = parseRetryAfter(failure.headers, now)
  if (until === undefined) until = now + DEFAULT_QUOTA_COOLDOWN_MS
  return {
    id,
    until: Math.min(until, now + MAX_COOLDOWN_MS),
    reason: quotaReason(text, status),
    ...(Number.isFinite(status) ? { status } : {}),
    recordedAt: now,
  }
}

const TRANSIENT_NO_REQUEST = new Set([
  "BRAVE_SEARCH_API_KEY is not configured",
  "websearch query is not available",
  "fetch is not available",
])

function retryAfterDelay(headers, now) {
  const raw = headerValue(headers, "retry-after")
  if (raw === undefined || raw === null) return undefined
  const text = String(raw).trim()
  if (/^\d+$/.test(text)) return Number(text) * 1000
  const ms = Date.parse(text)
  if (!Number.isFinite(ms)) return undefined
  return Math.max(0, ms - now)
}

// "429 RATE_LIMITED ..." and similar provider messages: only a leading HTTP status, never a number in prose.
function leadingStatus(text) {
  const match = /^(?:HTTP(?:\/\d(?:\.\d)?)?[\s:]+)?([45]\d{2})(?=[\s),;:]|$)/i.exec(text)
  return match ? Number(match[1]) : undefined
}

// Returns { kind: "transient", until, reason, status?, recordedAt } for failures worth a short demotion.
// Search providers pause on any failure that made no progress; extractors only on 429 and 401, because
// timeouts, 403 and 5xx usually describe the page they were asked to fetch.
export function classifyTransientPause(id, failure, now = Date.now()) {
  if (!isRecord(failure)) return null
  if (typeof failure.message === "string" && TRANSIENT_NO_REQUEST.has(failure.message)) return null
  const text = [failure.message, failure.bodyText, failure.code]
    .filter((part) => typeof part === "string" && part.length > 0)
    .join("\n")
  let status = Number.isFinite(failure.status) ? failure.status : inferStatus(text)
  if (!Number.isFinite(status)) status = leadingStatus(text)
  const extract = typeof id === "string" && id.startsWith(EXTRACT_PAUSE_PREFIX)
  let ms
  if (status === 429) {
    const delay = retryAfterDelay(failure.headers, now)
    ms = delay === undefined
      ? TRANSIENT_RATE_LIMIT_MS
      : Math.min(TRANSIENT_MAX_MS, Math.max(TRANSIENT_MIN_MS, delay))
  } else if (status === 401 || status === 403) {
    if (extract && status === 403) return null
    ms = TRANSIENT_AUTH_MS
  } else if (status === 400 || status === 404 || status === 422) {
    return null
  } else if (extract) {
    return null
  } else {
    ms = TRANSIENT_SERVER_MS
  }
  return {
    kind: TRANSIENT_KIND,
    until: now + ms,
    reason: Number.isFinite(status) ? `HTTP ${status}` : "request failed",
    ...(Number.isFinite(status) ? { status } : {}),
    recordedAt: now,
  }
}

function cleanCooldownEntry(entry) {
  const until = Number(entry?.until)
  if (!isRecord(entry) || !Number.isFinite(until) || until <= 0) return null
  const recordedAt = Number.isFinite(entry.recordedAt) ? entry.recordedAt : undefined
  return {
    until: recordedAt === undefined ? until : Math.min(until, recordedAt + MAX_COOLDOWN_MS),
    ...(typeof entry.reason === "string" && entry.reason ? { reason: entry.reason.slice(0, 80) } : {}),
    ...(Number.isFinite(entry.status) ? { status: entry.status } : {}),
    ...(recordedAt !== undefined ? { recordedAt } : {}),
    ...(entry.kind === TRANSIENT_KIND ? { kind: TRANSIENT_KIND } : {}),
    ...(typeof entry.key === "string" && KEY_MARK_RE.test(entry.key) ? { key: entry.key } : {}),
  }
}

// Before 0.5.0 a provider's pause and its extractor's pause shared one bare key. A key mark proves an extractor
// wrote it (only extractors and brave used the plugin's own key), and jina and tinyfetch are extractors only.
function migratedCooldownId(id, entry) {
  if (id === "brave" || id.startsWith(EXTRACT_PAUSE_PREFIX)) return null
  if (entry.key !== undefined || id === "jina" || id === "tinyfetch") return `${EXTRACT_PAUSE_PREFIX}${id}`
  return null
}

export function readCooldowns() {
  try {
    const raw = readJson(join(configDir(), "cooldowns.json"))
    const providers = isRecord(raw?.providers) ? raw.providers : {}
    const out = {}
    const migrated = {}
    for (const [id, entry] of Object.entries(providers)) {
      if (!ID_RE.test(id)) continue
      const clean = cleanCooldownEntry(entry)
      if (!clean) continue
      const target = migratedCooldownId(id, clean)
      if (!target) {
        out[id] = clean
        continue
      }
      if (!migrated[target] || clean.until > migrated[target].until) migrated[target] = clean
    }
    for (const [target, entry] of Object.entries(migrated)) {
      const existing = out[target]
      // An entry already written under the new id wins only when it lasts longer.
      if (!existing || entry.until > existing.until) out[target] = entry
    }
    return out
  } catch {
    return {}
  }
}

export function writeCooldowns(providers) {
  try {
    const clean = {}
    for (const [id, entry] of Object.entries(providers ?? {})) {
      if (!ID_RE.test(id)) continue
      const cleaned = cleanCooldownEntry(entry)
      if (cleaned) clean[id] = cleaned
    }
    writeJsonFile("cooldowns", { version: 1, providers: clean })
  } catch { /* write errors are ignored */ }
}

export function activeCooldowns(providers, now = Date.now()) {
  const active = {}
  for (const [id, entry] of Object.entries(providers ?? {})) {
    if (!entry || !Number.isFinite(entry.until) || entry.until <= now) continue
    // Without recordedAt nothing else bounds a far-future date.
    if (!Number.isFinite(entry.recordedAt) && entry.until > now + MAX_COOLDOWN_MS) continue
    active[id] = entry
  }
  return active
}

// "Retry now" in the settings page writes retry.json: provider id -> when it was pressed. Each file keeps a
// single writer, so the page never races the server over cooldowns.json.
function readRetries() {
  try {
    const providers = readJson(join(configDir(), "retry.json"))?.providers
    return isRecord(providers) ? providers : {}
  } catch {
    return {}
  }
}

// Ties a pause to the key that ran out without storing anything that identifies the key: a truncated hash,
// salted per provider and pause.
function cooldownKeyName(id) {
  if (id.startsWith(EXTRACT_PAUSE_PREFIX)) return COOLDOWN_KEYS[id.slice(EXTRACT_PAUSE_PREFIX.length)]
  return COOLDOWN_KEYS[id]
}

function keyMark(id, recordedAt, keyOf) {
  const name = cooldownKeyName(id)
  const key = name ? keyOf(name) : undefined
  if (!key) return "none"
  return createHash("sha256").update(`hybrid-search:${id}:${recordedAt}:${key}`).digest("hex").slice(0, 16)
}

// A 0.4.x extractor pause marked its key with the bare id; that hash still verifies for "extract."+id.
function keyStillMatches(id, entry, keyOf) {
  if (entry.key === undefined || cooldownKeyName(id) === undefined) return true
  if (entry.key === keyMark(id, entry.recordedAt, keyOf)) return true
  if (!id.startsWith(EXTRACT_PAUSE_PREFIX)) return false
  return entry.key === keyMark(id.slice(EXTRACT_PAUSE_PREFIX.length), entry.recordedAt, keyOf)
}

// The pauses that still hold: not expired, not retried by hand and not caused by a key replaced since.
function currentCooldowns(now, keyOf) {
  const active = activeCooldowns(readCooldowns(), now)
  const ids = Object.keys(active)
  if (ids.length === 0) return active
  const retries = readRetries()
  for (const id of ids) {
    const entry = active[id]
    const fresh = (at) => Number.isFinite(at) && at <= now + 60000 && at >= (entry.recordedAt ?? 0)
    // A retry recorded under the old bare id still lifts a migrated extractor pause.
    const legacyRetry = id.startsWith(EXTRACT_PAUSE_PREFIX) ? retries[id.slice(EXTRACT_PAUSE_PREFIX.length)] : undefined
    const retried = fresh(retries[id]) || fresh(legacyRetry)
    const rekeyed = !keyStillMatches(id, entry, keyOf)
    if (retried || rekeyed) delete active[id]
  }
  return active
}

// Records a quota or transient failure and returns the pause in force, or null when it is not worth pausing.
// The file is read again right before writing (synchronously), so simultaneous searches keep each other's pauses.
// `ownKey`: the failing request was made by this plugin with its own key, not by a provider built into OpenCode.
function recordPause(id, failure, now, keyOf, ownKey) {
  const quota = classifyQuotaExhaustion(id, failure, now)
  if (quota) {
    if (ownKey) quota.key = keyMark(id, quota.recordedAt, keyOf)
    // Checked with the keys on disk now, not this search's snapshot: the key may have been replaced meanwhile.
    const current = currentCooldowns(now, keyReader())
    const existing = current[id]
    // Keep the later renewal when parallel attempts report the same exhausted provider; quota replaces transient.
    if (existing && existing.kind !== TRANSIENT_KIND && existing.until >= quota.until) return existing
    current[id] = quota
    writeCooldowns(current)
    return quota
  }
  const transient = classifyTransientPause(id, failure, now)
  if (!transient) return null
  // Only auth errors are tied to the key: a new key lifts them, a rate limit or outage expires on its own.
  if (ownKey && (transient.status === 401 || transient.status === 403)) {
    transient.key = keyMark(id, transient.recordedAt, keyOf)
  }
  const current = currentCooldowns(now, keyReader())
  const existing = current[id]
  if (existing) {
    if (existing.kind !== TRANSIENT_KIND) return existing
    if (existing.until >= transient.until) return existing
  }
  current[id] = transient
  writeCooldowns(current)
  return transient
}

function clearTransientCooldown(id) {
  try {
    const current = readCooldowns()
    if (current[id]?.kind !== TRANSIENT_KIND) return false
    delete current[id]
    writeCooldowns(current)
    return true
  } catch {
    return false
  }
}

// --- extractors: (url, signal, maxChars) -> string | undefined, never throw ---

async function firecrawlExtractDetailed(url, signal, maxChars = 4000, fetchImpl, keyOf = apiKey) {
  try {
    const key = keyOf("FIRECRAWL_API_KEY")
    if (!key) return { text: undefined }
    const f = resolveFetch(fetchImpl)
    const body = JSON.stringify({ url, formats: ["markdown"], onlyMainContent: true })
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await f(FIRECRAWL_SCRAPE, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", Accept: "application/json" },
        body,
        signal,
      })
      if ((response?.status === 429 || response?.status === 503) && attempt === 0) {
        let delay = 1500
        try {
          const header = Number(response.headers?.get?.("retry-after"))
          if (Number.isFinite(header) && header >= 0 && header <= 3) delay = Math.max(200, header * 1000)
        } catch { /* keep default delay */ }
        await sleep(delay, signal)
        if (signal?.aborted) return { text: undefined }
        continue
      }
      if (!responseOk(response)) {
        const bodyText = await readErrorBody(response)
        return { text: undefined, failure: failureFromResponse(response, bodyText) }
      }
      const payload = await response.json()
      return { text: textSlice(payload?.data?.markdown, maxChars) }
    }
    return { text: undefined }
  } catch {
    return { text: undefined }
  }
}

async function firecrawlExtractWith(url, signal, maxChars = 4000, fetchImpl) {
  return (await firecrawlExtractDetailed(url, signal, maxChars, fetchImpl)).text
}

async function jinaExtractDetailed(url, signal, maxChars = 4000, fetchImpl, keyOf = apiKey) {
  try {
    const key = keyOf("JINA_API_KEY")
    const headers = { Accept: "application/json" }
    if (key) headers.Authorization = `Bearer ${key}`
    // A client-side route ("#/docs") is never sent as part of a URL, so those pages go in the body.
    const response = /#[!/]/.test(url)
      ? await resolveFetch(fetchImpl)(JINA_READER, {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ url }),
          signal,
        })
      : await resolveFetch(fetchImpl)(`${JINA_READER}${url}`, { method: "GET", headers, signal })
    if (!responseOk(response)) {
      const bodyText = await readErrorBody(response)
      return { text: undefined, failure: failureFromResponse(response, bodyText) }
    }
    const payload = await response.json()
    return { text: textSlice(payload?.data?.content, maxChars) }
  } catch {
    return { text: undefined }
  }
}

async function jinaExtractWith(url, signal, maxChars = 4000, fetchImpl) {
  return (await jinaExtractDetailed(url, signal, maxChars, fetchImpl)).text
}

async function tavilyExtractDetailed(url, signal, maxChars = 4000, fetchImpl, keyOf = apiKey) {
  try {
    const key = keyOf("TAVILY_API_KEY")
    const headers = { "Content-Type": "application/json", Accept: "application/json" }
    if (key) headers.Authorization = `Bearer ${key}`
    else headers["X-Tavily-Access-Mode"] = "keyless"
    const response = await resolveFetch(fetchImpl)(TAVILY_EXTRACT, {
      method: "POST",
      headers,
      body: JSON.stringify({ urls: [url], format: "markdown" }),
      signal,
    })
    if (!responseOk(response)) {
      const bodyText = await readErrorBody(response)
      return { text: undefined, failure: failureFromResponse(response, bodyText) }
    }
    const payload = await response.json()
    return { text: textSlice(payload?.results?.[0]?.raw_content, maxChars) }
  } catch {
    return { text: undefined }
  }
}

async function tavilyExtractWith(url, signal, maxChars = 4000, fetchImpl) {
  return (await tavilyExtractDetailed(url, signal, maxChars, fetchImpl)).text
}

async function tinyfetchExtractDetailed(url, signal, maxChars = 4000, fetchImpl, keyOf = apiKey) {
  try {
    const key = keyOf("TINYFISH_API_KEY")
    if (!key) return { text: undefined }
    const response = await resolveFetch(fetchImpl)(TINYFETCH_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", "X-API-Key": key },
      body: JSON.stringify({ urls: [url], format: "markdown" }),
      signal,
    })
    if (!responseOk(response)) {
      const bodyText = await readErrorBody(response)
      return { text: undefined, failure: failureFromResponse(response, bodyText) }
    }
    const payload = await response.json()
    return { text: textSlice(payload?.results?.[0]?.text, maxChars) }
  } catch {
    return { text: undefined }
  }
}

async function tinyfetchExtractWith(url, signal, maxChars = 4000, fetchImpl) {
  return (await tinyfetchExtractDetailed(url, signal, maxChars, fetchImpl)).text
}

export async function firecrawlExtract(url, signal, maxChars = 4000) {
  return firecrawlExtractWith(url, signal, maxChars, undefined)
}

export async function jinaExtract(url, signal, maxChars = 4000) {
  return jinaExtractWith(url, signal, maxChars, undefined)
}

export async function tavilyExtract(url, signal, maxChars = 4000) {
  return tavilyExtractWith(url, signal, maxChars, undefined)
}

export async function tinyfetchExtract(url, signal, maxChars = 4000) {
  return tinyfetchExtractWith(url, signal, maxChars, undefined)
}

export {
  firecrawlExtract as firecrawl,
  firecrawlExtract as firecrawlScrape,
  firecrawlExtract as extractFirecrawl,
  jinaExtract as jina,
  jinaExtract as extractJina,
  tavilyExtract as tavily,
  tavilyExtract as extractTavily,
  tinyfetchExtract as tinyfetch,
  tinyfetchExtract as tinyfishExtract,
  tinyfetchExtract as extractTinyfetch,
}

export const EXTRACTORS = {
  firecrawl: firecrawlExtract,
  jina: jinaExtract,
  tavily: tavilyExtract,
  tinyfetch: tinyfetchExtract,
}

const EXTRACTOR_IMPL = {
  firecrawl: firecrawlExtractDetailed,
  jina: jinaExtractDetailed,
  tavily: tavilyExtractDetailed,
  tinyfetch: tinyfetchExtractDetailed,
}

// --- result shaping ---

function extractQueryRows(r) {
  if (Array.isArray(r)) return r
  if (Array.isArray(r?.data?.results)) return r.data.results
  if (Array.isArray(r?.results)) return r.results
  if (Array.isArray(r?.data)) return r.data
  return []
}

// Internal row: { url, title?, content?, published? } with no undefined keys.
function toIntermediate(row) {
  if (!isRecord(row)) return null
  const url = typeof row.url === "string" ? row.url.trim() : ""
  if (!url) return null
  const title = typeof row.title === "string" && row.title.length > 0 ? row.title : undefined
  const contentRaw = [row.content, row.snippet, row.description].find(
    (v) => typeof v === "string" && v.length > 0,
  )
  const publishedCandidates = [
    row.time?.published,
    row.published,
    row.page_age,
    row.publish_date,
    row.published_date,
    row.publishedAt,
    row.date,
    row.age,
  ]
  let published
  for (const candidate of publishedCandidates) {
    published = parsePublished(candidate)
    if (published !== undefined) break
  }
  return {
    url,
    ...(title !== undefined ? { title } : {}),
    ...(contentRaw !== undefined ? { content: contentRaw } : {}),
    ...(published !== undefined ? { published } : {}),
  }
}

// Final host shape: time always present, undefined keys omitted.
// Content is capped at maxContent whether it came from a page or from the search provider.
function toFinal(row, enrichedContent, maxContent = DEFAULTS.maxContent) {
  const content = textSlice(enrichedContent ?? row.content, maxContent)
  return {
    url: row.url,
    ...(row.title ? { title: row.title } : {}),
    ...(typeof content === "string" && content.length > 0 ? { content } : {}),
    time: row.published !== undefined ? { published: row.published } : {},
  }
}

// Provider messages may contain credentials, encoded queries or request bodies.
// Only fixed diagnostic categories may reach the UI or the on-disk trace.
function safeReason(err) {
  const msg = err instanceof Error ? err.message : ""
  if (msg === "BRAVE_SEARCH_API_KEY is not configured" || msg === "websearch query is not available") return msg
  if (/^Brave Search HTTP [1-5][0-9]{2}$/.test(msg)) return msg
  if (msg === `timed out after ${SEARCH_TIMEOUT_MS}ms` || err?.name === "TimeoutError") return "request timed out"
  return "provider request failed"
}

// query() takes no signal: race it against the timeout and the caller's cancellation.
async function callWithTimeout(factory, ms, parent) {
  const signal = timeoutSignal(ms, parent)
  const timeoutPromise = new Promise((_, reject) => {
    const onAbort = () => reject(new Error(`timed out after ${ms}ms`))
    if (signal.aborted) onAbort()
    else if (typeof signal.addEventListener === "function") signal.addEventListener("abort", onAbort, { once: true })
    else setTimeout(onAbort, ms)
  })
  const promise = Promise.resolve().then(factory)
  promise.catch(() => {})
  return Promise.race([promise, timeoutPromise])
}

async function enrichRows(rows, cfg, fetchImpl, options = {}) {
  const attemptsByUrl = rows.map(() => [])
  const limit = Math.min(cfg.enrich, rows.length)
  const pauseOf = typeof options.pauseOf === "function" ? options.pauseOf : () => undefined
  function extractorOrder() {
    const ready = []
    const demoted = []
    for (const entry of cfg.extract) {
      if (!entry.enabled || !EXTRACTOR_IMPL[entry.id]) continue
      const pause = pauseOf(entry.id)
      if (!pause) ready.push(entry)
      else if (pause.kind === TRANSIENT_KIND) demoted.push(entry)
    }
    return ready.concat(demoted)
  }
  if (limit <= 0 || extractorOrder().length === 0) return { contents: rows.map(() => undefined), attemptsByUrl }
  // Parallel across URLs; sequential across extractors within each URL. The order is re-read before every
  // attempt, so a pause recorded by one URL applies to the others and a transient one moves its extractor last.
  const contents = await Promise.all(
    rows.map(async (row, index) => {
      if (index >= limit) return undefined
      const tried = new Set()
      for (;;) {
        if (options.signal?.aborted) return undefined
        const entry = extractorOrder().find((candidate) => !tried.has(candidate.id))
        if (!entry) return undefined
        tried.add(entry.id)
        let result
        try {
          const signal = timeoutSignal(cfg.timeoutMs, options.signal)
          result = await EXTRACTOR_IMPL[entry.id](row.url, signal, cfg.maxContent, fetchImpl, options.keyOf)
        } catch {
          result = { text: undefined }
        }
        const text = result?.text
        const ok = typeof text === "string" && text.trim().length > 0
        attemptsByUrl[index].push({ id: entry.id, ok })
        if (ok) {
          if (typeof options.onSuccess === "function") options.onSuccess(entry.id)
          return text.slice(0, cfg.maxContent)
        }
        if (result?.failure && typeof options.onFailure === "function") {
          options.onFailure(entry.id, result.failure)
        }
      }
    }),
  )
  return { contents, attemptsByUrl }
}

// --- last.json ---

export function writeLast(last) {
  try {
    writeJsonFile("last", last)
  } catch { /* write errors are ignored */ }
}

// --- router ---

export function createRouter(options = {}) {
  const queryFn = options.query
  const fetchImplOpt = options.fetchImpl
  const nowFn = typeof options.now === "function" ? options.now : Date.now
  const writeLastFn = typeof options.writeLast === "function" ? options.writeLast : null
  const loadConfigFn = typeof options.loadConfig === "function" ? options.loadConfig : loadConfig

  function getConfig() {
    const raw = options.config !== undefined ? options.config : loadConfigFn()
    return normalizeConfig(raw)
  }

  async function braveExecute(input, context) {
    const q = typeof input?.query === "string" ? input.query.trim() : ""
    if (!q) return []
    const cfg = getConfig()
    const signal = context?.signal
    const keyOf = keyReader()
    const cooldowns = currentCooldowns(nowFn(), keyOf)
    // A transient pause only demotes in the chain: called directly, brave is still tried.
    if (cooldowns.brave && cooldowns.brave.kind !== TRANSIENT_KIND) {
      throw new Error(`Brave Search is paused until ${new Date(cooldowns.brave.until).toISOString()} (quota exhausted)`)
    }
    let rows
    try {
      rows = await braveSearchWith(q, timeoutSignal(SEARCH_TIMEOUT_MS, signal), cfg.maxResults, fetchImplOpt, keyOf)
    } catch (err) {
      throwIfCancelled(signal)
      recordPause("brave", withoutQuery(failureFromError(err), q), nowFn(), keyOf, true)
      throw new Error(safeReason(err))
    }
    if (cooldowns.brave?.kind === TRANSIENT_KIND) clearTransientCooldown("brave")
    return rows
      .map((r) => toIntermediate(r))
      .filter(Boolean)
      .slice(0, cfg.maxResults)
      .map((r) => toFinal(r, undefined, cfg.maxContent))
  }

  async function execute(input, context) {
    const startedAt = nowFn()
    const signal = context?.signal
    const keyOf = keyReader()
    const q = typeof input?.query === "string" ? input.query.trim() : ""
    const cfg = getConfig()
    const fetchImpl = fetchImplOpt ?? globalThis.fetch
    const tried = []
    const errorById = new Map()
    const statById = new Map()
    const extractStats = []
    let used = null
    let finalRows = []
    let errorMessage = null
    const cooldowns = currentCooldowns(startedAt, keyOf)
    const pausedSearch = []

    function activePause(pauseId) {
      const entry = Object.prototype.hasOwnProperty.call(cooldowns, pauseId) ? cooldowns[pauseId] : undefined
      return entry && entry.until > nowFn() ? entry : undefined
    }

    function isQuotaPaused(id) {
      const entry = activePause(id)
      return entry !== undefined && entry.kind !== TRANSIENT_KIND
    }

    function isTransientPaused(id) {
      const entry = activePause(id)
      return entry !== undefined && entry.kind === TRANSIENT_KIND
    }

    function noteSearchPaused(id) {
      const entry = activePause(id)
      if (!entry || pausedSearch.some((item) => item.id === id)) return
      pausedSearch.push({
        id,
        until: entry.until,
        ...(entry.kind === TRANSIENT_KIND ? { kind: TRANSIENT_KIND } : {}),
      })
    }

    function dropSearchPaused(id) {
      const index = pausedSearch.findIndex((item) => item.id === id)
      if (index !== -1) pausedSearch.splice(index, 1)
    }

    function pauseProvider(pauseId, failure, ownKey) {
      const entry = recordPause(pauseId, failure, nowFn(), keyOf, ownKey)
      if (entry) cooldowns[pauseId] = entry
      return entry
    }

    function clearTransientPause(pauseId) {
      if (cooldowns[pauseId]?.kind !== TRANSIENT_KIND) return
      if (clearTransientCooldown(pauseId)) {
        delete cooldowns[pauseId]
        return
      }
      const latest = readCooldowns()[pauseId]
      if (latest) cooldowns[pauseId] = latest
      else delete cooldowns[pauseId]
    }

    function extractorPause(id) {
      return activePause(`${EXTRACT_PAUSE_PREFIX}${id}`)
    }

    function recordExtract(id, ok) {
      let stat = statById.get(id)
      if (!stat) {
        stat = { id, ok: 0, fail: 0 }
        statById.set(id, stat)
        extractStats.push(stat)
      }
      if (ok) stat.ok += 1
      else stat.fail += 1
    }

    async function runProvider(id) {
      throwIfCancelled(signal)
      const t0 = nowFn()
      try {
        let rawRows
        if (id === "brave") {
          rawRows = await braveSearchWith(q, timeoutSignal(SEARCH_TIMEOUT_MS, signal), cfg.maxResults, fetchImpl, keyOf)
        } else {
          if (typeof queryFn !== "function") throw new Error("websearch query is not available")
          const r = await callWithTimeout(() => queryFn({ query: q, providerID: id }), SEARCH_TIMEOUT_MS, signal)
          rawRows = extractQueryRows(r)
        }
        const rows = []
        const seen = new Set()
        for (const raw of rawRows ?? []) {
          const row = toIntermediate(raw)
          if (!row || seen.has(row.url)) continue
          seen.add(row.url)
          rows.push(row)
        }
        tried.push({ id, ok: rows.length > 0, ms: nowFn() - t0, count: rows.length })
        clearTransientPause(id)
        return rows
      } catch (err) {
        throwIfCancelled(signal)
        tried.push({ id, ok: false, ms: nowFn() - t0, count: 0 })
        if (!errorById.has(id)) errorById.set(id, safeReason(err))
        pauseProvider(id, withoutQuery(failureFromError(err), q), id === "brave")
        return null
      }
    }

    async function runChain() {
      const demoted = []
      for (const entry of cfg.search) {
        if (!entry.enabled) continue
        if (entry.id === "hybrid") continue // never recurse into ourselves
        if (isQuotaPaused(entry.id)) {
          noteSearchPaused(entry.id)
          continue
        }
        if (isTransientPaused(entry.id)) {
          noteSearchPaused(entry.id)
          demoted.push(entry.id)
          continue
        }
        const rows = await runProvider(entry.id)
        if (rows && rows.length > 0) {
          used = entry.id
          return rows
        }
      }
      // Transiently paused providers are only demoted: retry them in configured order when nothing else worked.
      for (const id of demoted) {
        dropSearchPaused(id)
        const rows = await runProvider(id)
        if (rows && rows.length > 0) {
          used = id
          return rows
        }
      }
      return null
    }

    try {
      if (q.length === 0) {
        finalRows = []
      } else if (cfg.mode === "single" && cfg.single && cfg.single !== "hybrid") {
        let rows = null
        if (isQuotaPaused(cfg.single)) {
          noteSearchPaused(cfg.single)
        } else {
          // Transiently paused or not, the chosen provider is tried; a transient failure does not fall back.
          rows = await runProvider(cfg.single)
          if (rows && rows.length > 0) used = cfg.single
        }
        if ((!rows || rows.length === 0) && isQuotaPaused(cfg.single)) {
          // The single provider is out of quota: use the rest of the priority chain until it renews.
          rows = await runChain()
        }
        if (rows && rows.length > 0) {
          const limited = rows.slice(0, cfg.maxResults)
          finalRows = limited.map((r) => toFinal(r, undefined, cfg.maxContent))
        }
      } else {
        // fallback and hybrid share the chain; single+hybrid/empty lands here too.
        const rows = await runChain()
        if (rows) {
          const limited = rows.slice(0, cfg.maxResults)
          if (cfg.mode === "hybrid") {
            const { contents, attemptsByUrl } = await enrichRows(limited, cfg, fetchImpl, {
              pauseOf: extractorPause,
              keyOf,
              signal,
              onFailure: (id, failure) => pauseProvider(`${EXTRACT_PAUSE_PREFIX}${id}`, failure, true),
              onSuccess: (id) => clearTransientPause(`${EXTRACT_PAUSE_PREFIX}${id}`),
            })
            throwIfCancelled(signal)
            for (const attempts of attemptsByUrl) {
              for (const attempt of attempts) recordExtract(attempt.id, attempt.ok)
            }
            finalRows = limited.map((r, i) => toFinal(r, contents[i], cfg.maxContent))
          } else {
            finalRows = limited.map((r) => toFinal(r, undefined, cfg.maxContent))
          }
        }
      }
      // Only a chain where every provider errored is a failure; plain "no results" returns [].
      const allErrored = tried.length > 0 && tried.every((t) => errorById.has(t.id))
      if (q.length > 0 && finalRows.length === 0 && !used && (allErrored || tried.length === 0)) {
        if (tried.length > 0) {
          const details = tried.map((t) => `${t.id}: ${errorById.get(t.id)}`)
          errorMessage = `Hybrid search failed: ${details.join("; ")}`
        } else if (pausedSearch.length > 0) {
          const details = pausedSearch.map((entry) => `${entry.id}: quota paused until ${new Date(entry.until).toISOString()}`)
          errorMessage = `Hybrid search failed: ${details.join("; ")}`
        } else {
          errorMessage = "Hybrid search failed: no search providers enabled"
        }
      }
    } catch (err) {
      // Nobody is waiting for a cancelled search: it is not a failure to report in last.json either.
      throwIfCancelled(signal)
      errorMessage = safeReason(err)
      if (!errorMessage.startsWith("Hybrid search failed")) {
        errorMessage = `Hybrid search failed: ${errorMessage}`
      }
    }

    // Privacy: only lengths, ids, times and counts. Never the query or URLs.
    const activeNow = activeCooldowns(cooldowns, nowFn())
    const cooldownList = Object.entries(activeNow).map(([id, entry]) => ({
      id,
      until: entry.until,
      ...(entry.kind === TRANSIENT_KIND ? { kind: TRANSIENT_KIND } : {}),
      ...(entry.reason ? { reason: entry.reason } : {}),
    }))
    const last = {
      version: VERSION,
      at: startedAt,
      mode: cfg.mode,
      query_chars: q.length,
      ms: nowFn() - startedAt,
      search: { used, tried, ...(pausedSearch.length > 0 ? { paused: pausedSearch } : {}) },
      extract: extractStats,
      results: finalRows.length,
      error: errorMessage,
      ...(cooldownList.length > 0 ? { cooldowns: cooldownList } : {}),
    }
    try {
      if (writeLastFn) await writeLastFn(last)
      else writeLast(last)
    } catch { /* ignore write errors */ }

    if (errorMessage) throw new Error(errorMessage)
    return finalRows
  }

  return { execute, braveExecute }
}
