"use strict";
// The UI (lib/model.js, CommonJS) and the server (server/core.js, ESM) each
// normalize config.json. They must agree, or the page would show one thing
// while the server runs another.
const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const ui = require("../lib/model.js");

const CASES = [
  null,
  "not json",
  [],
  {},
  { mode: "weird", enrich: 99, maxContent: 1, timeoutMs: 1e9, maxResults: 0 },
  { mode: "single", single: "tavily" },
  { mode: "fallback", search: [{ id: "exa", enabled: true }, { id: "exa", enabled: false }, { id: "hybrid", enabled: true }] },
  { search: [], extract: [{ id: "BAD ID", enabled: true }] },
  { search: [{ id: "brave", enabled: "yes" }, { id: "jina", enabled: true }], enrich: 2.7 },
  { extract: [{ id: "tinyfetch", enabled: true }, { id: "firecrawl" }], maxContent: 8000, timeoutMs: 1500 },
];

test("UI and server normalize config.json identically", async () => {
  const server = await import(pathToFileURL(path.join(__dirname, "..", "server", "core.js")).href);
  for (const raw of CASES) {
    const input = typeof raw === "string" ? raw : JSON.parse(JSON.stringify(raw));
    const fromUi = ui.normalizeConfig(typeof input === "string" ? null : input);
    const fromServer = server.normalizeConfig(typeof input === "string" ? null : JSON.parse(JSON.stringify(input)));
    assert.deepStrictEqual(fromServer, fromUi, JSON.stringify(raw));
  }
  assert.deepStrictEqual(server.DEFAULTS, ui.DEFAULTS);
});
