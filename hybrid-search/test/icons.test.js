"use strict";
// Every icon the plugin names must be one OpenCode Rune draws itself: a name from the
// app's theme (rune-theme-opencode icons.rs, rev b649516) or the host's own extras, or
// an SVG this plugin ships in icons/ that is copied from Rune's own plugins. An unknown
// name does not fail: the host silently draws a folder instead, which is the bug this
// test exists to catch.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const THEME = new Set(["align-right","appearance","archive","arrow-down-to-line","arrow-left","arrow-right","arrow-undo-down","arrow-up","arrow-up-right","brain","branch","branch-out","bubble-5","bullet-list","check","check-small","checklist","chevron-double-right","chevron-down","chevron-grabber-vertical","chevron-left","chevron-right","circle-ban-sign","circle-ban-sign-bold","circle-check","circle-check-bold","circle-exclamation","circle-x","circle-xmark","close","close-small","cloud-upload","code","code-lines","code-slash","collapse","comment","console","copy","cube","dash","dash-bold","discord","dot-grid","download","edit","edit-small-2","enter","expand","extensions","eye","file-document","file-tree","file-tree-active","filetree","fill-triangle-down","flask","folder","folder-add-left","fork","github","glasses","globe","graduation-cap","grid-plus","help","help-bold","info","keyboard","layout-bottom","layout-bottom-full","layout-bottom-partial","layout-left","layout-left-full","layout-left-partial","layout-right","layout-right-full","layout-right-partial","link","lock","magnifying-glass","magnifying-glass-menu","mcp","menu","minus","models","monitor","new-session","new-session-active","notifications","open-file","outline-arrow-left","outline-arrow-right","outline-arrow-to-corner-top-right","outline-arrow-up-right","outline-audio","outline-brain","outline-browser-annotate","outline-chevron-down","outline-chevron-right","outline-code-brackets","outline-console","outline-cookie","outline-copy","outline-dots","outline-expand","outline-eye","outline-eye-slash","outline-globe","outline-globe-plus","outline-hexagonal-warning","outline-list-changelog","outline-magnifier-minus","outline-magnifier-plus","outline-maximize","outline-pair","outline-photo","outline-quote","outline-reset","outline-rotate-clockwise","outline-share","outline-sliders","outline-square-arrow","outline-steer","outline-text","outline-trash","outline-undo","outline-video","outline-wave-audio","outline-worktree","outline-xmark","pencil-line","photo","plus","plus-small","post-skill","prompt","providers","refresh","reset","review","review-active","select-element","selector","server","settings-gear","share","shield","sidebar","sidebar-active","sliders","speech-bubble","split","square-arrow-top-right","status","status-active","stop","task","terminal","terminal-active","text-wrap","trash","unified","warning","warning-bold","waveform","window-analytics","window-cursor","workspace","workspace-isolated","workspace-new","xmark-small"]);
const HOST = new Set(["review-arrow-left", "review-arrow-right", "review-unified", "review-split",
  "review-expand-lines", "review-collapse-lines", "select-chevron", "globe", "terminal", "console",
  "review", "code", "file-tree"]);

test("every icon name resolves to a Rune icon, never the folder fallback", () => {
  const root = path.join(__dirname, "..");
  const own = new Set(fs.existsSync(path.join(root, "icons"))
    ? fs.readdirSync(path.join(root, "icons")).filter((f) => f.endsWith(".svg")).map((f) => f.slice(0, -4))
    : []);
  const sources = ["init.js", ...fs.readdirSync(path.join(root, "lib")).map((f) => path.join("lib", f))];
  const used = new Set();
  for (const file of sources) {
    const text = fs.readFileSync(path.join(root, file), "utf8");
    for (const m of text.matchAll(/icon:\s*"([a-z0-9-]+)"/g)) used.add(m[1]);
  }
  assert.ok(used.size > 0);
  for (const name of used) {
    assert.ok(THEME.has(name) || HOST.has(name) || own.has(name), "not a Rune icon: " + name);
  }
});
