"use strict";

// File I/O for Hybrid Search through the host Process service.
// Usage: const files = require("./lib/files").create(ctx);
//
// The shared directory defaults to the HYBRID_SEARCH_DIR environment variable
// when the script environment has one, else to
// $env:USERPROFILE\.config\opencode\hybrid-search (POSIX: ~/.config/opencode/hybrid-search).
// Paths and data always travel by env (HS_DIR, HS_JSON, HS_NAME) or stdin,
// never interpolated into the command text. Secrets are only ever passed on
// stdin, and keyStatus only ever receives "env" | "file" | "none" per key,
// never a key value.

const model = require("./model");

const WIN_DIR =
  "$dir = $env:HS_DIR; if (-not $dir) { $dir = $env:HYBRID_SEARCH_DIR }; " +
  "if (-not $dir) { $dir = Join-Path $env:USERPROFILE '.config\\opencode\\hybrid-search' }; " +
  "New-Item -ItemType Directory -Force -Path $dir | Out-Null; $utf8 = New-Object Text.UTF8Encoding($false); ";

const POSIX_DIR =
  'dir="${HS_DIR:-${HYBRID_SEARCH_DIR:-$HOME/.config/opencode/hybrid-search}}"; mkdir -p "$dir"; ';

const READ_CONFIG_WIN = WIN_DIR + "$p = Join-Path $dir 'config.json'; if (Test-Path -LiteralPath $p) { [IO.File]::ReadAllText($p) }";
const READ_CONFIG_POSIX = POSIX_DIR + 'p="$dir/config.json"; if [ -f "$p" ]; then cat "$p"; fi';

const READ_LAST_WIN = WIN_DIR + "$p = Join-Path $dir 'last.json'; if (Test-Path -LiteralPath $p) { [IO.File]::ReadAllText($p) }";
const READ_LAST_POSIX = POSIX_DIR + 'p="$dir/last.json"; if [ -f "$p" ]; then cat "$p"; fi';

const WRITE_CONFIG_WIN =
  WIN_DIR +
  "$tmp = Join-Path $dir 'config.json.tmp'; $target = Join-Path $dir 'config.json'; " +
  "[IO.File]::WriteAllText($tmp, $env:HS_JSON, $utf8); " +
  "Move-Item -Force -LiteralPath $tmp -Destination $target";
const WRITE_CONFIG_POSIX =
  POSIX_DIR +
  'tmp="$dir/config.json.tmp"; printf \'%s\' "$HS_JSON" > "$tmp" && mv -f "$tmp" "$dir/config.json"';

const KEY_STATUS_WIN =
  WIN_DIR +
  "$names = @('BRAVE_SEARCH_API_KEY','FIRECRAWL_API_KEY','JINA_API_KEY','TINYFISH_API_KEY','TAVILY_API_KEY'); " +
  "$result = @{}; $file = Join-Path $dir 'secrets.json'; $data = $null; " +
  "if (Test-Path -LiteralPath $file) { try { $data = Get-Content -Raw -LiteralPath $file | ConvertFrom-Json } catch { $data = $null } }; " +
  "foreach ($name in $names) { $envVal = [Environment]::GetEnvironmentVariable($name); if (-not $envVal) { $envVal = [Environment]::GetEnvironmentVariable($name, 'User') }; " +
  "if ($envVal) { $result[$name] = 'env' } " +
  "elseif ($data -and $data.PSObject.Properties[$name] -and ([string]$data.PSObject.Properties[$name].Value -ne '')) { $result[$name] = 'file' } " +
  "else { $result[$name] = 'none' } }; $result | ConvertTo-Json -Compress";

const KEY_STATUS_POSIX = [
  POSIX_DIR,
  'file="$dir/secrets.json"; out="{"; first=1;',
  'for name in BRAVE_SEARCH_API_KEY FIRECRAWL_API_KEY JINA_API_KEY TINYFISH_API_KEY TAVILY_API_KEY; do',
  'val="$(printenv "$name" || true)";',
  'if [ -n "$val" ]; then st=env;',
  'elif [ -f "$file" ] && grep -Eq "\\"$name\\"[[:space:]]*:[[:space:]]*\\"[^\\"]+\\"" "$file"; then st=file;',
  "else st=none; fi",
  'if [ "$first" = 1 ]; then first=0; else out="$out,"; fi',
  'out="$out\\"$name\\":\\"$st\\"";',
  "done;",
  "printf '%s}' \"$out\"",
].join("\n");

// The key value arrives only on stdin; the key name only in HS_NAME.
const SAVE_KEY_WIN =
  WIN_DIR +
  "$target = Join-Path $dir 'secrets.json'; $tmp = Join-Path $dir 'secrets.json.tmp'; " +
  "$value = [Console]::In.ReadToEnd().Trim(); if (-not $value) { exit 2 }; $name = $env:HS_NAME; " +
  "$data = New-Object PSObject; " +
  "if (Test-Path -LiteralPath $target) { try { $data = Get-Content -Raw -LiteralPath $target | ConvertFrom-Json } catch { $data = New-Object PSObject } }; " +
  "$prop = $data.PSObject.Properties[$name]; " +
  "if ($prop) { $prop.Value = $value } else { $data | Add-Member -NotePropertyName $name -NotePropertyValue $value }; " +
  "$json = $data | ConvertTo-Json -Compress; " +
  "[IO.File]::WriteAllText($tmp, $json, $utf8); " +
  "Move-Item -Force -LiteralPath $tmp -Destination $target; " +
  "& icacls.exe $target /inheritance:r /grant:r \"$($env:USERNAME):F\" | Out-Null";

const SAVE_KEY_POSIX = [
  POSIX_DIR,
  'umask 077; target="$dir/secrets.json"; tmp="$dir/secrets.json.tmp";',
  'if ! command -v python3 >/dev/null 2>&1; then exit 3; fi;',
  // stdin (the key value) passes straight through to python; it never touches argv, env or a temp file.
  'HS_NAME="$HS_NAME" python3 -c \'import json, os, sys\ntarget, tmp = sys.argv[1], sys.argv[2]\nvalue = sys.stdin.read().strip()\nif not value: sys.exit(2)\ntry:\n    data = json.load(open(target, encoding="utf-8"))\n    data = data if isinstance(data, dict) else {}\nexcept Exception:\n    data = {}\ndata[os.environ.get("HS_NAME", "")] = value\nopen(tmp, "w", encoding="utf-8").write(json.dumps(data))\n\' "$target" "$tmp" || exit $?;',
  'mv -f "$tmp" "$target"; chmod 600 "$target"',
].join("\n");

const DELETE_KEY_WIN =
  WIN_DIR +
  "$target = Join-Path $dir 'secrets.json'; $tmp = Join-Path $dir 'secrets.json.tmp'; " +
  "if (-not (Test-Path -LiteralPath $target)) { exit 0 }; $name = $env:HS_NAME; " +
  "try { $data = Get-Content -Raw -LiteralPath $target | ConvertFrom-Json } catch { exit 0 }; " +
  "if ($data.PSObject.Properties[$name]) { $data.PSObject.Properties.Remove($name) }; " +
  "$json = $data | ConvertTo-Json -Compress; " +
  "[IO.File]::WriteAllText($tmp, $json, $utf8); " +
  "Move-Item -Force -LiteralPath $tmp -Destination $target; " +
  "& icacls.exe $target /inheritance:r /grant:r \"$($env:USERNAME):F\" | Out-Null";

const DELETE_KEY_POSIX = [
  POSIX_DIR,
  'umask 077; target="$dir/secrets.json"; tmp="$dir/secrets.json.tmp";',
  'if [ ! -f "$target" ]; then exit 0; fi;',
  'if ! command -v python3 >/dev/null 2>&1; then exit 3; fi;',
  'HS_NAME="$HS_NAME" python3 - "$target" "$tmp" <<\'HS_PY\'',
  "import json, os, sys",
  "target, tmp = sys.argv[1], sys.argv[2]",
  "name = os.environ.get('HS_NAME', '')",
  "try:",
  "    data = json.load(open(target, encoding='utf-8'))",
  "    if not isinstance(data, dict): data = {}",
  "except Exception:",
  "    data = {}",
  "data.pop(name, None)",
  "open(tmp, 'w', encoding='utf-8').write(json.dumps(data))",
  "HS_PY",
  'mv -f "$tmp" "$target"; chmod 600 "$target"',
].join("\n");

function firstJsonObject(text) {
  const raw = typeof text === "string" ? text.trim() : "";
  if (raw === "") {
    return null;
  }
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch (err) {
    const start = raw.indexOf("{");
    const end = raw.lastIndexOf("}");
    if (start === -1 || end <= start) {
      return null;
    }
    try {
      const parsed = JSON.parse(raw.slice(start, end + 1));
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch (err2) {
      return null;
    }
  }
}

function create(deps) {
  const given = deps && typeof deps === "object" ? deps : {};
  // deps may be a Rune ctx ({GetService}), a Process service ({RunAsync}),
  // or {process, platform, dir, ctx}.
  const ctx = given.ctx && typeof given.ctx === "object" ? given.ctx : given;

  function processService() {
    if (given.process && typeof given.process.RunAsync === "function") {
      return given.process;
    }
    if (given.Process && typeof given.Process.RunAsync === "function") {
      return given.Process;
    }
    if (typeof given.RunAsync === "function") {
      return given;
    }
    if (ctx && typeof ctx.GetService === "function") {
      const service = ctx.GetService("Process");
      if (service && typeof service.RunAsync === "function") {
        return service;
      }
    }
    throw new Error("the Process service is unavailable, so files cannot be read or written");
  }

  function platformName() {
    if (typeof given.platform === "string" && given.platform !== "") {
      return given.platform;
    }
    if (ctx && typeof ctx.platform === "string" && ctx.platform !== "") {
      return ctx.platform;
    }
    if (ctx && typeof ctx.Platform === "string" && ctx.Platform !== "") {
      return ctx.Platform;
    }
    if (typeof process !== "undefined" && process && typeof process.platform === "string") {
      return process.platform;
    }
    try {
      const app = ctx && typeof ctx.GetService === "function" ? ctx.GetService("App") : null;
      if (app && typeof app.Platform === "string" && app.Platform !== "") {
        return app.Platform;
      }
    } catch (err) {
      // No App service: fall through to the Windows default below.
    }
    return "win32";
  }

  function isWindows() {
    const p = String(platformName()).toLowerCase();
    return p === "win32" || p === "windows" || p.indexOf("win") === 0;
  }

  function dir() {
    if (typeof given.dir === "string" && given.dir !== "") {
      return given.dir;
    }
    if (typeof given.HS_DIR === "string" && given.HS_DIR !== "") {
      return given.HS_DIR;
    }
    if (
      typeof process !== "undefined" &&
      process &&
      process.env &&
      typeof process.env.HYBRID_SEARCH_DIR === "string" &&
      process.env.HYBRID_SEARCH_DIR !== ""
    ) {
      return process.env.HYBRID_SEARCH_DIR;
    }
    // Empty: the script itself falls back to HYBRID_SEARCH_DIR, then to
    // $env:USERPROFILE\.config\opencode\hybrid-search (POSIX: $HOME/...).
    return "";
  }

  function env(extra) {
    const out = { HS_DIR: dir() };
    if (extra) {
      for (const key of Object.keys(extra)) {
        out[key] = extra[key];
      }
    }
    return out;
  }

  async function run(winScript, posixScript, options) {
    const opts = options || {};
    const service = processService();
    const request = isWindows()
      ? {
          program: "powershell.exe",
          args: ["-NoProfile", "-NonInteractive", "-Command", winScript],
          env: env(opts.env),
          timeout: 20,
        }
      : {
          program: "sh",
          args: ["-c", posixScript],
          env: env(opts.env),
          timeout: 20,
        };
    if (typeof opts.stdin === "string") {
      request.stdin = opts.stdin;
    }
    const output = await service.RunAsync(request);
    if (output && output.ok === false) {
      throw new Error(shortError(output));
    }
    if (output && typeof output.code === "number" && output.code !== 0) {
      throw new Error(shortError(output));
    }
    return output || {};
  }

  function shortError(output) {
    const text = String((output && (output.stderr || output.error)) || "").trim().slice(0, 300);
    const code = output && output.code !== undefined && output.code !== null ? output.code : "?";
    return text !== "" ? "process failed (" + code + "): " + text : "process failed (" + code + ")";
  }

  async function readConfig() {
    const output = await run(READ_CONFIG_WIN, READ_CONFIG_POSIX, {});
    return model.normalizeConfig(firstJsonObject(output.stdout));
  }

  async function writeConfig(cfg) {
    const normalized = model.normalizeConfig(cfg);
    await run(WRITE_CONFIG_WIN, WRITE_CONFIG_POSIX, {
      env: { HS_JSON: JSON.stringify(normalized) },
    });
    return normalized;
  }

  async function readLast() {
    const output = await run(READ_LAST_WIN, READ_LAST_POSIX, {});
    return firstJsonObject(output.stdout);
  }

  async function keyStatus() {
    const output = await run(KEY_STATUS_WIN, KEY_STATUS_POSIX, {});
    const parsed = firstJsonObject(output.stdout) || {};
    const out = {};
    for (const name of model.KEYS) {
      const status = parsed[name];
      out[name] = status === "env" || status === "file" ? status : "none";
    }
    return out;
  }

  function checkName(name) {
    if (!model.isKnownKey(name)) {
      throw new Error("unknown key name; expected one of " + model.KEYS.join(", "));
    }
    return name;
  }

  async function saveKey(name, value) {
    checkName(name);
    const clean = typeof value === "string" ? value.trim() : "";
    if (clean === "") {
      throw new Error("the key value is empty; nothing was saved");
    }
    // The value travels only on stdin: never in args, never in env.
    await run(SAVE_KEY_WIN, SAVE_KEY_POSIX, {
      env: { HS_NAME: name },
      stdin: clean,
    });
    return true;
  }

  async function deleteKey(name) {
    checkName(name);
    await run(DELETE_KEY_WIN, DELETE_KEY_POSIX, {
      env: { HS_NAME: name },
    });
    return true;
  }

  return {
    readConfig: readConfig,
    writeConfig: writeConfig,
    readLast: readLast,
    keyStatus: keyStatus,
    saveKey: saveKey,
    deleteKey: deleteKey,
    isWindows: isWindows,
    dir: dir,
  };
}

// Flexible standalone helpers: readConfig(ctxOrProcess), saveKey(ctx, name, value),
// saveKey(name, value), deleteKey(name), keyStatus(ctxOrProcess), and so on.
function asFiles(arg) {
  if (arg && typeof arg.readConfig === "function" && typeof arg.writeConfig === "function") {
    return arg;
  }
  return create(arg || {});
}

async function readConfig(arg) {
  return asFiles(arg).readConfig();
}

async function writeConfig(a, b) {
  if (arguments.length < 2) {
    return create({}).writeConfig(a);
  }
  return asFiles(a).writeConfig(b);
}

async function readLast(arg) {
  return asFiles(arg).readLast();
}

async function keyStatus(arg) {
  return asFiles(arg).keyStatus();
}

async function saveKey(a, b, c) {
  if (arguments.length >= 3) {
    return asFiles(a).saveKey(b, c);
  }
  return create({}).saveKey(a, b);
}

async function deleteKey(a, b) {
  if (arguments.length >= 2) {
    return asFiles(a).deleteKey(b);
  }
  return create({}).deleteKey(a);
}

module.exports = {
  create: create,
  readConfig: readConfig,
  writeConfig: writeConfig,
  readLast: readLast,
  keyStatus: keyStatus,
  saveKey: saveKey,
  deleteKey: deleteKey,
};
