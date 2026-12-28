<div align="center">

# Rune Hybrid Search

**Configurable web search for OpenCode Rune: an ordered fallback chain, optional page extraction, and one native settings page for modes, order and keys.**

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![OpenCode Rune](https://img.shields.io/badge/OpenCode%20Rune-contract%201.22-6f42c1)](https://github.com/anomalyco/opencode-rune)
[![Plugin](https://img.shields.io/badge/plugin-JavaScript-f1e05a)](hybrid-search/README.md#development)

[Feature tour](#feature-tour) · [How it works](#how-it-works) · [Modes](#modes) · [Providers](#providers) · [Install with an agent](#install-with-an-agent) · [Installation](#installation) · [Updating](#updating) · [Uninstalling](#uninstalling-and-rolling-back) · [Privacy](#privacy) · [Repository](#repository-layout) · [Development](#development) · [Español](hybrid-search/README.es.md)

</div>

![Hybrid Search settings page](hybrid-search/docs/images/hero.png)

Hybrid Search routes OpenCode's web search through providers you order yourself. It is two halves that talk only
through files in `~/.config/opencode/hybrid-search/`:

- A **Rune plugin** that adds a native **Settings › Hybrid Search** page: mode, provider order, keys and a test search.
- A **server component** that registers the `hybrid` provider — an ordered router that sets itself as the default —
  and a `brave` provider OpenCode does not ship.

The router reuses the search providers built into OpenCode (Exa, Tavily, TinyFish, Parallel, Firecrawl, Perplexity,
Claude Agent) through `ctx.websearch.query`, keyless modes included, and adds Brave Search (called directly) plus four extractors:
Firecrawl, Jina Reader (no key, 20 RPM), Tavily Extract and TinyFetch.

OpenCode can already fail over between providers by itself with `websearch.provider` set to `"random"`
([docs](https://opencode.ai/docs/websearch/)). This plugin adds a fixed order you choose, page text from the first
results, Brave and a settings page. "Hybrid" means search plus page reading, not keyword plus vector search.

- **No second runtime.** The router delegates to providers; it never calls itself.
- **Changes apply at once.** The page writes `config.json` on every change and the server reads it on every search.
- **Keys stay yours.** Masked fields, `secrets.json` with user-only permissions, environment variables always win —
  and key values are never shown. See [Privacy](hybrid-search/PRIVACY.md).

## Feature tour

### The whole page, in native Settings

The status above shows eight results from Brave Search, with page text from Firecrawl.

**Settings › Hybrid Search** is a native page, not a custom overlay: **Status**, **Mode**, **Search providers, in
order**, **Extractors, in order**, **Keys** and **Test**. The status row warns when the server component is missing
or ran the last search on another version,
and, when it is present, summarises the last router search in one line — mode, provider used, result count, time and
which extractors contributed. That summary comes from `last.json`, which holds ids, timings and counts only.

### Search providers and extractors, in order

![Search providers and extractors in order](hybrid-search/docs/images/order.png)

Order is behaviour. Each row has a switch and **move up / move down** buttons: the search list is tried top to
bottom until one provider returns at least one result, and in hybrid mode each of the first URLs is offered to the
extractors top to bottom until one returns page text (if all fail, the snippet stays). If a provider reports
exhausted credits or quota, the server pauses it until the renewal time it reports (one hour when it reports
none, 35 days at most); the paused provider keeps its switch and position, lower providers serve meanwhile, and after renewal it is
tried again in its original slot. **Retry now** lifts the pause, for example after topping up your plan; so does replacing the key that ran out. Providers OpenCode reports appear in the list, disabled, and are saved with your first change.

A rate limit, a server error, a timeout or a rejected key only moves a provider to the end of the chain for a short
while, so it never leaves you without trying. Searching and page reading pause separately: Firecrawl can run out of
credits as an extractor and still search.

The extractor section appears only in hybrid mode, with
**Pages to read** (0–5) and **Max characters** per page.

### Keys that are never shown

![The keys section](hybrid-search/docs/images/keys.png)

Brave, Firecrawl, Jina, TinyFish and Tavily each get a masked field and a status word — **Environment**, **File** or
**Missing** — never the value. Saving writes `secrets.json` with user-only permissions (an ACL restricted to your
user on Windows, `chmod 600` on POSIX); the value travels only over stdin, not in arguments or environment.
**Delete** removes only the file copy: an environment variable of the same name is untouched and keeps priority.
Only five key names are read: `BRAVE_SEARCH_API_KEY`, `FIRECRAWL_API_KEY`, `JINA_API_KEY`, `TINYFISH_API_KEY` and
`TAVILY_API_KEY`.

### Try it before you trust it

![Test section with an empty query field and the Test button](hybrid-search/docs/images/test.png)

Enter a query and select **Test**. Rune runs one search through the `hybrid` provider and shows the result count, the time and the first
result's title. Under the hood it posts `{ query, providerID: "hybrid" }` and then re-reads `last.json`, so what you
see is the same trace the status row uses — with no query and no URLs in it.

## How it works

```
query
  |
  v
"hybrid" router  -- reads config.json on every search
  |
  +-- mode "single" --> the one chosen provider
  |
  +-- mode "fallback" / "hybrid"
        |
        v
      search providers in order (brave directly, the rest via OpenCode)
        |  first provider with >= 1 result wins
        v
      results (up to maxResults)
        |
        +-- hybrid only: first "enrich" URLs -> extractors in order, per URL
        |              (first extractor that returns text wins; if all fail, the snippet stays)
        v
      results returned to OpenCode, page text replacing the snippet where extracted
```

- **Brave runs here; everything else is delegated.** The `brave` id calls this plugin's own Brave implementation
  (also registered as a standalone provider, with `pd`/`pw`/`pm` freshness hints for breaking-news, headline and
  release-date queries). Every other search id goes through `ctx.websearch.query({ query, providerID })`, so built-in
  providers keep the keys and keyless modes you connected in OpenCode. The router never queries `hybrid`.
- **Empty answers are not failures.** Zero results from every provider returns an empty list. The router only errors
  when every tried provider errored (or none is enabled), and that error names ids and reasons with the query and
  URLs scrubbed out.
- **Config is read per search.** Mode, order, limits and keys can change mid-session; the server picks them up on
  the next call. The server component itself reloads hot when its files change — and if the settings page still says
  the component was not detected, restart OpenCode and reopen the page.

Defaults until you say otherwise: mode `hybrid`, single provider `exa`, search Brave → Tavily → Exa, extractors
Firecrawl → Jina (Tavily Extract and TinyFetch off), `enrich` 3 pages, `maxContent` 4000, `timeoutMs` 8000,
`maxResults` 8.

## Modes

| Mode | Page label | Behaviour |
| --- | --- | --- |
| `hybrid` | Hybrid | Fallback chain for the result list, then the first `enrich` URLs are enriched with page text from the enabled extractors, in order. |
| `fallback` | Fallback chain | Enabled search providers in order; the first with at least one result wins. No extraction — provider snippets only. |
| `single` | Single provider | Every search goes to the one provider picked on the page (any registered provider except `hybrid`). |

Tested live on Rune `0.0.0-dev-1441` (2026-12-13): hybrid Brave + Firecrawl, 8 results in 3.8 s; fallback chain with
keyless Tavily, 1.2 s; single provider Exa without a key, 0.5 s; hybrid Exa + Jina without a key, 6.3 s.

## Providers

Environment variables win over `secrets.json`. Built-in search providers take no key from this plugin; they use what
you connected in OpenCode.

| Provider | Role | Works without a key of its own? | Key variable |
| --- | --- | --- | --- |
| Brave (`brave`) | Search, implemented here; also its own provider | No | `BRAVE_SEARCH_API_KEY` |
| Exa (`exa`) | Search, built into OpenCode | Yes — keyless mode | — (managed by OpenCode) |
| Tavily (`tavily`) | Search, built into OpenCode | Yes — keyless mode | — (managed by OpenCode) |
| TinyFish (`tinyfish`) | Search, built into OpenCode | Yes — keyless mode | — (managed by OpenCode) |
| Parallel (`parallel`) | Search, built into OpenCode | Managed by OpenCode | — (managed by OpenCode) |
| Firecrawl (`firecrawl`) | Search, built into OpenCode | Managed by OpenCode | — (managed by OpenCode) |
| Perplexity (`perplexity`) | Search, built into OpenCode, listed only while a key is connected there; paid per search | Managed by OpenCode | — (managed by OpenCode) |
| Claude Agent (`claude-agent`) | Search, built into OpenCode when connected | No key — Claude Code sign-in | — |
| Firecrawl (`firecrawl`) | Extractor: page to markdown | No | `FIRECRAWL_API_KEY` |
| Jina Reader (`jina`) | Extractor via `r.jina.ai` | Yes — no key, 20 RPM | Optional: `JINA_API_KEY` |
| Tavily Extract (`tavily`) | Extractor | Yes — keyless mode | Optional: `TAVILY_API_KEY` |
| TinyFetch (`tinyfetch`) | Extractor: TinyFish fetch to markdown | No | `TINYFISH_API_KEY` |

`firecrawl` and `tavily` appear twice on purpose: as search ids they are delegated to OpenCode, as extractor ids they
are implemented here and fed by the plugin's keys. The defaults need no key for a first test — put Exa or Tavily
first, or use single-provider mode with Exa.

## Install with an agent

Copy this prompt into OpenCode (or any agent with shell access). GitHub adds a copy button to the block.

```text
Install the Hybrid Search plugin for OpenCode Rune on this machine.

1. First check for old zip or manual copies: %APPDATA%\rune-opencode\plugins\hybrid-search on Windows, and
   ~/.config/opencode/plugins/hybrid-search. If either path exists, stop and tell me: if it is a junction or reparse
   point, it is a development checkout (I should update it with git instead); otherwise it is an old zip/manual copy
   that must be removed first, or OpenCode will reject the second server with "Duplicate plugin ID". Do not delete or
   replace anything yourself.
2. Run: opencode plugin add github:anak1n-twelf/Rune-Hybrid-Search#main
3. Do not touch other plugins or the rest of ~/.config/opencode, and do not edit opencode.json or opencode.jsonc. If
   either sets "websearch" to a provider other than "hybrid", warn me to change it to "hybrid" or remove it myself.
4. Do not touch ~/.config/opencode/hybrid-search (settings, keys, last.json). Do not write any API keys. Do not run
   tools/install.ps1, tools/install.sh or dev/update.ps1: they are the zip alternative.
5. Report the result and tell me to reload in Settings > Extensions > Plugins (or restart OpenCode/Rune), confirm the
   trust prompt if OpenCode Desktop shows it, and check that Hybrid Search is On.

If anything fails, stop and show me the error.
```

The agent needs network access and no admin rights. It does not touch your settings, keys or search history.

## Installation

**Requirements:** OpenCode Rune at contract `1.22` (`plugin.toml`); OpenCode Desktop for the settings page; Node.js only
for the tests. Tested live on Rune `0.0.0-dev-1441`.

One package ships both halves — the Rune settings page and the OpenCode server component (the `hybrid` router and the
`brave` provider) — so one command installs both:

```sh
opencode plugin add github:anak1n-twelf/Rune-Hybrid-Search#main
```

With `#main`, OpenCode Desktop checks for updates at startup and every 24 h, installs a newer version and reloads it.
Without `#main`, run `opencode plugin update` to update. Restart OpenCode once after the first install so it loads the
new server component.

On first start OpenCode Desktop asks you to confirm the plugin and its declared capabilities (`process`,
`server-write`). After that, **Settings › Extensions › Plugins** lists Hybrid Search as On: the switch turns the
desktop side on or off, and **Reload** loads it again after a failure.

If `%USERPROFILE%\.config\opencode\opencode.json` or `opencode.jsonc` sets `"websearch"` to a provider other than
`"hybrid"`, change that value to `"hybrid"` or remove the key — otherwise your explicit choice wins over the router.
The installers below only warn about this; they never edit your config. Then open **Settings › Hybrid Search**, pick a
mode and order, add keys only for the providers that need one, and run a test search.

### Upgrading from the zip or manual install

The package already includes the server component. If an old manual copy is still present, the old local copy
wins: the server keeps running from `%USERPROFILE%\.config\opencode\plugins\hybrid-search`, the old Rune folder stays
active, and the package entry is marked failed with `Duplicate plugin ID: hybrid-search`, so its Rune half does not
load. **Settings › Extensions › Plugins** then shows two `hybrid-search` rows under Available to all projects, and
the loaded plugin is the local copy (Dev, with the local path). Remove both old halves first:

1. Remove the Rune half: delete `%APPDATA%\rune-opencode\plugins\hybrid-search`, or stop passing its folder to
   `--plugin-dir`.
2. Remove the old server copy: delete `%USERPROFILE%\.config\opencode\plugins\hybrid-search`.
3. Run `opencode plugin add github:anak1n-twelf/Rune-Hybrid-Search#main`, then restart OpenCode once.

Your settings, keys and search history live in `~/.config/opencode/hybrid-search/` (Windows:
`%USERPROFILE%\.config\opencode\hybrid-search\`) and are not touched. Do not run `tools/install.ps1`,
`tools/install.sh` or `dev/update.ps1` together with a package install: they stop with a message when the global
`opencode.json` or `opencode.jsonc` has an active package entry for this plugin; commented-out entries and other
plugins do not block them.

### Manual alternative (zip install)

The offline installers copy both halves by hand from a checkout or an extracted release zip. They are for zip installs
only and stop when the global `opencode.json` or `opencode.jsonc` has an active package entry for this plugin.

**Windows**

1. Copy `hybrid-search/` into `%APPDATA%\rune-opencode\plugins\hybrid-search`, **or** start Rune with `--plugin-dir`
   pointing at the folder that contains it. Never both.
2. Copy `server/index.ts`, `server/core.js` and `server/package.json` into
   `%USERPROFILE%\.config\opencode\plugins\hybrid-search\` (create the folder).
3. Run the installer instead of steps 1–2 if you like, then reload the Rune plugin (**Settings › Extensions › Plugins ›
   Hybrid Search › Reload**) or restart Rune, restart OpenCode, and check the `"websearch"` key as above:

```powershell
powershell -ExecutionPolicy Bypass -File hybrid-search/tools/install.ps1
```

**macOS and Linux**

```sh
sh hybrid-search/tools/install.sh
sh hybrid-search/tools/install.sh /path/to/your/rune/plugins
```

It copies `hybrid-search/` to `<that folder>/hybrid-search/` and `server/*` to
`~/.config/opencode/plugins/hybrid-search/`. Or start Rune with `--plugin-dir` at the folder containing
`hybrid-search/` (never both) and copy the three server files yourself. Then reload/restart and apply the same
`"websearch"` check to `~/.config/opencode/opencode.json` / `opencode.jsonc`.

Do not copy either half into the application directory.

## Updating

With `#main`, OpenCode Desktop checks for updates at startup and every 24 h, installs a newer version and reloads it;
if the new version fails to load, the previous one keeps running and stays installed. Without `#main`, run
`opencode plugin update` (`opencode plugin check` reports what is outdated first).

Your settings, keys and history (`config.json`, `secrets.json`, `last.json`, `cooldowns.json`, `retry.json`) live in
`~/.config/opencode/hybrid-search/` (Windows: `%USERPROFILE%\.config\opencode\hybrid-search\`), outside the package
cache folder, so updates keep them.

Zip or manual installs only: from a checkout run

```powershell
powershell -ExecutionPolicy Bypass -File dev/update.ps1 -Check
powershell -ExecutionPolicy Bypass -File dev/update.ps1
```

It downloads the latest release, backs up both installed folders to `%APPDATA%\rune-opencode\plugin-backups`, replaces
them and prints the reload step. It refuses to replace a junction; update that checkout with git instead. Running
`hybrid-search/tools/install.ps1` again from the new checkout or zip works too. `dev/update.ps1` does not update a
package install; do not use it together with `opencode plugin add`.

## Uninstalling and rolling back

Package install: run `opencode plugin remove github:anak1n-twelf/Rune-Hybrid-Search#main` (the target shown by
`opencode plugin list`) and restart OpenCode. If you set `"websearch"` to `"hybrid"` in
`opencode.json`/`opencode.jsonc` for this plugin, remove that key or restore your previous provider.

Zip or manual install:

1. Remove the Rune half: delete `%APPDATA%\rune-opencode\plugins\hybrid-search`, or stop passing its folder to
   `--plugin-dir`.
2. Remove the server half: delete `%USERPROFILE%\.config\opencode\plugins\hybrid-search`.
3. Remove the `"websearch"` key as above.
4. Reload or restart Rune/OpenCode.

Your shared folder (`hybrid-search/` under the OpenCode config directory: `config.json`, `secrets.json`, `last.json`,
`cooldowns.json`, `retry.json`) is left untouched by design, so reinstalling later keeps your mode, order and keys.
Delete it yourself only if you want those gone too — `secrets.json` holds your keys, so deleting it means entering
them again.

To roll back, remove the package first and install the previous release zip (or copy back the backup the updater or
the agent prompt saved under `%APPDATA%\rune-opencode\plugin-backups`), then reload.

## Privacy

The query goes to the search providers you enabled (in chain modes, in order, until one answers with results), and in
hybrid mode the first result URLs go to your enabled extractors. Locally: `config.json` has no secrets,
`secrets.json` is written with user-only permissions and its values are never displayed, `last.json` stores no
query and no URLs — only ids, timings, lengths and counts, `cooldowns.json` holds paused provider ids with
their renewal timestamps and short reason codes (and, for this plugin's own keys, a short salted hash that tells whether the key changed), and `retry.json` holds providers whose pause was lifted. There is no telemetry. Full detail:
[Privacy](hybrid-search/PRIVACY.md).

## Repository layout

| Path | What it is |
| --- | --- |
| `hybrid-search/` | The plugin: manifest, settings page, server component, locales, installers, tests, screenshots, EN/ES READMEs, PRIVACY, CHANGELOG |
| `hybrid-search/init.js` | Rune half entry: registers the **Settings › Hybrid Search** page |
| `hybrid-search/lib/model.js` | Pure model: config normalization, ordering, key-name and `last.json` helpers shared in shape with the server |
| `hybrid-search/lib/files.js` | File I/O via the host Process service (PowerShell on Windows, `sh` on POSIX); key values only ever travel on stdin |
| `hybrid-search/lib/settings.js` | The settings page: status, mode, ordered providers/extractors, keys, test search |
| `hybrid-search/server/` | OpenCode server plugin: `index.ts` registers `hybrid` + `brave` and sets the default; `core.js` is the router, Brave search and extractors |
| `hybrid-search/icons/` | `chevron-up.svg`, copied from Rune's own browser plugin (its theme has no up chevron); see `THIRD_PARTY_NOTICES.md` |
| `hybrid-search/tools/` | Offline installers (`install.ps1`, `install.sh`) from a checkout or zip |
| `hybrid-search/test/` | Node tests with mocked network and host services, plus a check that every icon name is one Rune draws |
| `hybrid-search/docs/images/` | The screenshots used in the READMEs |
| `dev/check.ps1` | Loads the Rune half in an isolated Rune instance and prints what the host logs about it |
| `dev/check.sh` | Dependency-free POSIX check: runs the test suite and verifies manifest and files |
| `dev/update.ps1` | Downloads the latest release, backs up and replaces both installed halves |
| `plugin.schema.json` | Schema for `plugin.toml` (editor hint) |
| `.github/` | Issue and PR templates, CI and secret scanning |

## Project docs

- [Privacy](hybrid-search/PRIVACY.md) — what leaves the machine, what is stored locally, keys and the no-telemetry rule.
- [Security](SECURITY.md) — Windows and POSIX file writes, key handling and how to report a vulnerability.
- [Contributing](CONTRIBUTING.md) — license of contributions, locales and the test plan.
- [Code of conduct](CODE_OF_CONDUCT.md).
- [Changelog](hybrid-search/CHANGELOG.md) - 0.5.0 separates search and page-reading pauses, adds short pauses that never block a search and warns about an outdated server component; 0.4.4 makes the settings page load by itself again; 0.4.3 fixes the UI test for the .NET ACL (0.4.2 fixed Windows installer and ACL edge cases); 0.4.0 makes settings and keys safer, lets you lift quota pauses and is faster (0.3.0 moved to contract 1.22).

## Development

```powershell
node --test "hybrid-search/test/*.test.js"
node hybrid-search/test/ui.test.js
```

The tests mock fetch and the host services: no real network, no real home directory (the server tests point
`HYBRID_SEARCH_DIR` at a folder they create and remove), and no real keys. `test/files.test.js` and `test/install.test.js` run the real helper and installer scripts on throwaway folders. `test/model-sync.test.js` also guarantees
the UI model and the server normalize `config.json` identically — change one, change the other.

Load the Rune half in an isolated instance (use a fresh `-Root` per run, and do not run it from inside the app you
are using):

```powershell
powershell -ExecutionPolicy Bypass -File dev/check.ps1 -Only hybrid-search -Root "$env:TEMP\rune-hybrid-search-check"
```

On any POSIX shell, `sh dev/check.sh` runs the same test suite and verifies the manifest and plugin files without
launching Rune. There is no build step: edit the JavaScript, reload the plugin, and look at the page. Add every
user-facing string to both `hybrid-search/locales/en.json` and `hybrid-search/locales/es.json`.

## License

MIT. See [`LICENSE`](LICENSE).
