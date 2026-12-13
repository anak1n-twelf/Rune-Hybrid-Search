# Contributing

Hybrid Search is licensed under the MIT License in `LICENSE`. By submitting a contribution you agree that it may be
distributed under that license, and that you have the rights needed to submit it.

## Changes

- Keep the diff small.
- The Rune half is CommonJS (`init.js`, `lib/*.js`); the server component is ESM (`server/index.ts`,
  `server/core.js`) with no dependencies of its own beyond the `@opencode/plugin` types it imports. The UI model
  (`lib/model.js`) and the server (`server/core.js`) normalize `config.json` with the same rule — if you change one,
  change the other and keep `hybrid-search/test/model-sync.test.js` green.
- Add every user-facing string to both `hybrid-search/locales/en.json` and `hybrid-search/locales/es.json`.
- There is no build step. After a change, run the tests (they need no network and never touch your real home
  directory; the server tests point `HYBRID_SEARCH_DIR` at a folder they create):

  ```powershell
  node --test "hybrid-search/test/*.test.js"
  node hybrid-search/test/ui.test.js
  ```

  On a POSIX shell, `sh dev/check.sh` runs the same tests and verifies the manifest and the plugin files. On Windows,
  `dev/check.ps1` loads the Rune half in an isolated Rune instance and prints what the host logs about it.
- If you change the settings page, load the plugin in OpenCode Rune and look at the screen you changed. If you change
  the server component, exercise a real search through the `hybrid` provider as well.
- Do not commit credentials, `secrets.json`, real `config.json`/`last.json` files, real queries or result URLs, or
  personal absolute paths.

## Reports

Use the issue templates for bugs and features. Report vulnerabilities through GitHub Security Advisories, as described
in `SECURITY.md`.
