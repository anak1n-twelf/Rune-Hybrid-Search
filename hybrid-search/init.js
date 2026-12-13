"use strict";

// Hybrid Search settings page for OpenCode Rune.
// Config, keys and the last-search summary live in files (lib/files.js);
// the server component reads them. This page never shows a key value.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const filesLib = require("./lib/files");
const settingsPage = require("./lib/settings");

module.exports = plugin.defineWindow((ctx) => {
  let server = null;
  try {
    server = ctx.GetService("Server");
  } catch (err) {
    server = null;
  }
  let files = null;
  try {
    files = filesLib.create(ctx);
  } catch (err) {
    files = null;
  }
  void ui;

  const page = settingsPage.create(ctx, { files: files, server: server });

  ctx.AddSettingsPage({
    id: "hybrid-search",
    title: page.t("page.title"),
    description: page.t("page.description"),
    icon: "magnifying-glass",
    entries: page.entries,
    render: page.render,
  });
});
