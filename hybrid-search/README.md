<div align="center">

# Hybrid Search for OpenCode Rune

**Web search you route yourself: an ordered fallback chain over OpenCode's built-in providers plus Brave, optional page extraction, and one native settings page for modes, order and keys.**

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![OpenCode Rune](https://img.shields.io/badge/OpenCode%20Rune-contract%201.22-6f42c1)](https://github.com/anomalyco/opencode-rune)
[![Plugin](https://img.shields.io/badge/plugin-JavaScript-f1e05a)](#development)

[Feature tour](#feature-tour) · [How it works](#how-it-works) · [Modes](#modes) · [Providers](#providers) · [Installation](#installation) · [Install with an agent](#install-with-an-agent) · [Updating](#updating) · [Privacy](#privacy) · [Development](#development) · [Español](README.es.md)

</div>

![Hybrid Search](docs/images/hero.png)

Hybrid Search is two halves that talk only through files:

- A **Rune plugin** (`init.js`, `lib/`) that adds a native **Settings › Hybrid Search** page: mode, provider order,
  keys and a test search.
- A **server component** (`server/`) that registers the `hybrid` websearch provider — an ordered router — and a
  `brave` provider, and sets `hybrid` as the default.

The router reuses the search providers already built into OpenCode through `ctx.websearch.query`, with their keyless
modes where they have one. It adds what OpenCode does not ship by itself: Brave Search (the router calls it directly)
and four page extractors — Firecrawl, Jina Reader, Tavily Extract and TinyFetch.

OpenCode's own `websearch.provider` setting already accepts `"random"`, which fails over between the providers you
configured using its own cooldowns ([OpenCode web search docs](https://opencode.ai/docs/websearch/)). Hybrid Search
does not replace that mechanism or claim it as new: what this plugin adds is a fixed order you choose, page text from
the first results, Brave, and a settings page. "Hybrid" here means search plus page reading, not keyword plus vector
search.

- **No second search runtime.** The router delegates; it never calls itself recursively.
- **No settings file to hand-edit.** The page writes `config.json` on every change, and the server reads it on every
  search, so a change applies to the next search.
- **Keys are never shown.** The page stores them masked, writes them over stdin with user-only permissions, and only
  ever displays whether each key exists. See [Privacy](PRIVACY.md).

## Feature tour

### The whole page, in native Settings

The status in the screenshot above shows eight results from Brave Search, with page text from Firecrawl.

**Settings › Hybrid Search** is a native page with six sections: **Status**, **Mode**, **Search providers, in order**,
**Extractors, in order**, **Keys** and **Test**. Every change is saved as soon as you make it. If the server component
is not installed, the status row says so and tells you to install it and reopen the page; when it is there, the row
shows Active and a one-line summary of the last router search, plus a row for each paused provider or extractor
with its renewal time and a **Retry now** button. If `last.json` records a search but its `version` is missing or
differs from the settings page's version, another row says which server component version ran that search (or that
it was an older version) and which one the page is, and what to do: update the server component and restart
OpenCode, or run a test search if you just updated. With the package install both halves update together; with a zip
or manual install, update the server copy as well. There is no warning when no search has been recorded. The page reloads its data by itself when you return to it, when the window
comes back after a while (30 seconds or more since the last load) or when the server reconnects; the Refresh button remains for a manual reload. The composer's **+** menu also has **Open
Hybrid Search settings**, which jumps straight to this page.

### Search providers and extractors, in order

![Search providers and extractors in order](docs/images/order.png)

Each list is ordered with **move up / move down** buttons and switched on or off per row. Order is behaviour: in
fallback and hybrid modes the search list is tried top to bottom until one provider returns at least one result, and
each URL is offered to the extractors top to bottom until one returns page text. If a provider reports that its
quota or credits are exhausted (HTTP 402, quota/credit error codes), the server pauses it automatically until the
renewal time it reports (one hour when it reports none, 35 days at most). The paused provider keeps its enabled switch and its
position in the list; lower providers serve meanwhile, and after renewal it is tried again in its original slot.

Search providers and extractors pause on their own. A search provider's pause id is its bare id (`firecrawl`); an
extractor's is `extract.` plus its id (`extract.firecrawl`), so a paused Firecrawl search and a paused Firecrawl
extractor can be shown at the same time, each on its own row with a **Retry now** button. An extractor row names
it as the page reader, for example **Firecrawl (page reading)**. **Retry now** writes exactly the pause id shown.

A provider can also get a short pause, marked `kind: "transient"`: after a plain rate limit (for the `Retry-After`
it reports, 60 seconds when it reports none, one hour at most), a server error, timeout or network failure (2
minutes), or a rejected key (15 minutes). A short pause only demotes the provider: it is tried last and never blocks
a search. Extractors pause briefly only for rate limits and rejected keys. Short pauses read in calmer words, for
example **Temporary failure, tried last until 14:32**, and **Retry now** works for them too; an entry with a
missing or unknown `kind` is treated as a quota pause.

The Status section shows each pause with its renewal time (and the date, when it is not today). **Retry now** lifts
the pause, for example after topping up your plan. Saving or deleting one of this plugin's own keys lifts the pauses
that use that key — Brave and every `extract.*` extractor on that key — but not the OpenCode-managed search provider
of the same name. New providers OpenCode reports appear in the list, disabled, and are saved with your first change.
The extractor section only appears in hybrid mode, with **Pages to read** (0–5) and **Max characters** per page.

### Keys that are never shown

![The keys section](docs/images/keys.png)

Brave, Firecrawl, Jina, TinyFish and Tavily keys live here, in masked fields. Each row shows where the key currently
comes from — **Environment**, **File** or **Missing** — and never the value. Saving writes `secrets.json` with
user-only permissions (an ACL restricted to your user on Windows, `chmod 600` on POSIX); deleting removes only the
file copy, so an environment variable of the same name keeps winning. Only these five key names are ever read.

### Try it before you trust it

![Test section with an empty query field and the Test button](docs/images/test.png)

Enter a query and select **Test**. Rune runs one search through the `hybrid` provider and shows how many results came back, how long it
took, and the first result's title — plus the status summary from `last.json` (mode, provider used, extractors that
contributed). That summary holds ids, timings and counts only: never the query, never a URL.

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

Details that shape the behaviour:

- **Brave is local, the rest are delegated.** A search id of `brave` runs the plugin's own Brave implementation (also
  registered as the standalone `brave` provider); every other search id goes through
  `ctx.websearch.query({ query, providerID })`, inheriting the keys and keyless modes you connected in OpenCode. The
  router never queries `hybrid` itself.
- **Content is capped everywhere.** Extracted text and provider snippets alike are cut to `maxContent` characters.
- **Empty is not an error.** If every enabled provider answers with zero results the router returns an empty list. It
  only fails when every tried provider errored (or none is enabled), and the error names provider ids and reasons —
  with the query and URLs scrubbed out.
- **Brave freshness hints.** For queries that look like breaking news, headlines or release dates (English and Spanish
  terms), the Brave call adds a `pd`/`pw`/`pm` freshness parameter.
- **The server reloads hot.** When the server component's files change, OpenCode reloads the plugin in place. If the
  settings page still reports the server component as not detected, restart OpenCode and reopen the page. Changing
  *settings* never needs either: `config.json` is re-read on every search.

## Modes

| Mode | `config.json` value | Behaviour |
| --- | --- | --- |
| Hybrid | `"hybrid"` | Fallback chain for the result list, then the first `enrich` URLs are enriched with page text from the enabled extractors, in order. |
| Fallback chain | `"fallback"` | Enabled search providers in order; the first with at least one result wins. No extraction — snippets only. |
| Single provider | `"single"` | Every search goes to the one provider picked in the page (any registered provider except `hybrid`). |

Defaults (used until the page first saves, and whenever `config.json` is missing or invalid): mode `hybrid`, single
provider `exa`, search order Brave → Tavily → Exa (enabled), extractors Firecrawl → Jina (enabled), Tavily Extract
and TinyFetch (disabled), `enrich` 3, `maxContent` 4000, `timeoutMs` 8000, `maxResults` 8. Ranges are clamped the
same way on both halves: `enrich` 0–5, `maxContent` 500–20000, `timeoutMs` 1000–30000, `maxResults` 1–10.

## Providers

Environment variables win over `secrets.json`. Built-in search providers take no key from this plugin — they use
whatever you connected in OpenCode.

| Provider | Role | Works without a key of its own? | Key variable |
| --- | --- | --- | --- |
| Brave (`brave`) | Search, implemented by this plugin and also registered as its own provider | No | `BRAVE_SEARCH_API_KEY` |
| Exa (`exa`) | Search, built into OpenCode | Yes — keyless mode | — (managed by OpenCode) |
| Tavily (`tavily`) | Search, built into OpenCode | Yes — keyless mode | — (managed by OpenCode) |
| TinyFish (`tinyfish`) | Search, built into OpenCode | Yes — keyless mode | — (managed by OpenCode) |
| Parallel (`parallel`) | Search, built into OpenCode | Managed by OpenCode | — (managed by OpenCode) |
| Perplexity (`perplexity`) | Search, built into OpenCode, listed only while a key is connected there; paid per search | Managed by OpenCode | — (managed by OpenCode) |
| Firecrawl (`firecrawl`) | Search, built into OpenCode | Managed by OpenCode | — (managed by OpenCode) |
| Claude Agent (`claude-agent`) | Search, built into OpenCode when connected | No key — uses your Claude Code sign-in | — |
| Firecrawl (`firecrawl`) | Extractor: scrapes a page to markdown | No | `FIRECRAWL_API_KEY` |
| Jina Reader (`jina`) | Extractor via `r.jina.ai` | Yes — no key, 20 RPM | Optional: `JINA_API_KEY` |
| Tavily Extract (`tavily`) | Extractor | Yes — keyless mode | Optional: `TAVILY_API_KEY` |
| TinyFetch (`tinyfetch`) | Extractor: TinyFish fetch to markdown | No | `TINYFISH_API_KEY` |

Two rows share a name on purpose: `firecrawl` and `tavily` can each be a *search* provider (delegated to OpenCode) and
an *extractor* (implemented here). The plugin's own keys feed the extractor implementations and the Brave search; the
built-in search id of the same name keeps using OpenCode's connection. Defaults need no key at all for a first test:
put Exa (or Tavily) first, or use single-provider mode with Exa.

## Shared files

The two halves meet in one folder — `%USERPROFILE%\.config\opencode\hybrid-search\` on Windows,
`~/.config/opencode/hybrid-search/` on POSIX systems, or `$HYBRID_SEARCH_DIR` when set:

| File | Written by | Contents |
| --- | --- | --- |
| `config.json` | Settings page (atomic write via a temporary file) | `version`, `mode`, `single`, ordered `search`/`extract` `{id, enabled}` lists, `enrich`, `maxContent`, `timeoutMs`, `maxResults` |
| `secrets.json` | Settings page (value over stdin, user-only permissions) | Up to five keys: `BRAVE_SEARCH_API_KEY`, `FIRECRAWL_API_KEY`, `JINA_API_KEY`, `TINYFISH_API_KEY`, `TAVILY_API_KEY` |
| `last.json` | Server, after each router search | `version` (the server component's version), `at`, `mode`, `query_chars`, `ms`, `search.used`/`search.tried` (plus `search.paused` when a search provider was skipped, entries with `kind: "transient"` for a short pause), `extract` counts (bare extractor ids), `results`, `error`, and `cooldowns` (pause ids, `until`, `kind` when transient, reason codes) — never the query, never URLs |
| `cooldowns.json` | Server, when a provider or extractor is paused (quota/credits exhausted, or a short pause) | `providers` keyed by pause id — bare search id or `extract.` + extractor id — with `until` (timestamp), `kind: "transient"` for a short pause (quota entries carry no `kind`), a short reason code, HTTP status, `recordedAt` and, for this plugin's own keys, a short salted hash that tells whether the key changed — no query, no URLs, no keys |
| `retry.json` | Settings page, when you select **Retry now** or save/delete a key that a paused provider or extractor uses | Pause ids (bare search id, or `extract.` + extractor id) with the time their pause was lifted |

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

## Compatibility

- **Contract `1.22`** (`plugin.toml`, id `hybrid-search`, version `0.5.0`). The Rune half is a JavaScript
  (CommonJS) window plugin — `plugin.defineWindow`, a native settings page, no async work in render.
- **Windows and POSIX.** The settings page writes its files through the host Process service (PowerShell on Windows,
  `sh` elsewhere); the server resolves the shared folder as `~/.config/opencode/hybrid-search/` on every platform
  (honouring `$HYBRID_SEARCH_DIR`). The installers cover Windows and macOS/Linux.
- **Tested live** on Rune `0.0.0-dev-1441` (2026-12-13): hybrid Brave + Firecrawl, 8 results in 3.8 s; fallback chain
  with keyless Tavily, 1.2 s; single provider Exa without a key, 0.5 s; hybrid Exa + Jina without a key, 6.3 s.

## Privacy

The query goes to the search providers you enabled and, in hybrid mode, result URLs go to your enabled extractors.
Locally, `config.json` holds no secrets, `secrets.json` is written with user-only permissions and never displayed,
and `last.json` contains no query and no URLs — only ids, timings, lengths and counts. There is no telemetry.
Full detail: [PRIVACY.md](PRIVACY.md).

## Development

| Path | What it is |
| --- | --- |
| `plugin.toml` | Manifest: id `hybrid-search`, version `0.5.0`, contract `1.22` |
| `init.js` | Window half entry: registers the settings page |
| `lib/model.js` | Pure model: config normalization, list moves/toggles, key-name helpers, `last.json` summary |
| `lib/files.js` | File I/O through the host Process service (PowerShell on Windows, `sh` on POSIX); keys only ever travel on stdin |
| `lib/settings.js` | The settings page: status, mode, ordered lists, keys, test search |
| `locales/` | English and Spanish strings; add every new key to both files |
| `server/index.ts` | Server plugin: registers `hybrid` and `brave`, sets `hybrid` as the default provider |
| `server/core.js` | Router, Brave search, the four extractors, config/secrets/`last.json` handling |
| `server/package.json` | Server component package (`@opencode/plugin` import) |
| `tools/install.ps1` · `tools/install.sh` | Offline installers from a checkout or zip (see Installation) |
| `test/` | `server.test.js`, `model-sync.test.js`, `ui.test.js`, `settings.test.js` — mocked network and host services; `files.test.js`, `install.test.js` — the real scripts on throwaway folders; `icons.test.js` |
| `docs/images/` | The screenshots in this README |

There is no build step. Run the tests from the repository root:

```powershell
node --test "hybrid-search/test/*.test.js"
node hybrid-search/test/ui.test.js
```

They use mocked fetch and host services: no real network, no real home directory (the server tests point
`HYBRID_SEARCH_DIR` at a folder they create), and no real keys. The UI model and the server must normalize
`config.json` identically — `test/model-sync.test.js` enforces it.

To load the Rune half in an isolated Rune instance from the repository root:

```powershell
powershell -ExecutionPolicy Bypass -File dev/check.ps1 -Only hybrid-search -Root "$env:TEMP\rune-hybrid-search-check"
```

Use a different `-Root` per run, and do not run it from inside the app you are using. On any POSIX shell,
`sh dev/check.sh` runs the test suite and verifies the manifest and files without launching Rune.

## License

MIT. See [`LICENSE`](LICENSE).
