#!/bin/sh
# Installs Hybrid Search from a checkout of the repository or an extracted release zip. Offline: it downloads
# nothing, asks for no keys and never edits opencode.json / opencode.jsonc.
#
# Usage:
#   sh hybrid-search/tools/install.sh [RunePluginsDir] [SourceDir]
#
#   [RunePluginsDir]  Your Rune plugins folder. Default: Rune's user plugins folder, <data>/plugins
#                     (macOS: ~/Library/Application Support/rune-opencode/plugins;
#                     Linux: ${XDG_DATA_HOME:-~/.local/share}/rune-opencode/plugins). Pass "" to keep the default
#                     and still give SourceDir. The plugin lands in <RunePluginsDir>/hybrid-search.
#   [SourceDir]       Folder containing hybrid-search/plugin.toml (a checkout root or an extracted zip), or the
#                     hybrid-search folder itself. Default: the folder this script lives in, one level up.
#
# The server component (server/*) goes to ~/.config/opencode/plugins/hybrid-search/ (override with
# $HYBRID_SEARCH_SERVER_DIR). If ~/.config/opencode/opencode.json or opencode.jsonc sets websearch.provider to
# something other than "hybrid" (or turns websearch off), the script warns you; it never edits the file.
set -eu

rune_plugins_dir=${1:-}
if [ -z "$rune_plugins_dir" ]; then
	# Rune keeps user plugins in <data>/plugins (apps/desktop plugin_host/runtime/sources.rs).
	if [ "$(uname -s)" = "Darwin" ]; then
		rune_plugins_dir="$HOME/Library/Application Support/rune-opencode/plugins"
	else
		rune_plugins_dir="${XDG_DATA_HOME:-$HOME/.local/share}/rune-opencode/plugins"
	fi
fi

script_dir=$(CDPATH= cd "$(dirname "$0")" && pwd)
source_dir=${2:-"$(dirname "$script_dir")"}

plugin_folder=""
if [ -f "$source_dir/plugin.toml" ]; then
	plugin_folder=$source_dir
elif [ -f "$source_dir/hybrid-search/plugin.toml" ]; then
	plugin_folder="$source_dir/hybrid-search"
else
	echo "install.sh: could not find hybrid-search/plugin.toml under $source_dir" >&2
	echo "pass the checkout root or the extracted zip folder as the second argument." >&2
	exit 1
fi

for needed in init.js server/index.ts server/core.js server/package.json; do
	if [ ! -f "$plugin_folder/$needed" ]; then
		echo "install.sh: the source folder is missing hybrid-search/$needed; refusing to install a partial plugin." >&2
		exit 1
	fi
done

target="$rune_plugins_dir/hybrid-search"
server_dir=${HYBRID_SEARCH_SERVER_DIR:-"$HOME/.config/opencode/plugins/hybrid-search"}

for dir in "$target" "$server_dir"; do
	if [ -L "$dir" ]; then
		echo "install.sh: $dir is a symlink (development setup). Update that checkout instead of overwriting it." >&2
		exit 1
	fi
done

if [ -d "$target" ] && [ "$target" -ef "$plugin_folder" ]; then
	echo "install.sh: run the installer from a separate checkout or extracted zip." >&2
	exit 1
fi

# Replace, not merge, so files removed in a new version do not linger.
rm -rf "$target"
mkdir -p "$target" "$server_dir"
cp -R "$plugin_folder/." "$target/"
cp "$plugin_folder/server/index.ts" "$plugin_folder/server/core.js" "$plugin_folder/server/package.json" "$server_dir/"
echo "install.sh: installed the Rune plugin at $target"
echo "install.sh: installed the server component at $server_dir"

# opencode.json(c) is yours: warn about a "websearch" key that points elsewhere, never edit it.
for config in "$HOME/.config/opencode/opencode.json" "$HOME/.config/opencode/opencode.jsonc"; do
	[ -f "$config" ] || continue
	# The key spans lines ("websearch": { "provider": "x" }), so read the file as one line.
	block=$(tr '\n' ' ' < "$config" | grep -Eo '"websearch"[[:space:]]*:[[:space:]]*(\{[^}]*\}|false|"[^"]*")' | head -n 1 || true)
	[ -n "$block" ] || continue
	provider=$(printf '%s' "$block" | grep -Eo '"provider"[[:space:]]*:[[:space:]]*"[^"]*"' | sed -E 's/.*"([^"]*)"$/\1/' || true)
	case "$block" in
		*'{'*) [ -n "$provider" ] || continue ;;
		*'"') provider=$(printf '%s' "$block" | sed -E 's/^[^:]+:[[:space:]]*"([^"]*)"$/\1/') ;;
	esac
	if [ -z "$provider" ]; then
		echo "install.sh: warning: $config turns websearch off; remove that key so OpenCode can use the Hybrid Search router." >&2
	elif [ "$provider" != "hybrid" ]; then
		echo "install.sh: warning: $config sets websearch.provider to \"$provider\"." >&2
		echo "install.sh: change it to \"hybrid\" or remove the websearch key; the file was not edited." >&2
	fi
done

cat <<'EOF'

Next steps:
  1. Reload in Rune: Settings > Extensions > Plugins > Hybrid Search > Reload, or restart Rune.
  2. If the page says the server component was not detected, restart OpenCode.
  3. Open Settings > Hybrid Search, pick a mode and order, add keys only where needed, and run a test search.
No API keys were asked for or written. Settings, keys and last.json live in
~/.config/opencode/hybrid-search and were not touched.
EOF
