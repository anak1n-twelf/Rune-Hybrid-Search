// Hybrid Search server tests: node:test, mocked fetch/query, no real network.
import { after, test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  DEFAULTS,
  DEFAULT_QUOTA_COOLDOWN_MS,
  MAX_COOLDOWN_MS,
  VERSION,
  apiKey,
  braveSearch,
  classifyQuotaExhaustion,
  classifyTransientPause,
  createRouter,
  firecrawlExtract,
  jinaExtract,
  loadConfig,
  normalizeConfig,
  readCooldowns,
  tavilyExtract,
  tinyfetchExtract,
} from "../server/core.js"

const KEYS = ["BRAVE_SEARCH_API_KEY", "FIRECRAWL_API_KEY", "JINA_API_KEY", "TINYFISH_API_KEY", "TAVILY_API_KEY"]
const savedEnv = {}
for (const k of [...KEYS, "HYBRID_SEARCH_DIR", "EXA_API_KEY"]) savedEnv[k] = process.env[k]
const dirs = []
let testDir

function freshDir() {
  testDir = mkdtempSync(join(tmpdir(), "hybrid-search-test-"))
  dirs.push(testDir)
  process.env.HYBRID_SEARCH_DIR = testDir
  for (const k of KEYS) delete process.env[k]
  delete process.env.EXA_API_KEY
  return testDir
}

after(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

function writeJson(name, obj) {
  writeFileSync(join(testDir, name), JSON.stringify(obj), "utf8")
}
function writeConfig(cfg) {
  writeJson("config.json", cfg)
}
function baseConfig(over = {}) {
  return {
    version: 1,
    mode: "fallback",
    single: "exa",
    search: [{ id: "exa", enabled: true }],
    extract: [
      { id: "firecrawl", enabled: true },
      { id: "jina", enabled: true },
    ],
    enrich: 3,
    maxContent: 4000,
    timeoutMs: 8000,
    maxResults: 8,
    ...over,
  }
}

function fakeResponse(body, { status = 200, headers = {} } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        const key = Object.keys(headers).find((x) => x.toLowerCase() === String(name).toLowerCase())
        return key ? headers[key] : null
      },
    },
    json: async () => body,
  }
}

function makeFetch(handler) {
  const calls = []
  const fetchImpl = async (url, opts = {}) => {
    const call = { url: String(url), opts }
    calls.push(call)
    return handler(call, calls.length)
  }
  return { fetchImpl, calls }
}

function header(opts, name) {
  const entry = Object.entries(opts?.headers ?? {}).find(([k]) => k.toLowerCase() === name.toLowerCase())
  return entry?.[1]
}

function braveBody(rows) {
  return { web: { results: rows } }
}

test("normalizeConfig handles garbage, clamps, dedupes and strips hybrid from lists", () => {
  freshDir()
  assert.deepEqual(normalizeConfig(null), DEFAULTS)
  assert.deepEqual(normalizeConfig("junk"), DEFAULTS)
  assert.deepEqual(normalizeConfig(undefined), DEFAULTS)
  assert.deepEqual(normalizeConfig({}), DEFAULTS)
  assert.deepEqual(normalizeConfig([]), DEFAULTS)

  const cfg = normalizeConfig({
    mode: "bogus",
    single: 123,
    enrich: 99,
    maxContent: 1,
    timeoutMs: 999999,
    maxResults: 0,
    search: [
      { id: "brave", enabled: true },
      { id: "brave", enabled: false },
      { id: "hybrid", enabled: true },
      { id: "Bad ID!", enabled: true },
      { id: "exa", enabled: "yes" },
      "junk",
      { id: "tavily" },
      { id: "  exa2  ", enabled: true },
    ],
    extract: [
      { id: "hybrid", enabled: true },
      { id: "jina", enabled: true },
      { id: "jina", enabled: true },
    ],
  })
  assert.equal(cfg.mode, "hybrid")
  assert.equal(cfg.single, "exa")
  assert.equal(cfg.enrich, 5)
  assert.equal(cfg.maxContent, 500)
  assert.equal(cfg.timeoutMs, 30000)
  assert.equal(cfg.maxResults, 1)
  assert.deepEqual(cfg.search, [
    { id: "brave", enabled: true },
    { id: "exa", enabled: false },
    { id: "tavily", enabled: false },
    { id: "exa2", enabled: true },
  ])
  assert.deepEqual(cfg.extract, [{ id: "jina", enabled: true }])

  // Truncation and lower clamps.
  const cfg2 = normalizeConfig({ enrich: 2.9, maxContent: 20000.7, timeoutMs: -5, maxResults: 99 })
  assert.equal(cfg2.enrich, 2)
  assert.equal(cfg2.maxContent, 20000)
  assert.equal(cfg2.timeoutMs, 1000)
  assert.equal(cfg2.maxResults, 10)
  // Defaults are not shared/mutated.
  cfg.search[0].enabled = false
  assert.equal(DEFAULTS.search[0].enabled, true)
})

test("loadConfig: missing file, broken JSON, and no caching", () => {
  freshDir()
  assert.deepEqual(loadConfig(), DEFAULTS)
  writeFileSync(join(testDir, "config.json"), "{not json", "utf8")
  assert.deepEqual(loadConfig(), DEFAULTS)
  writeConfig(baseConfig({ mode: "fallback", enrich: 1 }))
  assert.equal(loadConfig().enrich, 1)
  writeConfig(baseConfig({ mode: "fallback", enrich: 2 }))
  assert.equal(loadConfig().enrich, 2)
})

test("apiKey: env beats secrets.json, foreign names are rejected", () => {
  freshDir()
  writeJson("secrets.json", {
    BRAVE_SEARCH_API_KEY: "file-brave",
    FIRECRAWL_API_KEY: "file-fire",
    EXA_API_KEY: "file-exa",
    SOMETHING_ELSE: "file-other",
  })
  assert.equal(apiKey("BRAVE_SEARCH_API_KEY"), "file-brave")
  process.env.BRAVE_SEARCH_API_KEY = "env-brave"
  assert.equal(apiKey("BRAVE_SEARCH_API_KEY"), "env-brave")
  delete process.env.BRAVE_SEARCH_API_KEY
  assert.equal(apiKey("BRAVE_SEARCH_API_KEY"), "file-brave")

  process.env.EXA_API_KEY = "env-exa"
  assert.equal(apiKey("EXA_API_KEY"), undefined)
  assert.equal(apiKey("SOMETHING_ELSE"), undefined)
  assert.equal(apiKey("TAVILY_API_KEY"), undefined)
  assert.equal(apiKey(""), undefined)
})

test("braveSearch: freshness, header and row normalization", async () => {
  freshDir()
  process.env.BRAVE_SEARCH_API_KEY = "test-brave-key"
  const { fetchImpl, calls } = makeFetch(async () =>
    fakeResponse(
      braveBody([
        { url: " https://a.example/1 ", title: "A", description: "snip-a", page_age: "2024-01-02T00:00:00.000Z" },
        { url: "https://a.example/1", title: "dupe" },
        { title: "no url" },
        { url: "https://a.example/2", snippet: "snip-b", page_age: "not-a-date" },
      ]),
    ),
  )
  const originalFetch = globalThis.fetch
  globalThis.fetch = fetchImpl
  try {
    const rows = await braveSearch("breaking news today", undefined, 5)
    assert.deepEqual(rows, [
      { url: "https://a.example/1", title: "A", snippet: "snip-a", published: Date.parse("2024-01-02T00:00:00.000Z") },
      { url: "https://a.example/2", snippet: "snip-b" },
    ])
    assert.equal(header(calls[0].opts, "x-subscription-token"), "test-brave-key")
    assert.equal(header(calls[0].opts, "accept"), "application/json")
    assert.equal(new URL(calls[0].url).searchParams.get("freshness"), "pd")
    assert.equal(new URL(calls[0].url).searchParams.get("count"), "5")

    await braveSearch("news headlines", undefined, 3)
    assert.equal(new URL(calls[1].url).searchParams.get("freshness"), "pw")
    await braveSearch("release dates announced", undefined, 3)
    assert.equal(new URL(calls[2].url).searchParams.get("freshness"), "pm")
    await braveSearch("plain query about rivers", undefined, 3)
    assert.equal(new URL(calls[3].url).searchParams.get("freshness"), null)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("fallback: order, brave fails locally, second empty, third wins", async () => {
  freshDir()
  writeConfig(
    baseConfig({
      mode: "fallback",
      search: [
        { id: "brave", enabled: true },
        { id: "tavily", enabled: true },
        { id: "exa", enabled: true },
      ],
    }),
  )
  const queryCalls = []
  const query = async ({ providerID }) => {
    queryCalls.push(providerID)
    if (providerID === "tavily") return { data: { results: [] } }
    if (providerID === "exa") {
      return {
        data: {
          results: [
            { url: "https://a.example/1", title: "A", content: "alpha", time: { published: 1700000000000 } },
            { url: "https://a.example/2" },
          ],
        },
      }
    }
    throw new Error(`unexpected provider ${providerID}`)
  }
  const { fetchImpl, calls } = makeFetch(async () => {
    throw new Error("brave must fail before fetch (no key)")
  })
  const router = createRouter({ query, providers: async () => ({ data: [] }), fetchImpl })
  const results = await router.execute({ query: "some query" })
  assert.deepEqual(results, [
    { url: "https://a.example/1", title: "A", content: "alpha", time: { published: 1700000000000 } },
    { url: "https://a.example/2", time: {} },
  ])
  assert.deepEqual(queryCalls, ["tavily", "exa"])
  assert.equal(calls.length, 0)
  const last = JSON.parse(readFileSync(join(testDir, "last.json"), "utf8"))
  assert.equal(last.mode, "fallback")
  assert.deepEqual(last.search.used, "exa")
  assert.deepEqual(
    last.search.tried.map((t) => [t.id, t.ok, t.count]),
    [
      ["brave", false, 0],
      ["tavily", false, 0],
      ["exa", true, 2],
    ],
  )
  assert.equal(last.results, 2)
  assert.equal(last.error, null)
})

test("never calls query with providerID hybrid (lists and single)", async () => {
  freshDir()
  const queryCalls = []
  const query = async ({ providerID }) => {
    queryCalls.push(providerID)
    return { results: [{ url: "https://a.example/x", content: "ok" }] }
  }
  const router = createRouter({ query, fetchImpl: async () => fakeResponse(braveBody([])) })

  writeConfig(
    baseConfig({
      mode: "fallback",
      search: [
        { id: "hybrid", enabled: true },
        { id: "exa", enabled: true },
      ],
    }),
  )
  await router.execute({ query: "q1" })
  assert.deepEqual(queryCalls, ["exa"])

  // single = "hybrid" behaves as fallback over the search list.
  queryCalls.length = 0
  writeConfig(
    baseConfig({
      mode: "single",
      single: "hybrid",
      search: [{ id: "exa", enabled: true }],
    }),
  )
  const results = await router.execute({ query: "q2" })
  assert.equal(results.length, 1)
  assert.deepEqual(queryCalls, ["exa"])
  assert.ok(!queryCalls.includes("hybrid"))
})

test("single with brave uses the local brave search", async () => {
  freshDir()
  process.env.BRAVE_SEARCH_API_KEY = "test-brave-key"
  writeConfig(baseConfig({ mode: "single", single: "brave" }))
  let queryCalled = false
  const query = async () => {
    queryCalled = true
    return []
  }
  const { fetchImpl, calls } = makeFetch(async () =>
    fakeResponse(
      braveBody([
        { url: "https://a.example/1", title: "A", description: "snip", page_age: "2024-03-04T00:00:00.000Z" },
      ]),
    ),
  )
  const router = createRouter({ query, fetchImpl })
  const results = await router.execute({ query: "hello brave" })
  assert.equal(queryCalled, false)
  assert.equal(calls.length, 1)
  assert.equal(header(calls[0].opts, "x-subscription-token"), "test-brave-key")
  assert.deepEqual(results, [
    { url: "https://a.example/1", title: "A", content: "snip", time: { published: Date.parse("2024-03-04T00:00:00.000Z") } },
  ])
})

test("single with a built-in id accepts all query() result shapes", async () => {
  freshDir()
  writeConfig(baseConfig({ mode: "single", single: "exa" }))
  const rows = [{ url: "https://a.example/1", title: "A", content: "alpha", time: { published: 1700000000000 } }]
  const expected = [{ url: "https://a.example/1", title: "A", content: "alpha", time: { published: 1700000000000 } }]
  const shapes = [
    () => ({ data: { providerID: "exa", results: rows } }),
    () => ({ results: rows }),
    () => ({ data: rows }),
    () => rows,
  ]
  for (const shape of shapes) {
    const seen = []
    const query = async (args) => {
      seen.push(args)
      return shape()
    }
    const router = createRouter({ query, fetchImpl: async () => fakeResponse({}) })
    assert.deepEqual(await router.execute({ query: "q" }), expected)
    assert.deepEqual(seen, [{ query: "q", providerID: "exa" }])
  }
})

test("hybrid: extractor 1 fails, extractor 2 wins, content is cut to maxContent", async () => {
  freshDir()
  writeConfig(
    baseConfig({
      mode: "hybrid",
      search: [{ id: "exa", enabled: true }],
      extract: [
        { id: "firecrawl", enabled: true },
        { id: "jina", enabled: true },
      ],
      enrich: 2,
      maxContent: 500,
    }),
  )
  process.env.FIRECRAWL_API_KEY = "fc-test"
  const query = async () => ({
    results: [
      { url: "https://a.example/1", title: "One", content: "orig-1" },
      { url: "https://a.example/2", title: "Two", content: "orig-2" },
      { url: "https://a.example/3", title: "Three", content: "orig-3" },
    ],
  })
  const { fetchImpl, calls } = makeFetch(async (call) => {
    if (call.url.includes("api.firecrawl.dev")) return fakeResponse({}, { status: 500 })
    if (call.url.includes("r.jina.ai")) return fakeResponse({ data: { content: "x".repeat(600) } })
    throw new Error(`unexpected fetch ${call.url}`)
  })
  const router = createRouter({ query, fetchImpl })
  const results = await router.execute({ query: "hybrid query" })
  assert.equal(results.length, 3)
  assert.equal(results[0].content, "x".repeat(500))
  assert.equal(results[1].content, "x".repeat(500))
  assert.equal(results[2].content, "orig-3")
  assert.equal(calls.filter((c) => c.url.includes("api.firecrawl.dev")).length, 2)
  assert.equal(calls.filter((c) => c.url.includes("r.jina.ai")).length, 2)
  const last = JSON.parse(readFileSync(join(testDir, "last.json"), "utf8"))
  assert.deepEqual(last.extract, [
    { id: "firecrawl", ok: 0, fail: 2 },
    { id: "jina", ok: 2, fail: 0 },
  ])
  assert.equal(last.search.used, "exa")
})

test("hybrid with enrich=0 does no extraction", async () => {
  freshDir()
  writeConfig(
    baseConfig({
      mode: "hybrid",
      search: [{ id: "exa", enabled: true }],
      extract: [{ id: "jina", enabled: true }],
      enrich: 0,
    }),
  )
  const query = async () => ({ results: [{ url: "https://a.example/1", content: "orig" }] })
  const { fetchImpl, calls } = makeFetch(async () => fakeResponse({ data: { content: "should not be fetched" } }))
  const router = createRouter({ query, fetchImpl })
  const results = await router.execute({ query: "q" })
  assert.deepEqual(results, [{ url: "https://a.example/1", content: "orig", time: {} }])
  assert.equal(calls.length, 0)
  const last = JSON.parse(readFileSync(join(testDir, "last.json"), "utf8"))
  assert.deepEqual(last.extract, [])
})

test("extractors: tavily keyless/key, jina bearer, tinyfetch key required, firecrawl retry", async () => {
  freshDir()

  // Tavily keyless.
  {
    const { fetchImpl, calls } = makeFetch(async () => fakeResponse({ results: [{ raw_content: "abcdefgh" }] }))
    const original = globalThis.fetch
    globalThis.fetch = fetchImpl
    try {
      assert.equal(await tavilyExtract("https://a.example/1", undefined, 3), "abc")
    } finally {
      globalThis.fetch = original
    }
    assert.equal(header(calls[0].opts, "x-tavily-access-mode"), "keyless")
    assert.equal(header(calls[0].opts, "authorization"), undefined)
    assert.deepEqual(JSON.parse(calls[0].opts.body), { urls: ["https://a.example/1"], format: "markdown" })
  }

  // Tavily with key.
  process.env.TAVILY_API_KEY = "tvly-test"
  {
    const { fetchImpl, calls } = makeFetch(async () => fakeResponse({ results: [{ raw_content: "body" }] }))
    const routerFetch = fetchImpl
    // Go through createRouter-independent path: use global fetch swap.
    const original = globalThis.fetch
    globalThis.fetch = routerFetch
    try {
      assert.equal(await tavilyExtract("https://a.example/1", undefined, 100), "body")
    } finally {
      globalThis.fetch = original
    }
    assert.equal(header(calls[0].opts, "authorization"), "Bearer tvly-test")
    assert.equal(header(calls[0].opts, "x-tavily-access-mode"), undefined)
  }
  delete process.env.TAVILY_API_KEY

  // Jina: no key -> no Authorization; with key -> Bearer.
  {
    const { fetchImpl, calls } = makeFetch(async () => fakeResponse({ data: { content: "jina-body" } }))
    const original = globalThis.fetch
    globalThis.fetch = fetchImpl
    try {
      assert.equal(await jinaExtract("https://a.example/9", undefined, 100), "jina-body")
      process.env.JINA_API_KEY = "jina-test"
      assert.equal(await jinaExtract("https://a.example/9", undefined, 100), "jina-body")
    } finally {
      globalThis.fetch = original
      delete process.env.JINA_API_KEY
    }
    assert.ok(calls[0].url.startsWith("https://r.jina.ai/https://a.example/9"))
    assert.equal(header(calls[0].opts, "authorization"), undefined)
    assert.equal(header(calls[0].opts, "accept"), "application/json")
    assert.equal(header(calls[1].opts, "authorization"), "Bearer jina-test")
  }

  // Tinyfetch without key: undefined, no fetch. With key: X-API-Key + text.
  {
    const { fetchImpl, calls } = makeFetch(async () => fakeResponse({ results: [{ text: "tiny-body" }] }))
    const original = globalThis.fetch
    globalThis.fetch = fetchImpl
    try {
      assert.equal(await tinyfetchExtract("https://a.example/1", undefined, 100), undefined)
      assert.equal(calls.length, 0)
      process.env.TINYFISH_API_KEY = "tiny-test"
      assert.equal(await tinyfetchExtract("https://a.example/1", undefined, 100), "tiny-body")
    } finally {
      globalThis.fetch = original
      delete process.env.TINYFISH_API_KEY
    }
    assert.equal(header(calls[0].opts, "x-api-key"), "tiny-test")
    assert.deepEqual(JSON.parse(calls[0].opts.body), { urls: ["https://a.example/1"], format: "markdown" })
  }

  // Firecrawl: no key -> undefined/no fetch; 429 then 200 -> markdown.
  {
    const { fetchImpl, calls } = makeFetch(async (call, n) =>
      n === 1 ? fakeResponse({}, { status: 429, headers: { "retry-after": "0" } }) : fakeResponse({ data: { markdown: "fc-body" } }),
    )
    const original = globalThis.fetch
    globalThis.fetch = fetchImpl
    try {
      assert.equal(await firecrawlExtract("https://a.example/1", undefined, 100), undefined)
      assert.equal(calls.length, 0)
      process.env.FIRECRAWL_API_KEY = "fc-test"
      assert.equal(await firecrawlExtract("https://a.example/1", undefined, 100), "fc-body")
      assert.equal(calls.length, 2)
      assert.equal(header(calls[0].opts, "authorization"), "Bearer fc-test")
    } finally {
      globalThis.fetch = original
      delete process.env.FIRECRAWL_API_KEY
    }
  }
})

test("output shape is exact: time always present, no undefined keys", async () => {
  freshDir()
  writeConfig(baseConfig({ mode: "single", single: "exa" }))
  const query = async () => ({
    results: [
      { url: "https://a.example/only" },
      { url: "https://a.example/full", title: "T", content: "C", time: { published: 1700000000000 } },
      { url: "https://a.example/empty", title: "", content: "", time: {} },
      { url: "https://a.example/snip", snippet: "from-snippet", published: "2024-01-01T00:00:00.000Z" },
      { url: "   " },
      { noUrl: true },
    ],
  })
  const router = createRouter({ query, fetchImpl: async () => fakeResponse({}) })
  const results = await router.execute({ query: "q" })
  assert.deepEqual(results, [
    { url: "https://a.example/only", time: {} },
    { url: "https://a.example/full", title: "T", content: "C", time: { published: 1700000000000 } },
    { url: "https://a.example/empty", time: {} },
    { url: "https://a.example/snip", content: "from-snippet", time: { published: Date.parse("2024-01-01T00:00:00.000Z") } },
  ])
  for (const row of results) {
    assert.ok("time" in row)
    assert.ok(!Object.values(row).includes(undefined))
    assert.ok(!Object.values(row.time).includes(undefined))
  }
})

test("last.json is written without the query or any URLs", async () => {
  freshDir()
  writeConfig(baseConfig({ mode: "single", single: "exa" }))
  const secretQuery = "super-secret-query-123"
  const query = async () => ({
    results: [{ url: "https://private.example/secret-path/page", title: "T", content: "C" }],
  })
  const router = createRouter({ query, fetchImpl: async () => fakeResponse({}) })
  await router.execute({ query: secretQuery })
  const raw = readFileSync(join(testDir, "last.json"), "utf8")
  assert.ok(!raw.includes(secretQuery))
  assert.doesNotMatch(raw, /private-marker|private%20test|example\.org/)
  assert.ok(!raw.includes("private.example"))
  assert.ok(!raw.includes("secret-path"))
  const last = JSON.parse(raw)
  assert.equal(last.query_chars, secretQuery.length)
  assert.equal(last.results, 1)
  assert.equal(last.search.used, "exa")
  assert.equal(last.error, null)
  assert.equal(typeof last.at, "number")
  assert.ok(!existsSync(join(testDir, "last.json.tmp")))
})

test("custom writeLast receives the last object", async () => {
  freshDir()
  writeConfig(baseConfig({ mode: "single", single: "exa" }))
  const captured = []
  const router = createRouter({
    query: async () => ({ results: [{ url: "https://a.example/1" }] }),
    fetchImpl: async () => fakeResponse({}),
    writeLast: async (last) => captured.push(last),
  })
  await router.execute({ query: "abc" })
  assert.equal(captured.length, 1)
  assert.equal(captured[0].query_chars, 3)
  assert.ok(!("query" in captured[0]))
})

test("all providers fail: thrown error lists ids/reasons but never the query", async () => {
  freshDir()
  const secretQuery = "private test query"
  writeConfig(
    baseConfig({
      mode: "fallback",
      search: [
        { id: "brave", enabled: true },
        { id: "tavily", enabled: true },
      ],
    }),
  )
  const query = async ({ query }) => {
    throw new Error(`boom ${query} ${encodeURIComponent(query)} https://example.org/path private-marker`)
  }
  const router = createRouter({ query, fetchImpl: async () => fakeResponse({}) })
  await assert.rejects(router.execute({ query: secretQuery }), (err) => {
    assert.ok(err.message.includes("brave"), err.message)
    assert.ok(err.message.includes("tavily"), err.message)
    assert.ok(err.message.includes("not configured"), err.message)
    assert.match(err.message, /provider request failed/)
    assert.doesNotMatch(err.message, /private-marker|private%20test|example\.org/)
    assert.ok(!err.message.includes(secretQuery), err.message)
    return true
  })
  const raw = readFileSync(join(testDir, "last.json"), "utf8")
  assert.ok(!raw.includes(secretQuery))
  assert.doesNotMatch(raw, /private-marker|private%20test|example\.org/)
  const last = JSON.parse(raw)
  assert.equal(last.results, 0)
  assert.equal(last.search.used, null)
  assert.equal(last.search.tried.length, 2)
  assert.ok(typeof last.error === "string" && last.error.length > 0)
  assert.ok(!last.error.includes(secretQuery))
})

test("braveExecute returns final shape and respects maxResults", async () => {
  freshDir()
  process.env.BRAVE_SEARCH_API_KEY = "test-brave-key"
  writeConfig(baseConfig({ mode: "hybrid", maxResults: 1 }))
  const { fetchImpl } = makeFetch(async () =>
    fakeResponse(
      braveBody([
        { url: "https://a.example/1", description: "one" },
        { url: "https://a.example/2", description: "two" },
      ]),
    ),
  )
  const router = createRouter({ query: async () => [], fetchImpl })
  assert.deepEqual(await router.braveExecute({ query: "q" }), [
    { url: "https://a.example/1", content: "one", time: {} },
  ])
})

test("every provider answers with zero results: returns [] instead of an error", async () => {
  freshDir()
  writeConfig(baseConfig({ search: [{ id: "exa", enabled: true }, { id: "tavily", enabled: true }] }))
  const asked = []
  const query = async ({ providerID }) => {
    asked.push(providerID)
    return { data: { providerID, results: [] } }
  }
  const router = createRouter({ query })
  assert.deepEqual(await router.execute({ query: "nothing anywhere" }), [])
  assert.deepEqual(asked, ["exa", "tavily"])
  const last = JSON.parse(readFileSync(join(testDir, "last.json"), "utf8"))
  assert.equal(last.error, null)
  assert.equal(last.results, 0)
})

test("a hand-edited config.json with a BOM still loads", async () => {
  freshDir()
  writeFileSync(join(testDir, "config.json"), "﻿" + JSON.stringify(baseConfig({ mode: "single", single: "tavily" })), "utf8")
  assert.equal(loadConfig().single, "tavily")
})

test("content from the search provider is capped at maxContent too", async () => {
  freshDir()
  writeConfig(baseConfig({ maxContent: 500 }))
  const query = async () => ({ data: { results: [{ url: "https://a.example/x", content: "z".repeat(5000), time: {} }] } })
  const [row] = await createRouter({ query }).execute({ query: "long page" })
  assert.equal(row.content.length, 500)
})

function readCooldownsFile() {
  const file = join(testDir, "cooldowns.json")
  if (!existsSync(file)) return {}
  return JSON.parse(readFileSync(file, "utf8")).providers
}
function writeCooldownsFile(providers) {
  writeJson("cooldowns.json", { version: 1, providers })
}
function readLast() {
  return JSON.parse(readFileSync(join(testDir, "last.json"), "utf8"))
}
function legacyKeyMark(id, recordedAt, key) {
  return createHash("sha256").update(`hybrid-search:${id}:${recordedAt}:${key}`).digest("hex").slice(0, 16)
}

test("quota cooldown: exhausted firecrawl extractor falls back to jina, then regains priority after reset", async () => {
  freshDir()
  process.env.FIRECRAWL_API_KEY = "fc-test"
  try {
    writeConfig(
      baseConfig({
        mode: "hybrid",
        search: [{ id: "exa", enabled: true }],
        extract: [
          { id: "firecrawl", enabled: true },
          { id: "jina", enabled: true },
        ],
        enrich: 1,
      }),
    )
    const resetIso = "2027-01-06T17:10:34.202Z"
    const resetMs = Date.parse(resetIso)
    let now = Date.parse("2026-12-14T21:00:00.000Z")
    let firecrawlExhausted = true
    let firecrawlCalls = 0
    let jinaCalls = 0
    const { fetchImpl } = makeFetch(async (call) => {
      if (call.url.includes("api.firecrawl.dev")) {
        firecrawlCalls += 1
        if (firecrawlExhausted) {
          return fakeResponse(
            {
              success: false,
              code: "insufficient_credits",
              error: "Insufficient credits to perform this request",
              resets_at: resetIso,
            },
            { status: 402 },
          )
        }
        return fakeResponse({ data: { markdown: "fc-body" } })
      }
      if (call.url.includes("r.jina.ai")) {
        jinaCalls += 1
        return fakeResponse({ data: { content: "jina-body" } })
      }
      throw new Error(`unexpected fetch ${call.url}`)
    })
    const query = async () => ({ results: [{ url: "https://a.example/1", title: "One" }] })
    const router = createRouter({ query, fetchImpl, now: () => now })

    const first = await router.execute({ query: "q1" })
    assert.equal(first[0].content, "jina-body")
    assert.equal(firecrawlCalls, 1)
    assert.equal(jinaCalls, 1)
    let cooldowns = readCooldownsFile()
    assert.equal(cooldowns.firecrawl, undefined)
    assert.equal(cooldowns["extract.firecrawl"].until, resetMs)
    assert.equal(cooldowns["extract.firecrawl"].reason, "insufficient_credits")
    assert.equal(cooldowns["extract.firecrawl"].status, 402)
    assert.equal(loadConfig().extract[0].enabled, true)
    assert.equal(loadConfig().extract[0].id, "firecrawl")
    let last = JSON.parse(readFileSync(join(testDir, "last.json"), "utf8"))
    assert.equal(last.cooldowns[0].id, "extract.firecrawl")
    assert.equal(last.cooldowns[0].until, resetMs)

    // While paused, firecrawl is not called at all: jina serves every URL.
    now = resetMs - 1000
    const second = await router.execute({ query: "q2" })
    assert.equal(second[0].content, "jina-body")
    assert.equal(firecrawlCalls, 1)
    assert.equal(jinaCalls, 2)
    assert.deepEqual(JSON.parse(readFileSync(join(testDir, "last.json"), "utf8")).extract, [{ id: "jina", ok: 1, fail: 0 }])
    assert.ok(!existsSync(join(testDir, "cooldowns.json.tmp")))

    // After the reset instant firecrawl returns in its original first position.
    firecrawlExhausted = false
    now = resetMs + 1
    const third = await router.execute({ query: "q3" })
    assert.equal(third[0].content, "fc-body")
    assert.equal(firecrawlCalls, 2)
    assert.equal(jinaCalls, 2)
    last = JSON.parse(readFileSync(join(testDir, "last.json"), "utf8"))
    assert.equal(last.cooldowns, undefined)
    assert.deepEqual(last.extract, [{ id: "firecrawl", ok: 1, fail: 0 }])
  } finally {
    delete process.env.FIRECRAWL_API_KEY
  }
})

test("quota cooldown: built-in search provider on 402 is skipped until resets_at, then returns to its priority slot", async () => {
  freshDir()
  writeConfig(
    baseConfig({
      mode: "fallback",
      search: [
        { id: "exa", enabled: true },
        { id: "tavily", enabled: true },
      ],
    }),
  )
  const resetIso = "2027-01-06T17:10:34.202Z"
  const resetMs = Date.parse(resetIso)
  let now = Date.parse("2026-12-14T21:00:00.000Z")
  let exaExhausted = true
  const calls = []
  const query = async ({ providerID }) => {
    calls.push(providerID)
    if (providerID === "exa") {
      if (exaExhausted) {
        throw new Error(`402 Payment Required: {"code":"insufficient_credits","resets_at":"${resetIso}","query":"private"}`)
      }
      return { data: { results: [{ url: "https://a.example/exa", content: "from-exa" }] } }
    }
    if (providerID === "tavily") {
      return { data: { results: [{ url: "https://a.example/tavily", content: "from-tavily" }] } }
    }
    throw new Error(`unexpected provider ${providerID}`)
  }
  const router = createRouter({ query, now: () => now })

  const first = await router.execute({ query: "q1" })
  assert.deepEqual(calls, ["exa", "tavily"])
  assert.equal(first[0].url, "https://a.example/tavily")
  const cooldowns = readCooldownsFile()
  assert.equal(cooldowns.exa.until, resetMs)
  assert.equal(cooldowns.exa.status, 402)
  assert.equal(cooldowns.exa.reason, "insufficient_credits")
  const rawCooldowns = readFileSync(join(testDir, "cooldowns.json"), "utf8")
  assert.ok(!rawCooldowns.includes("private"))
  let last = JSON.parse(readFileSync(join(testDir, "last.json"), "utf8"))
  assert.equal(last.search.used, "tavily")
  assert.equal(last.search.paused, undefined)
  assert.equal(last.cooldowns[0].id, "exa")

  // Next search while paused never calls exa and reports it as paused.
  calls.length = 0
  now = resetMs - 5000
  const second = await router.execute({ query: "q2" })
  assert.deepEqual(calls, ["tavily"])
  assert.equal(second[0].url, "https://a.example/tavily")
  last = JSON.parse(readFileSync(join(testDir, "last.json"), "utf8"))
  assert.deepEqual(last.search.paused, [{ id: "exa", until: resetMs }])

  // Config order and enabled flags were never touched.
  assert.deepEqual(loadConfig().search, [
    { id: "exa", enabled: true },
    { id: "tavily", enabled: true },
  ])

  // Renewal: exa is first again and tavily is not needed.
  exaExhausted = false
  calls.length = 0
  now = resetMs + 1000
  const third = await router.execute({ query: "q3" })
  assert.deepEqual(calls, ["exa"])
  assert.equal(third[0].url, "https://a.example/exa")
})

test("an error that quotes the query is not a quota error because of the query's words", async () => {
  const now = Date.parse("2026-12-14T21:00:00.000Z")
  const q = "why is payment required"
  for (const quoted of [q, encodeURIComponent(q)]) {
    freshDir()
    writeConfig(baseConfig({ mode: "fallback", search: [{ id: "tavily", enabled: true }, { id: "exa", enabled: true }] }))
    const query = async ({ providerID }) => {
      if (providerID === "tavily") throw new Error(`upstream failed for ${quoted}`)
      return { data: { results: [{ url: "https://a.example/exa", content: "ok" }] } }
    }
    await createRouter({ query, now: () => now }).execute({ query: q })
    assert.equal(readCooldownsFile().tavily.kind, "transient")
  }
  // A short query never erases the status of a real quota error.
  freshDir()
  writeConfig(baseConfig({ mode: "fallback", search: [{ id: "tavily", enabled: true }, { id: "exa", enabled: true }] }))
  const query = async ({ providerID }) => {
    if (providerID === "tavily") throw new Error("HTTP 402")
    return { data: { results: [{ url: "https://a.example/exa", content: "ok" }] } }
  }
  await createRouter({ query, now: () => now }).execute({ query: "402" })
  assert.equal(readCooldownsFile().tavily.kind, undefined)
  assert.equal(readCooldownsFile().tavily.status, 402)
})

test("transient 429 demotes a provider instead of blocking it", async () => {
  freshDir()
  writeConfig(
    baseConfig({
      mode: "fallback",
      search: [
        { id: "tavily", enabled: true },
        { id: "exa", enabled: true },
      ],
    }),
  )
  const now = Date.parse("2026-12-14T21:00:00.000Z")
  const calls = []
  let tavilyHealthy = false
  const query = async ({ providerID }) => {
    calls.push(providerID)
    if (providerID === "tavily") {
      if (!tavilyHealthy) throw new Error("429 RATE_LIMITED rate limit exceeded")
      return { data: { results: [{ url: "https://a.example/tavily", content: "tavily-ok" }] } }
    }
    return { data: { results: [{ url: "https://a.example/exa", content: "ok" }] } }
  }
  const router = createRouter({ query, now: () => now })
  await router.execute({ query: "q1" })
  await router.execute({ query: "q2" })
  assert.deepEqual(calls, ["tavily", "exa", "exa"])
  let cooldowns = readCooldownsFile()
  assert.deepEqual(cooldowns.tavily, {
    until: now + 60000,
    reason: "HTTP 429",
    status: 429,
    recordedAt: now,
    kind: "transient",
  })
  let last = readLast()
  assert.deepEqual(last.search.paused, [{ id: "tavily", until: now + 60000, kind: "transient" }])
  assert.deepEqual(last.cooldowns, [{ id: "tavily", until: now + 60000, kind: "transient", reason: "HTTP 429" }])
  // After the pause expires it is tried first again, and its success clears the transient pause.
  tavilyHealthy = true
  calls.length = 0
  const later = createRouter({ query, now: () => now + 60000 })
  await later.execute({ query: "q3" })
  assert.deepEqual(calls, ["tavily"])
  assert.equal(readLast().search.paused, undefined)
  assert.equal(readLast().cooldowns, undefined)
})

test("quota cooldown: brave QUOTA_LIMITED uses the longest reset window and pauses the direct brave provider", async () => {
  freshDir()
  process.env.BRAVE_SEARCH_API_KEY = "test-brave-key"
  try {
    writeConfig(
      baseConfig({
        mode: "fallback",
        search: [
          { id: "brave", enabled: true },
          { id: "exa", enabled: true },
        ],
      }),
    )
    const now = Date.parse("2026-12-14T21:00:00.000Z")
    const longWindowSeconds = 2678400
    let braveExhausted = true
    let braveCalls = 0
    const exaCalls = []
    const { fetchImpl } = makeFetch(async () => {
      braveCalls += 1
      if (braveExhausted) {
        return fakeResponse(
          { type: "ErrorResponse", error: { code: "QUOTA_LIMITED", message: "Quota exceeded" } },
          { status: 429, headers: { "x-ratelimit-reset": `1, ${longWindowSeconds}` } },
        )
      }
      return fakeResponse(braveBody([{ url: "https://a.example/brave", title: "B", description: "brave-body" }]))
    })
    const query = async ({ providerID }) => {
      exaCalls.push(providerID)
      return { data: { results: [{ url: "https://a.example/exa", content: "from-exa" }] } }
    }
    const router = createRouter({ query, fetchImpl, now: () => now })
    const first = await router.execute({ query: "q1" })
    assert.equal(first[0].url, "https://a.example/exa")
    assert.equal(braveCalls, 1)
    const expectedUntil = now + longWindowSeconds * 1000
    assert.equal(readCooldownsFile().brave.until, expectedUntil)
    assert.equal(readCooldownsFile().brave.reason, "QUOTA_LIMITED")

    // Hybrid chain skips brave while paused.
    await router.execute({ query: "q2" })
    assert.equal(braveCalls, 1)
    assert.equal(exaCalls.length, 2)

    // The direct brave provider is paused too, without touching the network.
    await assert.rejects(router.braveExecute({ query: "q3" }), /paused until/)
    assert.equal(braveCalls, 1)

    // After renewal, brave is first in the chain again and direct calls work.
    braveExhausted = false
    const later = createRouter({ query, fetchImpl, now: () => expectedUntil + 1 })
    const third = await later.execute({ query: "q4" })
    assert.equal(third[0].url, "https://a.example/brave")
    assert.equal(braveCalls, 2)
    assert.equal(exaCalls.length, 2)
    const direct = await later.braveExecute({ query: "q5" })
    assert.equal(direct[0].url, "https://a.example/brave")
  } finally {
    delete process.env.BRAVE_SEARCH_API_KEY
  }
})

test("quota cooldown: single mode falls back to the chain while its provider is paused and uses the default cooldown without a reset date", async () => {
  freshDir()
  writeConfig(
    baseConfig({
      mode: "single",
      single: "exa",
      search: [
        { id: "exa", enabled: true },
        { id: "tavily", enabled: true },
      ],
    }),
  )
  let now = Date.parse("2026-12-14T21:00:00.000Z")
  let exaExhausted = true
  const calls = []
  const query = async ({ providerID }) => {
    calls.push(providerID)
    if (providerID === "exa") {
      if (exaExhausted) throw new Error("Insufficient credits: HTTP 402")
      return { data: { results: [{ url: "https://a.example/exa", content: "exa" }] } }
    }
    return { data: { results: [{ url: "https://a.example/tavily", content: "tavily" }] } }
  }
  const router = createRouter({ query, now: () => now })
  const first = await router.execute({ query: "q1" })
  assert.deepEqual(calls, ["exa", "tavily"])
  assert.equal(first[0].url, "https://a.example/tavily")
  assert.equal(readCooldownsFile().exa.until, now + DEFAULT_QUOTA_COOLDOWN_MS)

  // Still paused just before the fallback cooldown expires.
  now = now + DEFAULT_QUOTA_COOLDOWN_MS - 1
  calls.length = 0
  await router.execute({ query: "q2" })
  assert.deepEqual(calls, ["tavily"])

  // After it expires exa is tried first again.
  exaExhausted = false
  now = now + 2
  calls.length = 0
  const third = await router.execute({ query: "q3" })
  assert.deepEqual(calls, ["exa"])
  assert.equal(third[0].url, "https://a.example/exa")
})

test("all providers paused by quota fails with the paused ids and reset times, never the query", async () => {
  freshDir()
  writeConfig(baseConfig({ mode: "fallback", search: [{ id: "exa", enabled: true }] }))
  const resetIso = "2027-01-01T00:00:00.000Z"
  const now = Date.parse("2026-12-14T21:00:00.000Z")
  const query = async () => {
    throw new Error(`HTTP 402 insufficient credits resets_at ${resetIso} secret-query-marker`)
  }
  const router = createRouter({ query, now: () => now })
  await assert.rejects(router.execute({ query: "secret-query-marker" }), /provider request failed/)
  assert.equal(readCooldownsFile().exa.until, Date.parse(resetIso))
  // Second call: exa is paused from the start, so no request is made.
  const second = createRouter({
    query: async () => {
      throw new Error("should not be called")
    },
    now: () => now + 1000,
  })
  await assert.rejects(second.execute({ query: "another secret" }), (err) => {
    assert.match(err.message, /exa/)
    assert.match(err.message, /quota paused until/)
    assert.ok(!err.message.includes("another secret"))
    return true
  })
  const rawLast = readFileSync(join(testDir, "last.json"), "utf8")
  assert.ok(!rawLast.includes("another secret"))
})

test("a renewal date years away pauses for 35 days at most, also when it is already on disk", async () => {
  freshDir()
  const now = Date.parse("2026-12-14T21:00:00.000Z")
  const quota = classifyQuotaExhaustion("exa", { status: 402, message: 'insufficient_credits "resets_at":"2099-01-01T00:00:00Z"' }, now)
  assert.equal(quota.until, now + MAX_COOLDOWN_MS)

  writeConfig(baseConfig())
  writeJson("cooldowns.json", { version: 1, providers: { exa: { until: Date.parse("2099-01-01"), recordedAt: now } } })
  const query = async () => ({ data: { results: [{ url: "https://a.example/1" }] } })
  await assert.rejects(createRouter({ query, now: () => now + 1000 }).execute({ query: "q" }), /quota paused until/)
  const rows = await createRouter({ query, now: () => now + MAX_COOLDOWN_MS + 1 }).execute({ query: "q" })
  assert.equal(rows.length, 1)
})

test("a pause ends with the key that caused it, and the file does not hold the key", async () => {
  freshDir()
  writeConfig(baseConfig({ search: [{ id: "brave", enabled: true }, { id: "exa", enabled: true }] }))
  writeJson("secrets.json", { BRAVE_SEARCH_API_KEY: "made-up-old" })
  const keysSeen = []
  const { fetchImpl } = makeFetch(async ({ opts }) => {
    keysSeen.push(header(opts, "x-subscription-token"))
    return keysSeen.at(-1) === "made-up-old"
      ? fakeResponse({ error: { code: "QUOTA_LIMITED" } }, { status: 429 })
      : fakeResponse(braveBody([{ url: "https://a.example/brave" }]))
  })
  const router = createRouter({ query: async () => ({ data: { results: [{ url: "https://a.example/exa" }] } }), fetchImpl })
  await router.execute({ query: "q1" })
  await router.execute({ query: "q2" })
  assert.deepEqual(keysSeen, ["made-up-old"])
  assert.ok(!readFileSync(join(testDir, "cooldowns.json"), "utf8").includes("made-up"))
  writeJson("secrets.json", { BRAVE_SEARCH_API_KEY: "made-up-new" })
  assert.equal((await router.execute({ query: "q3" }))[0].url, "https://a.example/brave")
  assert.deepEqual(keysSeen, ["made-up-old", "made-up-new"])
})

test("retry.json lifts a pause of 0.3.0, and only pauses recorded before it", async () => {
  freshDir()
  writeConfig(baseConfig())
  const now = Date.now()
  const pause = (recordedAt) => writeJson("cooldowns.json", { version: 1, providers: { exa: { until: now + 60000, recordedAt } } })
  const router = createRouter({ query: async () => ({ data: { results: [{ url: "https://a.example/1" }] } }), now: () => now })
  pause(now - 5000)
  await assert.rejects(router.execute({ query: "q" }), /quota paused/)
  writeJson("retry.json", { version: 1, providers: { exa: now - 1000 } })
  assert.equal((await router.execute({ query: "q" })).length, 1)
  pause(now - 500)
  await assert.rejects(router.execute({ query: "q" }), /quota paused/)
})

test("a cooldowns.json from 0.3.0 still loads; a far-future one without recordedAt no longer pauses", async () => {
  freshDir()
  const now = Date.now()
  writeConfig(baseConfig({ mode: "fallback", search: [{ id: "exa", enabled: true }] }))
  writeJson("cooldowns.json", { version: 1, providers: { exa: { until: now + 60000, reason: "HTTP 402", status: 402 } } })
  await assert.rejects(createRouter({ query: async () => { throw new Error("paused provider was called") }, now: () => now }).execute({ query: "q" }), /quota paused/)
  writeJson("cooldowns.json", { version: 1, providers: { exa: { until: now + 365 * 24 * 60 * 60 * 1000 } } })
  const rows = await createRouter({ query: async () => ({ data: { results: [{ url: "https://a.example/1" }] } }), now: () => now }).execute({ query: "q" })
  assert.equal(rows.length, 1)
})

test("a number inside a message is not a status", async () => {
  const classify = (text) => classifyQuotaExhaustion("tavily", { message: text })
  assert.equal(classify("No results for 432 hz music"), null)
  assert.equal(classify("read 402 pages"), null)
  for (const text of ["HTTP 402", "status: 432", '"statusCode":402', "StatusCode error (402 POST https://api.example)", "402 Payment Required"]) {
    assert.ok(classify(text), text)
  }
})

test("two searches at once keep each other's pauses", async () => {
  freshDir()
  const search = (id) => ({ config: baseConfig({ search: [{ id, enabled: true }] }) })
  let release
  const both = new Promise((resolve) => (release = resolve))
  let waiting = 0
  const query = async () => {
    if (++waiting === 2) release()
    await both
    throw new Error("HTTP 402 insufficient credits")
  }
  await Promise.allSettled(["exa", "tavily"].map((id) => createRouter({ ...search(id), query }).execute({ query: "q" })))
  assert.deepEqual(Object.keys(readCooldownsFile()).sort(), ["exa", "tavily"])
})

test("a write that fails leaves no temporary file", async () => {
  freshDir()
  writeConfig(baseConfig())
  mkdirSync(join(testDir, "last.json", "inside"), { recursive: true })
  await createRouter({ query: async () => ({ data: { results: [{ url: "https://a.example/1" }] } }) }).execute({ query: "q" })
  assert.deepEqual(readdirSync(testDir).filter((name) => name.endsWith(".tmp")), [])
})

test("a cancelled search stops at once, tries nobody else and records nothing", async () => {
  freshDir()
  writeConfig(baseConfig({ search: [{ id: "exa", enabled: true }, { id: "tavily", enabled: true }] }))
  const controller = new AbortController()
  const calls = []
  const query = ({ providerID }) => {
    calls.push(providerID)
    return new Promise(() => {})
  }
  const running = createRouter({ query }).execute({ query: "q" }, { signal: controller.signal })
  controller.abort()
  await assert.rejects(running, /cancelled/)
  assert.deepEqual(calls, ["exa"])
  assert.equal(existsSync(join(testDir, "last.json")), false)
})

test("jina receives the route of a page that lives after the #", async () => {
  freshDir()
  const { fetchImpl, calls } = makeFetch(async () => fakeResponse({ data: { content: "text" } }))
  const originalFetch = globalThis.fetch
  globalThis.fetch = fetchImpl
  try {
    await jinaExtract("https://a.example/app#/docs")
    await jinaExtract("https://a.example/page#part")
  } finally {
    globalThis.fetch = originalFetch
  }
  assert.equal(calls[0].opts.method, "POST")
  assert.equal(JSON.parse(calls[0].opts.body).url, "https://a.example/app#/docs")
  assert.equal(calls[1].opts.method, "GET")
})

test("each project searches through its own connection, and the plugin package is pinned", () => {
  const server = new URL("../server/", import.meta.url)
  assert.doesNotMatch(readFileSync(new URL("index.ts", server), "utf8"), /^(?:let|var)\b/m)
  const pkg = JSON.parse(readFileSync(new URL("package.json", server), "utf8"))
  assert.match(pkg.dependencies["@opencode/plugin"], /^\d+\.\d+\.\d+$/)
  assert.ok(readFileSync(new URL("../plugin.toml", server), "utf8").includes(`version = "${pkg.version}"`))
})

test("VERSION is 0.5.0 and last.json carries it", async () => {
  freshDir()
  assert.equal(VERSION, "0.5.0")
  writeConfig(baseConfig({ mode: "single", single: "exa" }))
  await createRouter({ query: async () => ({ data: { results: [{ url: "https://a.example/1" }] } }) }).execute({ query: "q" })
  const last = readLast()
  assert.equal(last.version, "0.5.0")
  assert.equal(typeof last.version, "string")
  const pkg = JSON.parse(readFileSync(new URL("../server/package.json", import.meta.url), "utf8"))
  assert.equal(pkg.version, VERSION)
})

test("migration: old extractor pauses become extract.<id>, search pauses stay bare", () => {
  freshDir()
  const now = Date.parse("2026-12-14T21:00:00.000Z")
  const recordedAt = now - 1000
  const fcMark = legacyKeyMark("firecrawl", recordedAt, "old-fc")
  const braveMark = legacyKeyMark("brave", recordedAt, "old-brave")
  writeCooldownsFile({
    firecrawl: { until: now + 600000, reason: "insufficient_credits", status: 402, recordedAt, key: fcMark },
    tavily: { until: now + 600000, reason: "HTTP 402", status: 402, recordedAt },
    jina: { until: now + 600000, recordedAt, key: "none" },
    tinyfetch: { until: now + 600000, recordedAt },
    brave: { until: now + 600000, recordedAt, key: braveMark },
    exa: { until: now + 600000, recordedAt },
    "custom.search": { until: now + 600000, recordedAt, key: legacyKeyMark("custom.search", recordedAt, "k") },
  })
  const read = readCooldowns()
  assert.deepEqual(Object.keys(read).sort(), [
    "brave",
    "exa",
    "extract.custom.search",
    "extract.firecrawl",
    "extract.jina",
    "extract.tinyfetch",
    "tavily",
  ])
  assert.equal(read["extract.firecrawl"].until, now + 600000)
  assert.equal(read["extract.firecrawl"].key, fcMark)
  assert.equal(read["extract.jina"].key, "none")
  assert.equal(read.tavily.key, undefined)
  assert.equal(read.brave.key, braveMark)
  assert.equal(read.firecrawl, undefined)
})

test("migration: an existing extract.<id> entry wins only when it lasts longer", () => {
  freshDir()
  const now = Date.parse("2026-12-14T21:00:00.000Z")
  const recordedAt = now - 1000
  const fcMark = legacyKeyMark("firecrawl", recordedAt, "old-fc")
  const bare = { until: now + 1000, reason: "insufficient_credits", status: 402, recordedAt, key: fcMark }
  const prefixed = { until: now + 9000, reason: "HTTP 402", status: 402, recordedAt }
  writeCooldownsFile({ firecrawl: bare, "extract.firecrawl": prefixed })
  assert.equal(readCooldowns()["extract.firecrawl"].until, now + 9000)
  assert.equal(readCooldowns()["extract.firecrawl"].key, undefined)
  writeCooldownsFile({ firecrawl: { ...bare, until: now + 10000 }, "extract.firecrawl": prefixed })
  assert.equal(readCooldowns()["extract.firecrawl"].until, now + 10000)
  assert.equal(readCooldowns()["extract.firecrawl"].key, fcMark)
})

test("migration: legacy bare key mark still verifies, and a bare retry lifts the migrated pause", async () => {
  freshDir()
  process.env.FIRECRAWL_API_KEY = "old-fc"
  try {
    const now = Date.parse("2026-12-14T21:00:00.000Z")
    const recordedAt = now - 1000
    const legacy = {
      until: now + 600000,
      reason: "insufficient_credits",
      status: 402,
      recordedAt,
      key: legacyKeyMark("firecrawl", recordedAt, "old-fc"),
    }
    writeCooldownsFile({ firecrawl: legacy })
    writeConfig(baseConfig({
      mode: "hybrid",
      search: [{ id: "exa", enabled: true }],
      extract: [{ id: "firecrawl", enabled: true }, { id: "jina", enabled: true }],
      enrich: 1,
    }))
    const query = async () => ({ results: [{ url: "https://a.example/1", title: "One" }] })
    const { fetchImpl, calls } = makeFetch(async (call) => {
      if (call.url.includes("api.firecrawl.dev")) return fakeResponse({ data: { markdown: "fc-body" } })
      if (call.url.includes("r.jina.ai")) return fakeResponse({ data: { content: "jina-body" } })
      throw new Error(`unexpected fetch ${call.url}`)
    })
    const fcCalls = () => calls.filter((c) => c.url.includes("api.firecrawl.dev")).length
    const first = await createRouter({ query, fetchImpl, now: () => now }).execute({ query: "q1" })
    assert.equal(first[0].content, "jina-body")
    assert.equal(fcCalls(), 0)
    // A retry recorded under the old bare id lifts it.
    writeJson("retry.json", { version: 1, providers: { firecrawl: now - 500 } })
    calls.length = 0
    const second = await createRouter({ query, fetchImpl, now: () => now }).execute({ query: "q2" })
    assert.equal(second[0].content, "fc-body")
    assert.equal(fcCalls(), 1)
    // Without the retry, a changed key lifts a migrated pause whose mark was hashed with the bare id.
    writeJson("retry.json", { version: 1, providers: {} })
    writeCooldownsFile({ firecrawl: legacy })
    calls.length = 0
    const third = await createRouter({ query, fetchImpl, now: () => now }).execute({ query: "q3" })
    assert.equal(third[0].content, "jina-body")
    assert.equal(fcCalls(), 0)
    process.env.FIRECRAWL_API_KEY = "new-fc"
    calls.length = 0
    const fourth = await createRouter({ query, fetchImpl, now: () => now }).execute({ query: "q4" })
    assert.equal(fourth[0].content, "fc-body")
    assert.equal(fcCalls(), 1)
  } finally {
    delete process.env.FIRECRAWL_API_KEY
  }
})

test("extractor quota pause is keyed and a changed key lifts it", async () => {
  freshDir()
  process.env.FIRECRAWL_API_KEY = "old-fc"
  try {
    writeConfig(baseConfig({
      mode: "hybrid",
      search: [{ id: "exa", enabled: true }],
      extract: [{ id: "firecrawl", enabled: true }, { id: "jina", enabled: true }],
      enrich: 1,
    }))
    const now = Date.parse("2026-12-14T21:00:00.000Z")
    const query = async () => ({ results: [{ url: "https://a.example/1", title: "One" }] })
    let fcRequests = 0
    const { fetchImpl } = makeFetch(async (call) => {
      if (call.url.includes("api.firecrawl.dev")) {
        fcRequests += 1
        if (header(call.opts, "authorization") === "Bearer old-fc") {
          return fakeResponse({ success: false, code: "insufficient_credits", error: "Insufficient credits" }, { status: 402 })
        }
        return fakeResponse({ data: { markdown: "fc-body" } })
      }
      if (call.url.includes("r.jina.ai")) return fakeResponse({ data: { content: "jina-body" } })
      throw new Error(`unexpected fetch ${call.url}`)
    })
    const first = await createRouter({ query, fetchImpl, now: () => now }).execute({ query: "q1" })
    assert.equal(first[0].content, "jina-body")
    assert.equal(fcRequests, 1)
    const cooldowns = readCooldownsFile()
    assert.equal(cooldowns["extract.firecrawl"].status, 402)
    assert.match(cooldowns["extract.firecrawl"].key, /^[0-9a-f]{16}$/)
    assert.ok(!readFileSync(join(testDir, "cooldowns.json"), "utf8").includes("old-fc"))
    const second = await createRouter({ query, fetchImpl, now: () => now + 1000 }).execute({ query: "q2" })
    assert.equal(second[0].content, "jina-body")
    assert.equal(fcRequests, 1)
    process.env.FIRECRAWL_API_KEY = "new-fc"
    const third = await createRouter({ query, fetchImpl, now: () => now + 2000 }).execute({ query: "q3" })
    assert.equal(third[0].content, "fc-body")
    assert.equal(fcRequests, 2)
  } finally {
    delete process.env.FIRECRAWL_API_KEY
  }
})

test("search and extractor pauses for firecrawl are separate", async () => {
  freshDir()
  process.env.FIRECRAWL_API_KEY = "fc-test"
  try {
    writeConfig(baseConfig({
      mode: "hybrid",
      search: [{ id: "exa", enabled: true }],
      extract: [{ id: "firecrawl", enabled: true }, { id: "jina", enabled: true }],
      enrich: 1,
    }))
    const now = Date.parse("2026-12-14T21:00:00.000Z")
    const { fetchImpl, calls } = makeFetch(async (call) => {
      if (call.url.includes("api.firecrawl.dev")) {
        return fakeResponse({ success: false, code: "insufficient_credits", error: "Insufficient credits" }, { status: 402 })
      }
      if (call.url.includes("r.jina.ai")) return fakeResponse({ data: { content: "jina-body" } })
      throw new Error(`unexpected fetch ${call.url}`)
    })
    const query = async () => ({ results: [{ url: "https://a.example/1", title: "One" }] })
    const first = await createRouter({ query, fetchImpl, now: () => now }).execute({ query: "q1" })
    assert.equal(first[0].content, "jina-body")
    const cooldowns = readCooldownsFile()
    assert.ok(cooldowns["extract.firecrawl"])
    assert.equal(cooldowns.firecrawl, undefined)
    // The firecrawl search provider goes through OpenCode and is not paused by the extractor's quota.
    writeConfig(baseConfig({
      mode: "fallback",
      search: [{ id: "firecrawl", enabled: true }, { id: "exa", enabled: true }],
    }))
    const searchCalls = []
    const searchQuery = async ({ providerID }) => {
      searchCalls.push(providerID)
      return { data: { results: [{ url: "https://a.example/from-search", content: "ok" }] } }
    }
    const rows = await createRouter({ query: searchQuery, fetchImpl, now: () => now }).execute({ query: "q2" })
    assert.equal(rows[0].url, "https://a.example/from-search")
    assert.deepEqual(searchCalls, ["firecrawl"])
    assert.equal(calls.filter((c) => c.url.includes("r.jina.ai")).length, 1)
  } finally {
    delete process.env.FIRECRAWL_API_KEY
  }
})

test("a search pause on firecrawl does not stop the firecrawl extractor", async () => {
  freshDir()
  process.env.FIRECRAWL_API_KEY = "fc-test"
  try {
    writeConfig(baseConfig({ mode: "fallback", search: [{ id: "firecrawl", enabled: true }, { id: "exa", enabled: true }] }))
    const now = Date.parse("2026-12-14T21:00:00.000Z")
    const failing = async ({ providerID }) => {
      if (providerID === "firecrawl") throw new Error('402 Payment Required: {"code":"insufficient_credits"}')
      return { data: { results: [{ url: "https://a.example/exa" }] } }
    }
    await createRouter({ query: failing, now: () => now }).execute({ query: "q1" })
    const paused = readCooldownsFile()
    assert.equal(paused.firecrawl.kind, undefined)
    assert.equal(paused["extract.firecrawl"], undefined)
    writeConfig(baseConfig({
      mode: "hybrid",
      search: [{ id: "exa", enabled: true }],
      extract: [{ id: "firecrawl", enabled: true }, { id: "jina", enabled: true }],
      enrich: 1,
    }))
    const { fetchImpl, calls } = makeFetch(async (call) => {
      if (call.url.includes("api.firecrawl.dev")) return fakeResponse({ data: { markdown: "fc-body" } })
      if (call.url.includes("r.jina.ai")) return fakeResponse({ data: { content: "jina-body" } })
      throw new Error(`unexpected fetch ${call.url}`)
    })
    const query = async () => ({ results: [{ url: "https://a.example/1", title: "One" }] })
    const rows = await createRouter({ query, fetchImpl, now: () => now }).execute({ query: "q2" })
    assert.equal(rows[0].content, "fc-body")
    assert.equal(calls.filter((c) => c.url.includes("r.jina.ai")).length, 0)
  } finally {
    delete process.env.FIRECRAWL_API_KEY
  }
})

test("transient pause classification: durations, caps and no-pause cases", () => {
  const now = Date.parse("2026-12-14T21:00:00.000Z")
  const t = (failure, id = "exa") => classifyTransientPause(id, failure, now)
  const at = (failure, id) => t(failure, id)?.until - now
  // 429 without quota: Retry-After seconds or HTTP date, else 60 s, clamped to [1 s, 1 h].
  assert.equal(at({ status: 429, headers: { "retry-after": "7" } }), 7000)
  assert.equal(at({ status: 429, headers: { "Retry-After": new Date(now + 120000).toUTCString() } }), 120000)
  assert.equal(at({ status: 429 }), 60000)
  assert.equal(at({ status: 429, headers: { "retry-after": "soon" } }), 60000)
  assert.equal(at({ status: 429, headers: { "retry-after": "0" } }), 1000)
  assert.equal(at({ status: 429, headers: { "retry-after": new Date(now - 5000).toUTCString() } }), 1000)
  assert.equal(at({ status: 429, headers: { "retry-after": "99999" } }), 3600000)
  assert.equal(at({ status: 429, headers: { "retry-after": new Date(now + 2 * 3600000).toUTCString() } }), 3600000)
  // A leading status in a provider message counts; an explicit HTTP status in prose does too.
  assert.equal(at({ message: "429 RATE_LIMITED rate limit exceeded" }), 60000)
  assert.equal(at({ message: "StatusCode error (429 POST https://api.example)" }), 60000)
  assert.equal(at({ message: "timed out after 25000ms" }), 120000)
  assert.equal(at({ message: "fetch failed" }), 120000)
  assert.equal(at({ message: "something odd" }), 120000)
  for (const status of [408, 500, 502, 503, 599]) {
    const entry = t({ status })
    assert.equal(entry.kind, "transient")
    assert.equal(entry.until, now + 120000)
    assert.equal(entry.reason, `HTTP ${status}`)
  }
  // Auth: 15 min for search providers (401 or 403) and for extractors only on 401.
  assert.equal(at({ status: 401 }), 900000)
  assert.equal(at({ status: 403 }), 900000)
  assert.equal(at({ status: 401 }, "extract.firecrawl"), 900000)
  assert.equal(t({ status: 403 }, "extract.firecrawl"), null)
  // Extractors ignore the page's own failures: timeouts, 5xx, 408 and unclassifiable errors.
  for (const failure of [{ status: 500 }, { status: 503 }, { status: 408 }, { message: "timed out after 25000ms" }, { message: "fetch failed" }, { status: 404 }]) {
    assert.equal(t(failure, "extract.jina"), null)
  }
  assert.equal(at({ status: 429, headers: { "retry-after": "5" } }, "extract.jina"), 5000)
  assert.equal(at({ status: 429 }, "extract.jina"), 60000)
  // No pause for query-dependent codes or errors before any request was made.
  for (const status of [400, 404, 422]) assert.equal(t({ status }), null)
  for (const message of ["BRAVE_SEARCH_API_KEY is not configured", "websearch query is not available", "fetch is not available"]) {
    assert.equal(t({ message }), null)
  }
  // A 422 that mentions quota is still a query error, not a quota pause.
  assert.equal(classifyQuotaExhaustion("exa", { status: 422, message: "quota exceeded" }, now), null)
})

test("demotion: transiently paused providers are skipped first and tried in order only when nothing returned results", async () => {
  freshDir()
  const now = Date.parse("2026-12-14T21:00:00.000Z")
  const later = now + 60000
  writeCooldownsFile({
    exa: { until: later, recordedAt: now, kind: "transient" },
    tavily: { until: later, recordedAt: now, kind: "transient" },
    perplexity: { until: later, recordedAt: now, kind: "transient" },
  })
  writeConfig(baseConfig({
    mode: "fallback",
    search: [
      { id: "exa", enabled: true },
      { id: "tavily", enabled: true },
      { id: "perplexity", enabled: true },
    ],
  }))
  const calls = []
  const query = async ({ providerID }) => {
    calls.push(providerID)
    if (providerID === "exa") throw Object.assign(new Error("boom"), { status: 500 })
    if (providerID === "tavily") return { data: { results: [{ url: "https://a.example/tavily", content: "ok" }] } }
    return { data: { results: [{ url: "https://a.example/perplexity", content: "ok" }] } }
  }
  const rows = await createRouter({ query, now: () => now + 1000 }).execute({ query: "q" })
  assert.equal(rows[0].url, "https://a.example/tavily")
  assert.deepEqual(calls, ["exa", "tavily"])
  const cooldowns = readCooldownsFile()
  assert.equal(cooldowns.exa.kind, "transient")
  assert.equal(cooldowns.exa.until, now + 1000 + 120000)
  assert.equal(cooldowns.tavily, undefined)
  assert.equal(cooldowns.perplexity.kind, "transient")
  const last = readLast()
  assert.deepEqual(last.search.tried.map((t) => t.id), ["exa", "tavily"])
  assert.deepEqual(last.search.paused, [{ id: "perplexity", until: later, kind: "transient" }])
})

test("demotion: when every provider is transiently paused and all fail, each is tried once and the error names them", async () => {
  freshDir()
  const now = Date.parse("2026-12-14T21:00:00.000Z")
  writeCooldownsFile({
    exa: { until: now + 60000, recordedAt: now, kind: "transient" },
    tavily: { until: now + 60000, recordedAt: now, kind: "transient" },
  })
  writeConfig(baseConfig({ mode: "fallback", search: [{ id: "exa", enabled: true }, { id: "tavily", enabled: true }] }))
  const calls = []
  const query = async ({ providerID }) => {
    calls.push(providerID)
    throw Object.assign(new Error("private provider text marker"), { status: 503 })
  }
  await assert.rejects(createRouter({ query, now: () => now }).execute({ query: "q" }), (err) => {
    assert.match(err.message, /exa: provider request failed/)
    assert.match(err.message, /tavily: provider request failed/)
    assert.doesNotMatch(err.message, /private provider text marker/)
    return true
  })
  assert.deepEqual(calls, ["exa", "tavily"])
  const last = readLast()
  assert.equal(last.search.paused, undefined)
  assert.deepEqual(last.search.tried.map((t) => [t.id, t.ok]), [["exa", false], ["tavily", false]])
  const cooldowns = readCooldownsFile()
  assert.equal(cooldowns.exa.until, now + 120000)
  assert.equal(cooldowns.tavily.until, now + 120000)
})

test("a transiently paused provider is retried after zero results, and its success clears the pause", async () => {
  freshDir()
  const now = Date.parse("2026-12-14T21:00:00.000Z")
  writeCooldownsFile({ tavily: { until: now + 60000, recordedAt: now, kind: "transient" } })
  writeConfig(baseConfig({ mode: "fallback", search: [{ id: "tavily", enabled: true }, { id: "exa", enabled: true }] }))
  const calls = []
  const query = async ({ providerID }) => {
    calls.push(providerID)
    if (providerID === "tavily") return { data: { results: [{ url: "https://a.example/tavily", content: "back" }] } }
    return { data: { results: [] } }
  }
  const rows = await createRouter({ query, now: () => now }).execute({ query: "q" })
  assert.equal(rows[0].url, "https://a.example/tavily")
  assert.deepEqual(calls, ["exa", "tavily"])
  assert.equal(readCooldownsFile().tavily, undefined)
  assert.equal(readLast().search.used, "tavily")
})

test("a transient pause never replaces or shortens an active quota pause", async () => {
  freshDir()
  const now = Date.parse("2026-12-14T21:00:00.000Z")
  const resetIso = "2026-12-14T21:05:00.000Z"
  const resetMs = Date.parse(resetIso)
  writeConfig(baseConfig({ mode: "fallback", search: [{ id: "exa", enabled: true }] }))
  let quotaRecorded
  const quotaDone = new Promise((resolve) => (quotaRecorded = resolve))
  const quotaRouter = createRouter({
    query: async () => {
      throw new Error(`HTTP 402 insufficient credits resets_at ${resetIso}`)
    },
    now: () => now,
    writeLast: async () => quotaRecorded(),
  })
  const transientRouter = createRouter({
    query: async () => {
      await quotaDone
      throw Object.assign(new Error("rate limited"), { status: 429, headers: { "retry-after": "3600" } })
    },
    now: () => now,
  })
  await Promise.allSettled([quotaRouter.execute({ query: "q1" }), transientRouter.execute({ query: "q2" })])
  const cooldowns = readCooldownsFile()
  assert.equal(cooldowns.exa.until, resetMs)
  assert.equal(cooldowns.exa.reason, "HTTP 402")
  assert.equal(cooldowns.exa.status, 402)
  assert.equal(cooldowns.exa.kind, undefined)
})

test("a quota failure replaces a transient pause", async () => {
  freshDir()
  const now = Date.parse("2026-12-14T21:00:00.000Z")
  const resetIso = "2026-12-14T21:05:00.000Z"
  writeCooldownsFile({ exa: { until: now + 3600000, recordedAt: now, kind: "transient", reason: "HTTP 429", status: 429 } })
  writeConfig(baseConfig({ mode: "fallback", search: [{ id: "exa", enabled: true }] }))
  const query = async () => {
    throw new Error(`HTTP 402 insufficient credits resets_at ${resetIso}`)
  }
  await assert.rejects(createRouter({ query, now: () => now }).execute({ query: "q" }), /provider request failed/)
  const cooldowns = readCooldownsFile()
  assert.equal(cooldowns.exa.kind, undefined)
  assert.equal(cooldowns.exa.status, 402)
  assert.equal(cooldowns.exa.until, Date.parse(resetIso))
})

test("single mode tries a transiently paused provider and does not fall back for a transient failure", async () => {
  freshDir()
  const now = Date.parse("2026-12-14T21:00:00.000Z")
  writeCooldownsFile({ exa: { until: now + 60000, recordedAt: now, kind: "transient" } })
  writeConfig(baseConfig({
    mode: "single",
    single: "exa",
    search: [{ id: "exa", enabled: true }, { id: "tavily", enabled: true }],
  }))
  const calls = []
  const healthy = async ({ providerID }) => {
    calls.push(providerID)
    return { data: { results: [{ url: `https://a.example/${providerID}`, content: "ok" }] } }
  }
  const rows = await createRouter({ query: healthy, now: () => now }).execute({ query: "q1" })
  assert.equal(rows[0].url, "https://a.example/exa")
  assert.deepEqual(calls, ["exa"])
  assert.equal(readCooldownsFile().exa, undefined)
  writeCooldownsFile({ exa: { until: now + 60000, recordedAt: now, kind: "transient" } })
  calls.length = 0
  const failing = async ({ providerID }) => {
    calls.push(providerID)
    if (providerID === "exa") throw Object.assign(new Error("down"), { status: 503 })
    return { data: { results: [{ url: "https://a.example/tavily" }] } }
  }
  await assert.rejects(
    createRouter({ query: failing, now: () => now + 1000 }).execute({ query: "q2" }),
    /Hybrid search failed: exa: provider request failed/,
  )
  assert.deepEqual(calls, ["exa"])
  const cooldowns = readCooldownsFile()
  assert.equal(cooldowns.exa.kind, "transient")
  assert.equal(cooldowns.exa.until, now + 1000 + 120000)
  const last = readLast()
  assert.equal(last.search.paused, undefined)
  assert.equal(last.search.used, null)
})

test("query-dependent 400/404/422 responses do not pause a provider", async () => {
  for (const status of [400, 404, 422]) {
    freshDir()
    const now = Date.parse("2026-12-14T21:00:00.000Z")
    writeConfig(baseConfig({ mode: "fallback", search: [{ id: "exa", enabled: true }, { id: "tavily", enabled: true }] }))
    const calls = []
    const query = async ({ providerID }) => {
      calls.push(providerID)
      if (providerID === "exa") {
        throw Object.assign(new Error("bad request"), { status, bodyText: status === 422 ? "quota exceeded" : undefined })
      }
      return { data: { results: [{ url: "https://a.example/tavily" }] } }
    }
    const router = createRouter({ query, now: () => now })
    await router.execute({ query: "q1" })
    await router.execute({ query: "q2" })
    assert.deepEqual(calls, ["exa", "tavily", "exa", "tavily"], `status ${status}`)
    assert.deepEqual(readCooldownsFile(), {})
    assert.equal(existsSync(join(testDir, "cooldowns.json")), false, `status ${status}`)
  }
})

test("a missing key records no pause for brave", async () => {
  freshDir()
  const now = Date.parse("2026-12-14T21:00:00.000Z")
  writeConfig(baseConfig({ mode: "fallback", search: [{ id: "brave", enabled: true }, { id: "exa", enabled: true }] }))
  const calls = []
  const query = async ({ providerID }) => {
    calls.push(providerID)
    return { data: { results: [{ url: "https://a.example/exa" }] } }
  }
  const { fetchImpl, calls: fetches } = makeFetch(async () => {
    throw new Error("no network")
  })
  const router = createRouter({ query, fetchImpl, now: () => now })
  await router.execute({ query: "q1" })
  await router.execute({ query: "q2" })
  assert.equal(fetches.length, 0)
  assert.deepEqual(calls, ["exa", "exa"])
  assert.equal(existsSync(join(testDir, "cooldowns.json")), false)
})

test("a missing query function records no pause", async () => {
  freshDir()
  const now = Date.parse("2026-12-14T21:00:00.000Z")
  writeConfig(baseConfig({ mode: "fallback", search: [{ id: "exa", enabled: true }, { id: "tavily", enabled: true }] }))
  const router = createRouter({ now: () => now })
  await assert.rejects(router.execute({ query: "q1" }), /websearch query is not available/)
  await assert.rejects(router.execute({ query: "q2" }), /websearch query is not available/)
  assert.equal(existsSync(join(testDir, "cooldowns.json")), false)
  assert.deepEqual(readLast().search.tried.map((t) => t.id), ["exa", "tavily"])
})

test("zero results record no pause", async () => {
  freshDir()
  const now = Date.parse("2026-12-14T21:00:00.000Z")
  writeConfig(baseConfig({ mode: "fallback", search: [{ id: "exa", enabled: true }, { id: "tavily", enabled: true }] }))
  const calls = []
  const query = async ({ providerID }) => {
    calls.push(providerID)
    if (providerID === "exa") return { data: { results: [] } }
    return { data: { results: [{ url: "https://a.example/tavily" }] } }
  }
  const router = createRouter({ query, now: () => now })
  await router.execute({ query: "q1" })
  await router.execute({ query: "q2" })
  assert.deepEqual(calls, ["exa", "tavily", "exa", "tavily"])
  assert.equal(existsSync(join(testDir, "cooldowns.json")), false)
})

test("a search cancelled after a provider error records no pause", async () => {
  freshDir()
  writeConfig(baseConfig({ search: [{ id: "exa", enabled: true }] }))
  const controller = new AbortController()
  const query = async () => {
    controller.abort()
    throw Object.assign(new Error("rate limited"), { status: 429 })
  }
  await assert.rejects(createRouter({ query }).execute({ query: "q" }, { signal: controller.signal }), /cancelled/)
  assert.equal(existsSync(join(testDir, "cooldowns.json")), false)
  assert.equal(existsSync(join(testDir, "last.json")), false)
})

test("transient brave auth errors carry a key mark and a new key lifts the pause", async () => {
  freshDir()
  process.env.BRAVE_SEARCH_API_KEY = "old-brave-key"
  try {
    writeConfig(baseConfig({ mode: "fallback", search: [{ id: "brave", enabled: true }, { id: "exa", enabled: true }] }))
    const now = Date.parse("2026-12-14T21:00:00.000Z")
    const tokens = []
    const { fetchImpl } = makeFetch(async (call) => {
      const token = header(call.opts, "x-subscription-token")
      tokens.push(token)
      if (token === "old-brave-key") return fakeResponse({ error: { code: "UNAUTHORIZED" } }, { status: 401 })
      return fakeResponse(braveBody([{ url: "https://a.example/brave", title: "B" }]))
    })
    const query = async () => ({ data: { results: [{ url: "https://a.example/exa", content: "exa" }] } })
    const first = await createRouter({ query, fetchImpl, now: () => now }).execute({ query: "q1" })
    assert.equal(first[0].url, "https://a.example/exa")
    const cooldowns = readCooldownsFile()
    assert.equal(cooldowns.brave.kind, "transient")
    assert.equal(cooldowns.brave.until, now + 900000)
    assert.equal(cooldowns.brave.status, 401)
    assert.match(cooldowns.brave.key, /^[0-9a-f]{16}$/)
    assert.ok(!readFileSync(join(testDir, "cooldowns.json"), "utf8").includes("old-brave-key"))
    const second = await createRouter({ query, fetchImpl, now: () => now + 1000 }).execute({ query: "q2" })
    assert.equal(second[0].url, "https://a.example/exa")
    assert.deepEqual(tokens, ["old-brave-key"])
    assert.deepEqual(readLast().search.paused, [{ id: "brave", until: now + 900000, kind: "transient" }])
    process.env.BRAVE_SEARCH_API_KEY = "new-brave-key"
    const third = await createRouter({ query, fetchImpl, now: () => now + 2000 }).execute({ query: "q3" })
    assert.equal(third[0].url, "https://a.example/brave")
    assert.deepEqual(tokens, ["old-brave-key", "new-brave-key"])
    assert.equal(readLast().search.used, "brave")
  } finally {
    delete process.env.BRAVE_SEARCH_API_KEY
  }
})

test("a non-brave 403 search pause lasts 15 minutes and has no key mark", async () => {
  freshDir()
  const now = Date.parse("2026-12-14T21:00:00.000Z")
  writeConfig(baseConfig({ mode: "fallback", search: [{ id: "exa", enabled: true }] }))
  const query = async () => {
    throw Object.assign(new Error("forbidden"), { status: 403 })
  }
  await assert.rejects(createRouter({ query, now: () => now }).execute({ query: "q" }), /provider request failed/)
  const cooldowns = readCooldownsFile()
  assert.equal(cooldowns.exa.kind, "transient")
  assert.equal(cooldowns.exa.until, now + 900000)
  assert.equal(cooldowns.exa.status, 403)
  assert.equal(cooldowns.exa.key, undefined)
})

test("braveExecute tries a transiently paused brave, records transient failures and clears them on success", async () => {
  freshDir()
  process.env.BRAVE_SEARCH_API_KEY = "test-brave-key"
  try {
    writeConfig(baseConfig({ mode: "hybrid" }))
    const now = Date.parse("2026-12-14T21:00:00.000Z")
    writeCooldownsFile({ brave: { until: now + 1000, recordedAt: now, kind: "transient" } })
    const { fetchImpl, calls } = makeFetch(async (call, n) => {
      if (n === 1) return fakeResponse({ error: { code: "RATE_LIMITED" } }, { status: 429, headers: { "retry-after": "12" } })
      return fakeResponse(braveBody([{ url: "https://a.example/brave", description: "brave-body" }]))
    })
    const router = createRouter({ query: async () => [], fetchImpl, now: () => now })
    await assert.rejects(router.braveExecute({ query: "q1" }), /Brave Search HTTP 429/)
    assert.equal(calls.length, 1)
    let cooldowns = readCooldownsFile()
    assert.equal(cooldowns.brave.kind, "transient")
    assert.equal(cooldowns.brave.until, now + 12000)
    assert.equal(cooldowns.brave.status, 429)
    assert.equal(cooldowns.brave.key, undefined)
    // Still transiently paused: tried again directly, succeeds and clears the pause.
    const rows = await router.braveExecute({ query: "q2" })
    assert.equal(rows[0].url, "https://a.example/brave")
    assert.equal(calls.length, 2)
    cooldowns = readCooldownsFile()
    assert.equal(cooldowns.brave, undefined)
    // A quota pause still refuses without touching the network.
    writeCooldownsFile({ brave: { until: now + 600000, reason: "QUOTA_LIMITED", status: 429, recordedAt: now } })
    await assert.rejects(router.braveExecute({ query: "q3" }), /quota exhausted/)
    assert.equal(calls.length, 2)
  } finally {
    delete process.env.BRAVE_SEARCH_API_KEY
  }
})

test("extractor transient pauses: 401 is keyed and demotes the extractor to last, not out", async () => {
  freshDir()
  process.env.FIRECRAWL_API_KEY = "old-fc"
  try {
    writeConfig(baseConfig({
      mode: "hybrid",
      search: [{ id: "exa", enabled: true }],
      extract: [{ id: "firecrawl", enabled: true }, { id: "jina", enabled: true }],
      enrich: 1,
    }))
    const now = Date.parse("2026-12-14T21:00:00.000Z")
    let jinaStatus = 200
    let firecrawlOk = false
    const fcCalls = []
    const jinaCalls = []
    const { fetchImpl } = makeFetch(async (call) => {
      if (call.url.includes("api.firecrawl.dev")) {
        fcCalls.push(header(call.opts, "authorization"))
        if (!firecrawlOk) return fakeResponse({ error: "unauthorized" }, { status: 401 })
        return fakeResponse({ data: { markdown: "fc-body" } })
      }
      if (call.url.includes("r.jina.ai")) {
        jinaCalls.push(call.url)
        if (jinaStatus !== 200) return fakeResponse({ error: "forbidden" }, { status: jinaStatus })
        return fakeResponse({ data: { content: "jina-body" } })
      }
      throw new Error(`unexpected fetch ${call.url}`)
    })
    const query = async () => ({ results: [{ url: "https://a.example/1", title: "One" }] })
    const first = await createRouter({ query, fetchImpl, now: () => now }).execute({ query: "q1" })
    assert.equal(first[0].content, "jina-body")
    assert.equal(fcCalls.length, 1)
    assert.equal(jinaCalls.length, 1)
    let cooldowns = readCooldownsFile()
    assert.equal(cooldowns["extract.firecrawl"].kind, "transient")
    assert.equal(cooldowns["extract.firecrawl"].until, now + 900000)
    assert.equal(cooldowns["extract.firecrawl"].status, 401)
    assert.match(cooldowns["extract.firecrawl"].key, /^[0-9a-f]{16}$/)
    // Next search: firecrawl is demoted behind jina; jina's 403 is not paused; firecrawl is still tried last and clears.
    firecrawlOk = true
    jinaStatus = 403
    const second = await createRouter({ query, fetchImpl, now: () => now + 1000 }).execute({ query: "q2" })
    assert.equal(second[0].content, "fc-body")
    assert.equal(jinaCalls.length, 2)
    assert.equal(fcCalls.length, 2)
    cooldowns = readCooldownsFile()
    assert.equal(cooldowns["extract.firecrawl"], undefined)
    assert.equal(cooldowns["extract.jina"], undefined)
    assert.deepEqual(readLast().extract, [{ id: "jina", ok: 0, fail: 1 }, { id: "firecrawl", ok: 1, fail: 0 }])
  } finally {
    delete process.env.FIRECRAWL_API_KEY
  }
})

test("an extractor 401 pause ends when its key changes", async () => {
  freshDir()
  process.env.FIRECRAWL_API_KEY = "old-fc"
  try {
    writeConfig(baseConfig({
      mode: "hybrid",
      search: [{ id: "exa", enabled: true }],
      extract: [{ id: "firecrawl", enabled: true }, { id: "jina", enabled: true }],
      enrich: 1,
    }))
    const now = Date.parse("2026-12-14T21:00:00.000Z")
    let firecrawlOk = false
    const called = []
    const { fetchImpl } = makeFetch(async (call) => {
      if (call.url.includes("api.firecrawl.dev")) {
        called.push("firecrawl")
        if (!firecrawlOk) return fakeResponse({ error: "unauthorized" }, { status: 401 })
        return fakeResponse({ data: { markdown: "fc-body" } })
      }
      if (call.url.includes("r.jina.ai")) {
        called.push("jina")
        return fakeResponse({ data: { content: "jina-body" } })
      }
      throw new Error(`unexpected fetch ${call.url}`)
    })
    const query = async () => ({ results: [{ url: "https://a.example/1", title: "One" }] })
    const first = await createRouter({ query, fetchImpl, now: () => now }).execute({ query: "q1" })
    assert.equal(first[0].content, "jina-body")
    assert.deepEqual(called, ["firecrawl", "jina"])
    firecrawlOk = true
    process.env.FIRECRAWL_API_KEY = "new-fc"
    called.length = 0
    const second = await createRouter({ query, fetchImpl, now: () => now + 1000 }).execute({ query: "q2" })
    assert.equal(second[0].content, "fc-body")
    assert.deepEqual(called, ["firecrawl"])
  } finally {
    delete process.env.FIRECRAWL_API_KEY
  }
})

test("an extractor 429 uses the rate-limit rule and is demoted behind the other extractors", async () => {
  freshDir()
  process.env.FIRECRAWL_API_KEY = "fc-test"
  try {
    writeConfig(baseConfig({
      mode: "hybrid",
      search: [{ id: "exa", enabled: true }],
      extract: [{ id: "jina", enabled: true }, { id: "firecrawl", enabled: true }],
      enrich: 1,
    }))
    const now = Date.parse("2026-12-14T21:00:00.000Z")
    let jinaHealthy = false
    const calls = []
    const { fetchImpl } = makeFetch(async (call) => {
      if (call.url.includes("r.jina.ai")) {
        calls.push("jina")
        if (!jinaHealthy) return fakeResponse({ error: "rate limited" }, { status: 429, headers: { "retry-after": "5" } })
        return fakeResponse({ data: { content: "jina-body" } })
      }
      if (call.url.includes("api.firecrawl.dev")) {
        calls.push("firecrawl")
        return fakeResponse({ data: { markdown: "fc-body" } })
      }
      throw new Error(`unexpected fetch ${call.url}`)
    })
    const query = async () => ({ results: [{ url: "https://a.example/1", title: "One" }] })
    const first = await createRouter({ query, fetchImpl, now: () => now }).execute({ query: "q1" })
    assert.equal(first[0].content, "fc-body")
    assert.deepEqual(calls, ["jina", "firecrawl"])
    const cooldowns = readCooldownsFile()
    assert.equal(cooldowns["extract.jina"].kind, "transient")
    assert.equal(cooldowns["extract.jina"].until, now + 5000)
    assert.equal(cooldowns["extract.jina"].status, 429)
    assert.equal(cooldowns["extract.jina"].reason, "HTTP 429")
    assert.equal(cooldowns["extract.jina"].key, undefined)
    // Next search: jina is transiently paused, so firecrawl is tried first and serves the row.
    jinaHealthy = true
    calls.length = 0
    const second = await createRouter({ query, fetchImpl, now: () => now + 1000 }).execute({ query: "q2" })
    assert.equal(second[0].content, "fc-body")
    assert.deepEqual(calls, ["firecrawl"])
  } finally {
    delete process.env.FIRECRAWL_API_KEY
  }
})

test("extractors: a pause recorded by one URL applies to the other URLs in the same batch", async () => {
  freshDir()
  process.env.FIRECRAWL_API_KEY = "fc-test"
  try {
    writeConfig(baseConfig({
      mode: "hybrid",
      search: [{ id: "exa", enabled: true }],
      extract: [{ id: "jina", enabled: true }, { id: "firecrawl", enabled: true }],
      enrich: 2,
    }))
    const now = Date.parse("2026-12-14T21:00:00.000Z")
    let releaseSlowJina
    const slowJina = new Promise((resolve) => (releaseSlowJina = resolve))
    let firecrawlCalls = 0
    let jinaCalls = 0
    const { fetchImpl } = makeFetch(async (call) => {
      if (call.url.includes("r.jina.ai")) {
        jinaCalls += 1
        if (call.url.includes("a.example/2")) return slowJina
        return fakeResponse({ error: "forbidden" }, { status: 403 })
      }
      if (call.url.includes("api.firecrawl.dev")) {
        firecrawlCalls += 1
        let tries = 0
        const release = () => {
          let written = false
          try {
            written = readFileSync(join(testDir, "cooldowns.json"), "utf8").includes("extract.firecrawl")
          } catch { /* not written yet */ }
          if (written || ++tries > 200) releaseSlowJina(fakeResponse({ error: "forbidden" }, { status: 403 }))
          else setTimeout(release, 5)
        }
        setTimeout(release, 0)
        return fakeResponse({ success: false, code: "insufficient_credits", error: "Insufficient credits" }, { status: 402 })
      }
      throw new Error(`unexpected fetch ${call.url}`)
    })
    const query = async () => ({
      results: [
        { url: "https://a.example/1", title: "One", content: "orig-1" },
        { url: "https://a.example/2", title: "Two", content: "orig-2" },
      ],
    })
    const rows = await createRouter({ query, fetchImpl, now: () => now }).execute({ query: "q" })
    assert.equal(rows.length, 2)
    assert.equal(rows[0].content, "orig-1")
    assert.equal(rows[1].content, "orig-2")
    assert.equal(jinaCalls, 2)
    assert.equal(firecrawlCalls, 1)
    const cooldowns = readCooldownsFile()
    assert.equal(cooldowns["extract.firecrawl"].status, 402)
    assert.deepEqual(readLast().extract, [{ id: "jina", ok: 0, fail: 2 }, { id: "firecrawl", ok: 0, fail: 1 }])
  } finally {
    delete process.env.FIRECRAWL_API_KEY
  }
})

test("two concurrent searches keep each other's transient pauses", async () => {
  freshDir()
  const now = Date.parse("2026-12-14T21:00:00.000Z")
  const search = (id) => ({ config: baseConfig({ search: [{ id, enabled: true }] }) })
  let release
  const both = new Promise((resolve) => (release = resolve))
  let waiting = 0
  const query = async () => {
    if (++waiting === 2) release()
    await both
    throw Object.assign(new Error("rate limited"), { status: 429, headers: { "retry-after": "30" } })
  }
  await Promise.allSettled(
    ["exa", "tavily"].map((id) => createRouter({ ...search(id), query, now: () => now }).execute({ query: "q" })),
  )
  const cooldowns = readCooldownsFile()
  assert.deepEqual(Object.keys(cooldowns).sort(), ["exa", "tavily"])
  assert.equal(cooldowns.exa.kind, "transient")
  assert.equal(cooldowns.exa.until, now + 30000)
  assert.equal(cooldowns.tavily.kind, "transient")
  assert.equal(cooldowns.tavily.until, now + 30000)
})

test("transient pause files and errors never contain the query, URLs or raw provider text", async () => {
  freshDir()
  const now = Date.parse("2026-12-14T21:00:00.000Z")
  writeConfig(baseConfig({ mode: "fallback", search: [{ id: "exa", enabled: true }] }))
  const secretQuery = "super-secret-query-456"
  const query = async ({ query: q }) => {
    throw Object.assign(new Error(`429 rate limited for ${q} https://private.example/secret-path raw-marker`), {
      status: 429,
      headers: { "retry-after": "9" },
    })
  }
  await assert.rejects(createRouter({ query, now: () => now }).execute({ query: secretQuery }), (err) => {
    assert.doesNotMatch(err.message, /super-secret|private\.example|secret-path|raw-marker/)
    assert.match(err.message, /provider request failed/)
    return true
  })
  for (const file of ["cooldowns.json", "last.json"]) {
    const raw = readFileSync(join(testDir, file), "utf8")
    assert.ok(!raw.includes(secretQuery), file)
    assert.doesNotMatch(raw, /private-marker|private\.example|secret-path|raw-marker/, file)
  }
  assert.equal(readCooldownsFile().exa.reason, "HTTP 429")
})

test("firecrawl stops its 429 retry when the caller cancels", async () => {
  freshDir()
  process.env.FIRECRAWL_API_KEY = "fc-test"
  const original = globalThis.fetch
  try {
    let calls = 0
    globalThis.fetch = async () => {
      calls += 1
      if (calls === 1) return fakeResponse({}, { status: 429, headers: { "retry-after": "3" } })
      return fakeResponse({ data: { markdown: "should-not-fetch" } })
    }
    const controller = new AbortController()
    const running = firecrawlExtract("https://a.example/1", controller.signal, 100)
    await new Promise((resolve) => setTimeout(resolve, 20))
    controller.abort()
    assert.equal(await running, undefined)
    assert.equal(calls, 1)
  } finally {
    globalThis.fetch = original
    delete process.env.FIRECRAWL_API_KEY
  }
})

test("braveExecute never surfaces raw provider or network messages", async () => {
  freshDir()
  process.env.BRAVE_SEARCH_API_KEY = "test-brave-key"
  try {
    writeConfig(baseConfig({ mode: "hybrid" }))
    const secretQuery = "brave-secret-query-789"
    const fetchImpl = async () => {
      throw new Error(`boom ${secretQuery} https://private.example/secret-path raw-marker`)
    }
    const router = createRouter({ query: async () => [], fetchImpl })
    await assert.rejects(router.braveExecute({ query: secretQuery }), (err) => {
      assert.match(err.message, /provider request failed/)
      assert.doesNotMatch(err.message, /brave-secret|private\.example|secret-path|raw-marker/)
      return true
    })
    const cooldowns = readCooldownsFile()
    assert.equal(cooldowns.brave.kind, "transient")
    assert.equal(cooldowns.brave.reason, "request failed")
    const raw = readFileSync(join(testDir, "cooldowns.json"), "utf8")
    assert.doesNotMatch(raw, /brave-secret|private\.example|secret-path|raw-marker/)
  } finally {
    delete process.env.BRAVE_SEARCH_API_KEY
  }
})