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

  // The composer's + menu opens these settings (contract 1.22). Guarded so an
  // older host or a rejected contribution leaves the settings page working.
  try {
    if (typeof ctx.AddMenuItem === "function") {
      ctx.AddMenuItem({
        menu: "composer.add",
        id: "hybrid-search-settings",
        title: page.t("menu.openSettings"),
        icon: "magnifying-glass",
        order: 100,
        run: () => {
          try {
            const layout = ctx.GetService("Layout");
            if (layout && typeof layout.OpenSettings === "function") {
              layout.OpenSettings("hybrid-search");
            }
          } catch (err) {
            // Opening the settings page is best effort.
          }
        },
      });
    }
  } catch (err) {
    // Without the composer.add menu the settings page still loads.
  }
});
