# Privacy

Hybrid Search has two halves that only talk to each other through files in one folder:
`%USERPROFILE%\.config\opencode\hybrid-search\` on Windows, `~/.config/opencode/hybrid-search/` on POSIX systems
(or the folder named by `$HYBRID_SEARCH_DIR`, when set). This page says what leaves your machine, what stays on it,
and what the plugin never does.

## What leaves your machine

A web search is a request to somebody else's service. The plugin sends exactly what each step needs:

- **The query** goes to the search provider or providers you enabled. In fallback and hybrid modes the chain is tried
  in order until one provider returns at least one result, so a provider that errors or answers empty has still
  received the query. In single-provider mode only the chosen provider receives it. Built-in providers (Exa, Tavily,
  TinyFish, Parallel, Firecrawl, Claude Agent) are called through OpenCode's own `ctx.websearch.query`, so they keep
  whatever key or sign-in you connected in OpenCode; Brave is called directly by this plugin
  (`api.search.brave.com`).
- **Result URLs** go to the extractors, only in hybrid mode: the first N result URLs (N is "Pages to read", default
  3, range 0–5) are sent to your enabled extractors in order — Firecrawl (`api.firecrawl.dev`), Jina Reader
  (`r.jina.ai`, the URL is appended to the request, or sent in its body when it has a `#/` route), Tavily Extract (`api.tavily.com`) or TinyFetch
  (`api.fetch.tinyfish.ai`) — until one of them returns page text for that URL. If every extractor fails for a URL,
  its search snippet is kept instead.
- **Extracted page text** comes back as the `content` of the web-search results, which is the point of the plugin.

The plugin itself sends nothing anywhere else: there is no telemetry, no analytics, no update polling and no account
of its own in this code. What a provider keeps, and for how long, is governed by that provider's terms — the plugin
does not control it.

## What stays on your machine

Five files in the shared folder above:

| File | Written by | Read by | Contents |
| --- | --- | --- | --- |
| `config.json` | The Rune settings page | The server, on **every** search | Mode, single provider, ordered `{id, enabled}` search and extractor lists, `enrich`, `maxContent`, `timeoutMs`, `maxResults`. No secrets. |
| `secrets.json` | The Rune settings page | The server | Only the five keys below. |
| `last.json` | The server, after each router search | The Rune settings page | A summary only: see below. |
| `cooldowns.json` | The server, when a provider or extractor is paused: quota or credit exhaustion, a rate limit, a server error, timeout or network failure, or a rejected key | The server, on every search | `providers` keyed by pause id — a bare search provider id such as `brave`, or `extract.` plus an extractor id such as `extract.firecrawl` — with its `until` timestamp, `kind: "transient"` for a short pause (quota entries carry no `kind`), a short reason code, HTTP status and `recordedAt`. For a key stored by this plugin, also a short hash of it, salted per pause and cut to 16 characters, used only to notice that the key was replaced. No query, URLs or keys. |
| `retry.json` | The Rune settings page, when you lift a pause, or save or delete a key that a paused provider or extractor uses | The server, while a provider or extractor is paused | Pause ids (a bare search id, or `extract.` plus an extractor id) with the time their pause was lifted. |

### Keys (`secrets.json`)

- Only five names are ever read: `BRAVE_SEARCH_API_KEY`, `FIRECRAWL_API_KEY`, `JINA_API_KEY`, `TINYFISH_API_KEY` and
  `TAVILY_API_KEY`. Anything else in the file is ignored.
- An environment variable of the same name always wins over the file. Deleting a key on the settings page removes only
  the copy in `secrets.json`; an environment variable with that name is untouched and keeps applying.
- The settings page sends a key value to disk **only on stdin** — never in command arguments, never in the helper
  command's environment — and writes the file with user-only permissions: an ACL restricted to your user on Windows
  (a .NET `FileSystemAccessRule` for the current user, inheritance disabled), mode `600` on POSIX. The permissions are set before the keys
  are written, and a `secrets.json` that cannot be read is left untouched.
- The page **never shows a key value**. It asks only "does this key exist, and where (environment or file)?" and draws
  that status word. Key fields are masked (`secure: true`).
- `secrets.json` is plain JSON, not encrypted. The permissions above are the protection; anyone who can read the file
  as your user can read the keys. It is listed in `.gitignore` — do not commit it.

### The last-search summary (`last.json`)

`last.json` never contains the query and never contains URLs. It holds only:

- `version` (the server component's version),
- `at` (timestamp), `mode`, `query_chars` (the **length** of the query, not the query), `ms`,
- `search.used` and `search.tried` (provider ids with `ok`, `ms` and `count`), plus `search.paused` (search
  provider ids skipped because they are paused, with the `until` timestamp and `kind: "transient"` for a short
  pause),
- `extract` (bare extractor ids with `ok`/`fail` counts),
- `results` (how many results were returned) and `error`,
- `cooldowns` when a provider or extractor is paused: its pause id (bare search id, or `extract.` plus extractor
  id), `until` timestamp, `kind: "transient"` for a short pause and a short reason code.

The router records provider IDs and fixed error categories. It discards raw provider error messages; quota failures
only store a short code such as `insufficient_credits` or an HTTP status in `cooldowns.json`.

## Turning it off

Removing the plugin stops all of the above. The shared folder is left in place on purpose — delete
`~/.config/opencode/hybrid-search/` yourself if you also want the saved settings, keys and summary gone.
