# Security

Hybrid Search is local code. It has two halves, and both run with the privileges of the user who launched OpenCode
Rune or the OpenCode server:

- The **Rune plugin** (`hybrid-search/init.js`, `lib/model.js`, `lib/files.js`, `lib/settings.js`) is a native
  Settings page. It writes files through the host Process service: **PowerShell on Windows** and POSIX **`sh`** on
  other platforms. Paths and data travel by environment or stdin, never interpolated into the command text, and a key
  value travels **only on stdin** — never in arguments and never in the environment of the helper command.
- The **server component** (`hybrid-search/server/index.ts`, `server/core.js`) registers the `hybrid` and `brave`
  websearch providers. It reads `config.json` on every search and resolves keys with one priority: the process
  environment first, then `secrets.json`. Only five key names are read from `secrets.json`:
  `BRAVE_SEARCH_API_KEY`, `FIRECRAWL_API_KEY`, `JINA_API_KEY`, `TINYFISH_API_KEY` and `TAVILY_API_KEY`.

Shared files live in `%USERPROFILE%\.config\opencode\hybrid-search\` on Windows and
`~/.config/opencode/hybrid-search/` on POSIX systems (or in `$HYBRID_SEARCH_DIR` when that variable is set):

- `config.json` — mode, provider order and limits. No secrets.
- `secrets.json` — the five keys above. The settings page writes it with user-only permissions (an exact .NET ACL on Windows,
  `chmod 600` on POSIX) and **never reads a value back**: it only ever learns whether a key exists in the environment
  or in the file. Key fields on the page are masked and are never drawn with a value.
- `last.json` — a summary of the last router search: provider ids, timings and counts only. It never stores the query
  or result URLs.

Review the source before you install it. Do not install it into the application directory, and do not enable the Rune
half both from your plugins folder and from `--plugin-dir`.

The router stores fixed error categories instead of raw provider messages in `last.json`. This is not
a security boundary: the query still goes to the search providers you enabled, and result URLs still go to the
extractors you enabled. See [`hybrid-search/PRIVACY.md`](hybrid-search/PRIVACY.md).

## Reporting a vulnerability

Report vulnerabilities privately with a GitHub Security Advisory on this repository. Please do not file a public issue
for a problem that is still unfixed. We will acknowledge a report within 7 days.

In the report, include the plugin version, the Rune version, and a minimal way to reproduce the issue. Do not include
real queries, result URLs, `secrets.json`, key values, or personal paths.
