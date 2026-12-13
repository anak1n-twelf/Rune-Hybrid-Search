// Hybrid Search server tests: node:test, mocked fetch/query, no real network.
import { after, test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  DEFAULTS,
  apiKey,
  braveSearch,
  createRouter,
  firecrawlExtract,
  jinaExtract,
  loadConfig,
  normalizeConfig,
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
