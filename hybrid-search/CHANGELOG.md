# Changelog

## 0.5.0 - 2026-12-27

- **Search and extraction pauses are separate.** A search provider's pause id is its bare id (`firecrawl`); an
  extractor's is `extract.` plus its id (`extract.firecrawl`). These ids are the keys in `cooldowns.json` and
  `retry.json` and the `id` of `last.json` `cooldowns` entries; `last.json` `search.paused` keeps bare search
  ids and `extract` stats keep bare extractor ids. Firecrawl (or Tavily) can now be paused as a search provider and
  as an extractor at once, each on its own row with a **Retry now** button, so several pauses fit; an extractor row says
  it is the page reader, e.g. **Firecrawl (page reading)** / **Firecrawl (lectura de páginas)**. **Retry now** writes
  exactly the pause id shown. Saving or deleting one of this plugin's own keys lifts the pauses that use it — Brave
  and every `extract.*` on that key — and not the OpenCode-managed search provider with the same name.
- **Short pauses that never block a search.** A rate limit (for its `Retry-After`, 60 seconds when it reports none,
  one hour at most), a server error, timeout or network failure (2 minutes), or a rejected key (15 minutes) now gets
  a short pause marked `kind: "transient"`; it only demotes the provider to the end of the chain. Extractors pause
  briefly only for rate limits and rejected keys. Quota pauses carry no `kind` (old files stay valid), and an
  unknown `kind` is treated as a quota pause. The settings page shows short pauses in calmer words (e.g.
  **Temporary failure, tried last until 14:32**), and **Retry now** works for them too.
- **Outdated server component warning.** `last.json` now records a top-level `version` (the server component's
  version). When `last.json` records a search whose `version` is missing or differs from the settings page's, the
  Status section names the version that ran that search (or says it was an older version) and the page's version,
  and says what to do: update the server component and restart OpenCode, or run a test search if it was just
  updated. With the package install both halves update together; with a zip or manual install the server copy must
  be updated too. There is no warning when there is no `last.json`.
- **A query about billing is not a quota error.** When a provider's error quotes your search, its words no longer
  pause that provider.
- **Zip installers** also recognise a package listed under `"plugin"`, not only `"plugins"`.
- **Perplexity provider.** The new OpenCode `perplexity` search provider (listed only while a key is connected there,
  paid per search, managed by OpenCode) appears disabled with its proper label when the server reports it.
- **Tests:** the UI model and the server both export `VERSION = "0.5.0"`, and a test checks that `plugin.toml`,
  `server/package.json` and both halves' `VERSION` all match. New tests cover the pause ids and kinds, transient
  wording, the outdated-server row, and Perplexity.

## 0.4.4 - 2026-12-26

- **The settings page loads by itself again.** Current OpenCode versions name the page `hybrid-search.hybrid-search`, the plugin did not recognise it and the page stayed on "Loading…" until you pressed Refresh.
- **Install with one command:** `opencode plugin add github:anak1n-twelf/Rune-Hybrid-Search#main` installs the settings page and the server component, and keeps them up to date. The zip installers stop when that package is already installed, so there are never two copies.

## 0.4.3 - 2026-12-22

- **UI fake checks the .NET ACL:** the fake process assertion now expects the user-only `FileSystemAccessRule` from 0.4.2 instead of `icacls`.

## 0.4.2 - 2026-12-22

- **Windows security and installer edge cases:** the secrets file now receives an exact protected ACL for the current user through .NET instead of `icacls`; the installer copies files by relative names so 8.3 short paths from CI temp folders cannot break it; and the junction test resolves canonical paths.

## 0.4.1 - 2026-12-22

- **Installer and ownership check without PowerShell modules:** the copy check computes SHA-256 with .NET and the secrets ownership test reads the ACL with .NET, so Windows CI no longer depends on `Get-FileHash` or `Get-Acl` being autoloaded.

## 0.4.0 - 2026-12-22

- **Your settings can no longer be lost by a bad read.** If `config.json` cannot be read or is damaged, the page says
  so and locks the settings instead of replacing them with the defaults. Opening the page never writes anything.
- **Keys are safer.** A `secrets.json` that cannot be read is left untouched instead of losing the other keys. A save
  that fails is now reported and the key stays in its field. On Windows the file is private before the key is written.
- **Quick changes no longer cross.** Settings and keys are saved one at a time and in order, and a change made while
  the page is loading is kept.
- **Quota pauses you can lift.** They last 35 days at most, end when you replace the key that ran out, and have a
  **Retry now** button. The badge also shows the date when it is not today, and goes away when the pause ends.
- **Fewer false pauses.** A number in a message ("432 hz") is no longer read as a quota error, and two searches running
  at once keep each other's pauses.
- **Faster page.** One helper process reads everything instead of three, at the same time as the server request.
  Nothing is read until the page is open, coming back to the window within 30 seconds reads nothing, and the page is
  redrawn only when something in it changes.
- An old error message no longer stays after a successful refresh.
- Cancelled searches stop at once, each project uses its own connection, and Jina can read pages with a `#/` route.
- The installers copy and check everything first, and restore the previous version if a step fails. They also refuse
  to replace the folder they are installing from when it is reached through a link.
- The server component is now numbered like the plugin, and pins the `@opencode/plugin` version it was checked with.

## 0.3.0 - 2026-12-18

- **Rune contract 1.22:** `plugin.toml` now declares `contract = "1.22"`. Capabilities are unchanged
  (`["process", "server-write"]`); the new features use only non-privileged host APIs.
- **Paused providers in Status:** `lib/model.js` `summarizeLast` now reads `search.paused` and `cooldowns` from
  `last.json` (ids and renewal timestamps only) and the settings page shows a warning `ui.badge` per paused provider
  with its renewal time.
- **Automatic refresh:** the settings page reloads config, providers, keys and `last.json` when the window navigates
  back to this page (`App.RouteChanged` with `RouteInfo.settingsPage === "hybrid-search"`), becomes visible
  (`App.VisibilityChanged`) or reconnects to the server (`Server.Connected`). The manual Refresh button remains.
- **Composer shortcut:** a `composer.add` menu item (**Open Hybrid Search settings** / **Abrir ajustes de Hybrid
  Search**) opens the settings page through `Layout.OpenSettings("hybrid-search")`. New host contributions and
  listeners are guarded so a rejecting or older host leaves the settings page working.
- The server component is unchanged.

## 0.2.1 - 2026-12-17

- **Rune 1.1.1 capability manifest:** `plugin.toml` now declares `capabilities = ["process", "server-write"]`, the
  minimum the settings page uses. Rune 1.1.1 default-denies privileged host capabilities for third-party plugins, so
  without the declaration the Process service (config, keys, `last.json`) and the test-search POST to the Server
  service fail at runtime even when the plugin shows as enabled. The OpenCode server half is unchanged.

## 0.2.0 - 2026-12-14

- **Automatic quota cooldowns:** when a search provider or extractor reports exhausted credits/quota (HTTP 402,
  HTTP 429 with `QUOTA_LIMITED`, Tavily 432/433/434, or an insufficient-credits message), the server pauses that
  provider in `cooldowns.json` until the renewal timestamp it reports (`resets_at`, Brave's long
  `x-ratelimit-reset` window, a long `Retry-After`, or a one-hour fallback). Lower-priority providers serve
  meanwhile; the config list and enabled switches are never modified, and after renewal the provider is tried
  again in its original priority slot. Single mode falls back to the configured chain while its provider is paused.
  `last.json` reports skipped providers in `search.paused` and active cooldowns in `cooldowns`.

## 0.1.0 — 2026-12-13

First release: configurable web search for OpenCode Rune, in two halves that communicate only through
`config.json`, `secrets.json` and `last.json` in `~/.config/opencode/hybrid-search/`.

- **Rune settings page** (**Settings › Hybrid Search**): status row (active, or a warning when the server component is
  not detected), mode picker, ordered search-provider and extractor lists with on/off switches and move up/down,
  masked key fields that are never shown again, and a test search.
- **Server component** registering the `hybrid` router provider and a local `brave` provider, and setting `hybrid`
  as the default websearch provider. The router reads `config.json` on every search, so settings changes apply
  without restarting anything.
- **Three modes:** hybrid (fallback chain, then page-content enrichment of the first URLs), fallback chain (first
  provider that returns results, snippets only) and single provider.
- **Providers:** the built-in OpenCode search providers (Exa, Tavily, TinyFish, Parallel, Firecrawl, Claude Agent)
  reused through `ctx.websearch.query` with their keyless modes where they have one; Brave Search added directly
  (key required, with `pd`/`pw`/`pm` freshness hints derived from the query); extractors Firecrawl (key), Jina Reader
  (no key, 20 RPM), Tavily Extract (keyless mode available) and TinyFetch (key).
- **Keys:** environment variables win over `secrets.json`; the settings page writes the file over stdin with
  user-only permissions and never reads a value back.
- **Privacy:** `last.json` stores only ids, timings, lengths and counts — never the query or result URLs.
- **Tested live** on Rune `0.0.0-dev-1441` (2026-12-13): hybrid Brave + Firecrawl, 8 results in 3.8 s; fallback chain
  with keyless Tavily, 1.2 s; single provider Exa without a key, 0.5 s; hybrid Exa + Jina without a key, 6.3 s.
- Tests: `node --test "hybrid-search/test/*.test.js"` and `node hybrid-search/test/ui.test.js`, with mocked fetch and host
  services — no real network, no real home directory, no real keys.
