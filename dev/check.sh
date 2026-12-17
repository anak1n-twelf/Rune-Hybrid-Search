#!/bin/sh
# Dependency-free POSIX check for the Hybrid Search plugin: run the node tests and verify the manifest and the
# plugin files. It never launches Rune and touches no Rune or OpenCode data.
#
#   sh dev/check.sh                  # check the local hybrid-search/ folder
#   sh dev/check.sh path/to/hybrid-search  # check a different plugin folder
set -eu

script_dir=$(CDPATH= cd "$(dirname "$0")" && pwd)
repo_dir=$(dirname "$script_dir")
plugin_dir=${1:-"$repo_dir/hybrid-search"}

if [ ! -f "$plugin_dir/plugin.toml" ]; then
	echo "dev/check.sh: no plugin.toml under $plugin_dir" >&2
	exit 1
fi

fail() {
	echo "dev/check.sh: $*" >&2
	exit 1
}

require() {
	grep -F "$2" "$1" >/dev/null || fail "$1 is missing: $2"
}

# 1. Behavioural tests: server/model tests under node --test, then the UI checks with their own runner.
#    Both mock the network and host services and point HYBRID_SEARCH_DIR at a folder they create.
node --test "$plugin_dir"/test/*.test.js
node "$plugin_dir/test/ui.test.js"

# 2. Manifest: this plugin, this version, this contract.
require "$plugin_dir/plugin.toml" 'id = "hybrid-search"'
require "$plugin_dir/plugin.toml" 'version = "0.2.1"'
require "$plugin_dir/plugin.toml" 'contract = "1.13"'

# 3. The pieces the installers and the host look for are present.
for file in init.js lib/model.js lib/files.js lib/settings.js locales/en.json locales/es.json server/index.ts server/core.js server/package.json tools/install.ps1 tools/install.sh; do
	[ -f "$plugin_dir/$file" ] || fail "missing $plugin_dir/$file"
done

# 4. The wiring that makes the two halves work: the page is registered, the server registers
#    the hybrid router (as default) and brave, and the shared-folder contract is in both halves.
require "$plugin_dir/init.js" 'id: "hybrid-search"'
require "$plugin_dir/init.js" 'AddSettingsPage'
require "$plugin_dir/server/index.ts" 'id: "hybrid"'
require "$plugin_dir/server/index.ts" 'id: "brave"'
require "$plugin_dir/server/index.ts" 'default.set("hybrid")'
require "$plugin_dir/server/core.js" 'HYBRID_SEARCH_DIR'
require "$plugin_dir/lib/files.js" 'HYBRID_SEARCH_DIR'
require "$plugin_dir/lib/model.js" 'BRAVE_SEARCH_API_KEY'

# 5. Both locales carry the same keys (mirrors the parity check in the UI tests).
node -e 'const en=require(process.argv[1]+"/locales/en.json"),es=require(process.argv[1]+"/locales/es.json");const a=Object.keys(en).sort(),b=Object.keys(es).sort();if(JSON.stringify(a)!==JSON.stringify(b)){console.error("dev/check.sh: locales/en.json and locales/es.json differ");process.exit(1)}' "$plugin_dir"

echo "dev/check.sh: OK ($plugin_dir)"
