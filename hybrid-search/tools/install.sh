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

# Active "plugins" entries in an opencode.json(c) text; JSONC comments outside strings are ignored.
plugin_entries() {
	awk '
	{ text = text $0 "\n" }
	END {
		out = ""; in_str = 0; i = 1; n = length(text)
		while (i <= n) {
			c = substr(text, i, 1); d = substr(text, i + 1, 1)
			if (in_str) {
				out = out c
				if (c == "\\") { out = out d; i += 2; continue }
				if (c == "\"") in_str = 0
				i++; continue
			}
			if (c == "\"") { in_str = 1; out = out c; i++; continue }
			if (c == "/" && d == "/") { i += 2; while (i <= n && substr(text, i, 1) != "\n") i++; continue }
			if (c == "/" && d == "*") {
				i += 2
				while (i <= n && !(substr(text, i, 1) == "*" && substr(text, i + 1, 1) == "/")) i++
				i += 2; continue
			}
			out = out c; i++
		}
		text = out
		rest = text
		while (match(rest, /"plugins?"[ \t\r\n]*:[ \t\r\n]*\[/)) {
			start = RSTART + RLENGTH
			arr = substr(rest, start)
			depth = 1; in_str = 0; i = 1; m = length(arr); buf = ""
			while (i <= m && depth > 0) {
				c = substr(arr, i, 1)
				if (in_str) {
					buf = buf c
					if (c == "\\") { buf = buf substr(arr, i + 1, 1); i += 2; continue }
					if (c == "\"") in_str = 0
					i++; continue
				}
				if (c == "\"") { in_str = 1; buf = buf c; i++; continue }
				if (c == "[") depth++
				if (c == "]") { depth--; if (depth == 0) break }
				buf = buf c; i++
			}
			s = buf
			while (match(s, /"([^"\\]|\\.)*"/)) {
				ent = substr(s, RSTART + 1, RLENGTH - 2)
				s = substr(s, RSTART + RLENGTH)
				gsub(/\\"/, "\"", ent)
				gsub(/\\\\/, "\\", ent)
				gsub(/\\\//, "/", ent)
				if (substr(ent, 1, 1) == "-") continue
				print ent
			}
			rest = substr(rest, start + i)
		}
	}
	' "$1"
}

matches_plugin() {
	lc=$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]' | sed -e 's/#.*$//' -e 's/\.git$//')
	case "$lc" in
		rune-hybrid-search|rune-hybrid-search@*|*/rune-hybrid-search|*\\rune-hybrid-search|*:rune-hybrid-search) return 0 ;;
	esac
	return 1
}

find_package_entry() {
	for config in "$HOME/.config/opencode/opencode.json" "$HOME/.config/opencode/opencode.jsonc"; do
		[ -f "$config" ] || continue
		entries=$(plugin_entries "$config")
		[ -n "$entries" ] || continue
		old_ifs=$IFS
		IFS='
'
		for entry in $entries; do
			IFS=$old_ifs
			if matches_plugin "$entry"; then
				printf '%s\n' "$config"
				return 0
			fi
			IFS='
'
		done
		IFS=$old_ifs
	done
	return 1
}

package_config=$(find_package_entry || true)
if [ -n "$package_config" ]; then
	echo "install.sh: Hybrid Search is installed as a package in $package_config. This zip/manual installer would add a second server copy with the same plugin id. Remove the package first with 'opencode plugin remove <target>', or keep the package install and do not run this installer." >&2
	exit 1
fi

target="$rune_plugins_dir/hybrid-search"
server_dir=${HYBRID_SEARCH_SERVER_DIR:-"$HOME/.config/opencode/plugins/hybrid-search"}

for dir in "$target" "$server_dir"; do
	if [ -L "$dir" ]; then
		echo "install.sh: $dir is a symlink (development setup). Update that checkout instead of overwriting it." >&2
		exit 1
	fi
done

# Compared with every symlink above them followed.
mkdir -p "$rune_plugins_dir" "$server_dir"
real_source=$(CDPATH= cd -P "$plugin_folder" && pwd -P)
real_plugins=$(CDPATH= cd -P "$rune_plugins_dir" && pwd -P)
for dir in "$real_plugins/hybrid-search" "$(CDPATH= cd -P "$server_dir" && pwd -P)"; do
	case "$dir/" in "$real_source"/*) overlap=1 ;; *) overlap=0 ;; esac
	case "$real_source/" in "$dir"/*) overlap=1 ;; esac
	if [ "$overlap" = 1 ]; then
		echo "install.sh: run the installer from a separate checkout or extracted zip." >&2
		exit 1
	fi
done

# Everything is copied before anything installed is touched; then it is only renames. The new and old folders wait
# beside the plugins folder, not in it, where Rune would load them.
work=$(mktemp -d "$(dirname "$real_plugins")/hybrid-search-install-XXXXXX")
server_files="index.ts core.js package.json"
installed=0
placed=0
placing_server=0
finish() {
	if [ "$installed" = 0 ]; then
		if [ -d "$work/old" ]; then
			rm -rf "$target"
			mv "$work/old" "$target" || { echo "install.sh: the previous version is in $work/old" >&2; exit 1; }
		elif [ "$placed" = 1 ]; then
			rm -rf "$target"
		fi
		if [ "$placing_server" = 1 ]; then
			for file in $server_files; do
				if [ -f "$work/server-old/$file" ]; then cp -p "$work/server-old/$file" "$server_dir/$file"; else rm -f "$server_dir/$file"; fi
			done
		fi
	fi
	for file in $server_files; do rm -f "$server_dir/$file.new-$$"; done
	rm -rf "$work"
}
trap finish EXIT
trap 'exit 1' HUP INT TERM
mkdir "$work/new" "$work/server-old"
cp -R "$plugin_folder/." "$work/new/"
for file in $server_files; do
	if [ -f "$server_dir/$file" ]; then cp -p "$server_dir/$file" "$work/server-old/$file"; fi
	cp "$plugin_folder/server/$file" "$server_dir/$file.new-$$"
done

# Replace, not merge, so files removed in a new version do not linger.
if [ -d "$target" ]; then mv "$target" "$work/old"; fi
mv "$work/new" "$target"
placed=1
placing_server=1
for file in $server_files; do mv -f "$server_dir/$file.new-$$" "$server_dir/$file"; done
installed=1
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
