// Hybrid Search core: config, routing and extractors for OpenCode.
// No dependencies. Keys come from env or secrets.json in configDir().

import { randomUUID } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const BRAVE_ENDPOINT = "https://api.search.brave.com/res/v1/web/search"
const FIRECRAWL_SCRAPE = "https://api.firecrawl.dev/v2/scrape"
const JINA_READER = "https://r.jina.ai/"
const TAVILY_EXTRACT = "https://api.tavily.com/extract"
const TINYFETCH_ENDPOINT = "https://api.fetch.tinyfish.ai"

export const SEARCH_TIMEOUT_MS = 25000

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

export function apiKey(name) {
  if (!ALLOWED_KEYS.has(name)) return undefined
  if (process.env[name]) return process.env[name]
  try {
    const secrets = readJson(join(configDir(), "secrets.json"))
    const value = secrets?.[name]
    return typeof value === "string" && value.length > 0 ? value : undefined
  } catch {
    return undefined
  }
}

// --- small helpers ---

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function timeoutSignal(ms) {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return AbortSignal.timeout(ms)
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ms)
  if (typeof timer?.unref === "function") timer.unref()
  return controller.signal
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

async function braveSearchWith(query, signal, count = 8, fetchImpl) {
  const key = apiKey("BRAVE_SEARCH_API_KEY")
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
  if (!responseOk(response)) throw new Error(`Brave Search HTTP ${response.status}`)
  const payload = await response.json()
  return normalizeBraveRows(Array.isArray(payload?.web?.results) ? payload.web.results : [])
}

export async function braveSearch(query, signal, count = 8) {
  return braveSearchWith(query, signal, count, undefined)
}

// --- extractors: (url, signal, maxChars) -> string | undefined, never throw ---

async function firecrawlExtractWith(url, signal, maxChars = 4000, fetchImpl) {
  try {
    const key = apiKey("FIRECRAWL_API_KEY")
    if (!key) return undefined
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
        await sleep(delay)
        continue
      }
      if (!responseOk(response)) return undefined
      const payload = await response.json()
      return textSlice(payload?.data?.markdown, maxChars)
    }
    return undefined
  } catch {
    return undefined
  }
}

async function jinaExtractWith(url, signal, maxChars = 4000, fetchImpl) {
  try {
    const key = apiKey("JINA_API_KEY")
    const headers = { Accept: "application/json" }
    if (key) headers.Authorization = `Bearer ${key}`
    const response = await resolveFetch(fetchImpl)(`${JINA_READER}${url}`, { method: "GET", headers, signal })
    if (!responseOk(response)) return undefined
    const payload = await response.json()
    return textSlice(payload?.data?.content, maxChars)
  } catch {
    return undefined
  }
}

async function tavilyExtractWith(url, signal, maxChars = 4000, fetchImpl) {
  try {
    const key = apiKey("TAVILY_API_KEY")
    const headers = { "Content-Type": "application/json", Accept: "application/json" }
    if (key) headers.Authorization = `Bearer ${key}`
    else headers["X-Tavily-Access-Mode"] = "keyless"
    const response = await resolveFetch(fetchImpl)(TAVILY_EXTRACT, {
      method: "POST",
      headers,
      body: JSON.stringify({ urls: [url], format: "markdown" }),
      signal,
    })
    if (!responseOk(response)) return undefined
    const payload = await response.json()
    return textSlice(payload?.results?.[0]?.raw_content, maxChars)
  } catch {
    return undefined
  }
}

async function tinyfetchExtractWith(url, signal, maxChars = 4000, fetchImpl) {
  try {
    const key = apiKey("TINYFISH_API_KEY")
    if (!key) return undefined
    const response = await resolveFetch(fetchImpl)(TINYFETCH_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", "X-API-Key": key },
      body: JSON.stringify({ urls: [url], format: "markdown" }),
      signal,
    })
    if (!responseOk(response)) return undefined
    const payload = await response.json()
    return textSlice(payload?.results?.[0]?.text, maxChars)
  } catch {
    return undefined
  }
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
  firecrawl: firecrawlExtractWith,
  jina: jinaExtractWith,
  tavily: tavilyExtractWith,
  tinyfetch: tinyfetchExtractWith,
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

// query() takes no signal: race it against AbortSignal.timeout.
async function callWithTimeout(factory, ms) {
  const signal = timeoutSignal(ms)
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

async function enrichRows(rows, cfg, fetchImpl) {
  const attemptsByUrl = rows.map(() => [])
  const limit = Math.min(cfg.enrich, rows.length)
  const extractors = cfg.extract.filter((e) => e.enabled && EXTRACTOR_IMPL[e.id])
  if (limit <= 0 || extractors.length === 0) return { contents: rows.map(() => undefined), attemptsByUrl }
  // Parallel across URLs; sequential across extractors within each URL.
  const contents = await Promise.all(
    rows.map(async (row, index) => {
      if (index >= limit) return undefined
      for (const entry of extractors) {
        let text
        try {
          text = await EXTRACTOR_IMPL[entry.id](row.url, timeoutSignal(cfg.timeoutMs), cfg.maxContent, fetchImpl)
        } catch {
          text = undefined
        }
        const ok = typeof text === "string" && text.trim().length > 0
        attemptsByUrl[index].push({ id: entry.id, ok })
        if (ok) return text.slice(0, cfg.maxContent)
      }
      return undefined
    }),
  )
  return { contents, attemptsByUrl }
}

// --- last.json ---

export function writeLast(last) {
  try {
    const dir = configDir()
    mkdirSync(dir, { recursive: true })
    const tmp = join(dir, `last.${randomUUID()}.tmp`)
    writeFileSync(tmp, `${JSON.stringify(last, null, 2)}\n`, "utf8")
    renameSync(tmp, join(dir, "last.json"))
  } catch { /* write errors are ignored */ }
}

// --- router ---

export function createRouter(options = {}) {
  const queryFn = options.query
  const providersFn = options.providers
  void providersFn // captured for symmetry; routing uses config ids
  const fetchImplOpt = options.fetchImpl
  const nowFn = typeof options.now === "function" ? options.now : Date.now
  const writeLastFn = typeof options.writeLast === "function" ? options.writeLast : null
  const loadConfigFn = typeof options.loadConfig === "function" ? options.loadConfig : loadConfig

  function getConfig() {
    const raw = options.config !== undefined ? options.config : loadConfigFn()
    return normalizeConfig(raw)
  }

  async function braveExecute(input) {
    const q = typeof input?.query === "string" ? input.query.trim() : ""
    if (!q) return []
    const cfg = getConfig()
    const rows = await braveSearchWith(q, timeoutSignal(SEARCH_TIMEOUT_MS), cfg.maxResults, fetchImplOpt)
    return rows
      .map((r) => toIntermediate(r))
      .filter(Boolean)
      .slice(0, cfg.maxResults)
      .map((r) => toFinal(r, undefined, cfg.maxContent))
  }

  async function execute(input) {
    const startedAt = nowFn()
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
      const t0 = nowFn()
      try {
        let rawRows
        if (id === "brave") {
          rawRows = await braveSearchWith(q, timeoutSignal(SEARCH_TIMEOUT_MS), cfg.maxResults, fetchImpl)
        } else {
          if (typeof queryFn !== "function") throw new Error("websearch query is not available")
          const r = await callWithTimeout(() => queryFn({ query: q, providerID: id }), SEARCH_TIMEOUT_MS)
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
        return rows
      } catch (err) {
        tried.push({ id, ok: false, ms: nowFn() - t0, count: 0 })
        if (!errorById.has(id)) errorById.set(id, safeReason(err))
        return null
      }
    }

    async function runChain() {
      for (const entry of cfg.search) {
        if (!entry.enabled) continue
        if (entry.id === "hybrid") continue // never recurse into ourselves
        const rows = await runProvider(entry.id)
        if (rows && rows.length > 0) {
          used = entry.id
          return rows
        }
      }
      return null
    }

    try {
      if (q.length === 0) {
        finalRows = []
      } else if (cfg.mode === "single" && cfg.single && cfg.single !== "hybrid") {
        const rows = await runProvider(cfg.single)
        if (rows && rows.length > 0) {
          used = cfg.single
          finalRows = rows.slice(0, cfg.maxResults).map((r) => toFinal(r, undefined, cfg.maxContent))
        }
      } else {
        // fallback and hybrid share the chain; single+hybrid/empty lands here too.
        const rows = await runChain()
        if (rows) {
          const limited = rows.slice(0, cfg.maxResults)
          if (cfg.mode === "hybrid") {
            const { contents, attemptsByUrl } = await enrichRows(limited, cfg, fetchImpl)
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
        } else {
          errorMessage = "Hybrid search failed: no search providers enabled"
        }
      }
    } catch (err) {
      errorMessage = safeReason(err)
      if (!errorMessage.startsWith("Hybrid search failed")) {
        errorMessage = `Hybrid search failed: ${errorMessage}`
      }
    }

    // Privacy: only lengths, ids, times and counts. Never the query or URLs.
    const last = {
      at: startedAt,
      mode: cfg.mode,
      query_chars: q.length,
      ms: nowFn() - startedAt,
      search: { used, tried },
      extract: extractStats,
      results: finalRows.length,
      error: errorMessage,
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
