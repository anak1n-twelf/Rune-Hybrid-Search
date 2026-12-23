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

// Each script fails as a whole: a step that goes wrong never reaches the next one, and exits non-zero.
// Exit codes with a meaning of their own: 2 empty key, 3 no python3, 4 secrets.json exists but is unusable.
const UNUSABLE = 4;

const WIN_START =
  "$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; $utf8 = New-Object Text.UTF8Encoding($false); " +
  "$dir = $env:HS_DIR; if (-not $dir) { $dir = $env:HYBRID_SEARCH_DIR }; " +
  "if (-not $dir) { $dir = Join-Path $env:USERPROFILE '.config\\opencode\\hybrid-search' }; ";

// Only the error's type is printed: a JSON error message quotes the file, and this one may hold keys.
// ".NET" errors caught here never print their message (it may quote a key); PowerShell reports failure by exit code.
const WIN_FAIL = "catch { [Console]::Error.WriteLine($_.Exception.GetType().FullName); exit 1 }; exit 0";

const POSIX_START = 'dir="${HS_DIR:-${HYBRID_SEARCH_DIR:-$HOME/.config/opencode/hybrid-search}}"; ';

const FILE_PARTS = { config: "config.json", last: "last.json", retry: "retry.json" };

// One process reads everything asked for. Each part is a "<<HS:name:state>>" line followed by its text;
// state is ok, missing, unreadable or invalid, so one bad file never hides the others.
function readScriptWin(parts) {
  let script =
    WIN_START +
    "function Emit($name, $state, $text) { [Console]::Out.Write('<<HS:' + $name + ':' + $state + '>>' + [char]10 + $text + [char]10) }; " +
    "function Load($file) { try { @('ok', [IO.File]::ReadAllText((Join-Path $dir $file))) } " +
    "catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] { @('missing', '') } catch { @('unreadable', '') } }; ";
  for (const part of parts) {
    script +=
      part === "keys"
        ? "$r = Load 'secrets.json'; $state = $r[0]; $data = $null; " +
          "if ($state -eq 'ok' -and $r[1].Trim()) { try { $data = ConvertFrom-Json $r[1] } catch { $state = 'invalid' }; " +
          "if ($state -eq 'ok' -and $data -isnot [Management.Automation.PSCustomObject]) { $state = 'invalid'; $data = $null } }; " +
          "$pairs = foreach ($name in " + model.KEYS.map((name) => "'" + name + "'").join(",") + ") { " +
          "$value = [Environment]::GetEnvironmentVariable($name); if (-not $value) { $value = [Environment]::GetEnvironmentVariable($name, 'User') }; " +
          "$status = 'none'; if ($value) { $status = 'env' } " +
          "elseif ($data -and $data.PSObject.Properties[$name] -and ([string]$data.PSObject.Properties[$name].Value -ne '')) { $status = 'file' }; " +
          "[string][char]34 + $name + [char]34 + ':' + [char]34 + $status + [char]34 }; " +
          "Emit 'keys' $state ('{' + ($pairs -join ',') + '}'); "
        : "$r = Load '" + FILE_PARTS[part] + "'; Emit '" + part + "' $r[0] $r[1]; ";
  }
  return script + "exit 0";
}

function readScriptPosix(parts) {
  const lines = [
    POSIX_START,
    "part() {",
    '  if [ ! -e "$dir/$2" ]; then printf \'<<HS:%s:missing>>\\n\' "$1";',
    '  elif text="$(cat "$dir/$2" 2>/dev/null)"; then printf \'<<HS:%s:ok>>\\n%s\\n\' "$1" "$text";',
    "  else printf '<<HS:%s:unreadable>>\\n' \"$1\"; fi",
    "}",
  ];
  for (const part of parts) {
    if (part !== "keys") {
      lines.push("part " + part + " " + FILE_PARTS[part]);
      continue;
    }
    lines.push(
      'file="$dir/secrets.json"; state=ok; out=""',
      'if [ ! -e "$file" ]; then state=missing; elif [ ! -r "$file" ]; then state=unreadable; fi',
      "for name in " + model.KEYS.join(" ") + "; do",
      '  if [ -n "$(printenv "$name" || true)" ]; then st=env;',
      '  elif [ "$state" = ok ] && grep -Eq "\\"$name\\"[[:space:]]*:[[:space:]]*\\"[^\\"]+\\"" "$file"; then st=file;',
      "  else st=none; fi",
      '  out="$out${out:+,}\\"$name\\":\\"$st\\""',
      "done",
      "printf '<<HS:keys:%s>>\\n{%s}\\n' \"$state\" \"$out\"",
    );
  }
  return lines.join("\n");
}

// Puts $tmp in the place of $target in one step. An existing file is swapped by the system, never deleted
// first; a reader or an antivirus may hold it for a moment.
const WIN_SWAP =
  "function Swap($tmp, $target) { for ($i = 0; ; $i++) { try { " +
  "if ([IO.File]::Exists($target)) { [IO.File]::Replace($tmp, $target, [NullString]::Value, $true) } else { [IO.File]::Move($tmp, $target) }; return " +
  "} catch { if ($i -ge 5) { throw }; Start-Sleep -Milliseconds 60 } } }; ";

// The JSON travels in HS_JSON. Every write has a temporary file of its own.
function writeScriptWin(file) {
  return (
    WIN_START + WIN_SWAP +
    "try { New-Item -ItemType Directory -Force -Path $dir | Out-Null; " +
    "$target = Join-Path $dir '" + file + "'; $tmp = Join-Path $dir ('" + file + ".tmp-' + [Guid]::NewGuid().ToString('N')); " +
    "try { [IO.File]::WriteAllText($tmp, $env:HS_JSON, $utf8); Swap $tmp $target } " +
    "catch { Remove-Item -Force -LiteralPath $tmp -ErrorAction SilentlyContinue; throw } } " + WIN_FAIL
  );
}

function writeScriptPosix(file) {
  return (
    POSIX_START + 'mkdir -p "$dir" || exit 1; tmp="$dir/' + file + '.tmp-$$"; ' +
    'if printf \'%s\' "$HS_JSON" > "$tmp" && mv -f "$tmp" "$dir/' + file + '"; then exit 0; fi; rm -f "$tmp"; exit 1'
  );
}

// The key value arrives only on stdin; the key name only in HS_NAME. A secrets.json that exists but cannot be
// read or parsed stops the change: replacing it would lose the other keys. The temporary file is restricted to
// the current user while it is still empty, so no key is ever written under the folder's permissions.
function secretsScriptWin(save) {
  return (
    WIN_START + WIN_SWAP +
    "function Protect($path) { $owner = [Security.Principal.WindowsIdentity]::GetCurrent().User; $acl = [IO.File]::GetAccessControl($path); $acl.SetAccessRuleProtection($true, $false); foreach ($old in @($acl.Access)) { [void]$acl.RemoveAccessRuleSpecific($old) }; $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($owner, [System.Security.AccessControl.FileSystemRights]::FullControl, [System.Security.AccessControl.AccessControlType]::Allow); $acl.AddAccessRule($rule); [IO.File]::SetAccessControl($path, $acl) }; " +
    "try { " +
    (save ? "$value = [Console]::In.ReadToEnd().Trim(); if (-not $value) { exit 2 }; " : "") +
    "$name = $env:HS_NAME; $target = Join-Path $dir 'secrets.json'; $text = ''; $data = New-Object PSObject; " +
    "try { $text = [IO.File]::ReadAllText($target) } catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] { } catch { exit " + UNUSABLE + " }; " +
    "if ($text.Trim()) { try { $data = ConvertFrom-Json $text } catch { exit " + UNUSABLE + " }; " +
    "if ($data -isnot [Management.Automation.PSCustomObject]) { exit " + UNUSABLE + " } }; " +
    "$prop = $data.PSObject.Properties[$name]; " +
    (save
      ? "if ($prop) { $prop.Value = $value } else { $data | Add-Member -NotePropertyName $name -NotePropertyValue $value }; "
      : "if (-not $prop) { exit 0 }; $data.PSObject.Properties.Remove($name); ") +
    "$json = $data | ConvertTo-Json -Compress -Depth 20; " +
    "$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value; " +
    "New-Item -ItemType Directory -Force -Path $dir | Out-Null; " +
    "$tmp = Join-Path $dir ('secrets.json.tmp-' + [Guid]::NewGuid().ToString('N')); " +
    "try { [IO.File]::Open($tmp, [IO.FileMode]::CreateNew).Close(); Protect $tmp; [IO.File]::WriteAllText($tmp, $json, $utf8); " +
    // Replace keeps the permissions of the file it replaces, so an old loose one is tightened first.
    "if ([IO.File]::Exists($target)) { Protect $target }; Swap $tmp $target } " +
    "catch { Remove-Item -Force -LiteralPath $tmp -ErrorAction SilentlyContinue; throw }; " +
    // Up to 0.3.0 a failed save could leave this one behind, keys included.
    "Remove-Item -Force -LiteralPath ($target + '.tmp') -ErrorAction SilentlyContinue } " + WIN_FAIL
  );
}

const SECRETS_PY = [
  "import json, os, sys",
  "target, op = sys.argv[1], sys.argv[2]",
  'name = os.environ.get("HS_NAME", "")',
  "value = sys.stdin.read().strip() if op == \"save\" else None",
  'if value == "": sys.exit(2)',
  "data = {}",
  "try:",
  '    with open(target, encoding="utf-8-sig") as f: text = f.read()',
  "    if text.strip(): data = json.loads(text)",
  "except FileNotFoundError: pass",
  "except Exception: sys.exit(" + UNUSABLE + ")",
  "if not isinstance(data, dict): sys.exit(" + UNUSABLE + ")",
  "if value is None:",
  "    if name not in data: sys.exit(0)",
  "    del data[name]",
  "else: data[name] = value",
  'tmp = target + ".tmp-" + str(os.getpid())',
  "try:",
  "    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)",
  '    with os.fdopen(fd, "w", encoding="utf-8") as f: f.write(json.dumps(data))',
  "    os.replace(tmp, target)",
  "except Exception:",
  "    try: os.unlink(tmp)",
  "    except OSError: pass",
  "    sys.exit(1)",
].join("\n");

// stdin (the key value) passes straight through to python; it never touches argv, env or a temp file.
function secretsScriptPosix(save) {
  return [
    POSIX_START + 'umask 077; target="$dir/secrets.json"',
    save ? 'mkdir -p "$dir" || exit 1' : 'if [ ! -e "$target" ]; then exit 0; fi',
    "if ! command -v python3 >/dev/null 2>&1; then exit 3; fi",
    "python3 -c '" + SECRETS_PY + "' \"$target\" " + (save ? "save" : "delete") + " || exit $?",
    // Up to 0.3.0 a failed save could leave this one behind, keys included.
    'rm -f "$target.tmp"',
  ].join("\n");
}

function failure(text, reason) {
  const error = new Error(text);
  error.reason = reason;
  return error;
}

function parseObject(text) {
  try {
    const parsed = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch (err) {
    return null;
  }
}

function parseParts(stdout) {
  const out = {};
  let current = null;
  for (const line of String(stdout || "").split("\n")) {
    const marker = line.trim();
    if (marker.startsWith("<<HS:") && marker.endsWith(">>")) {
      const fields = marker.slice(5, -2).split(":");
      current = { state: fields[1], text: "" };
      out[fields[0]] = current;
    } else if (current) {
      current.text += line + "\n";
    }
  }
  return out;
}

// { state, value }: value only when state is "ok". An empty file holds nothing to protect, so it counts as missing.
function objectPart(part) {
  if (!part) {
    return { state: "unreadable", value: null };
  }
  if (part.state !== "ok") {
    return { state: part.state, value: null };
  }
  if (part.text.trim() === "") {
    return { state: "missing", value: null };
  }
  const value = parseObject(part.text);
  return { state: value ? "ok" : "invalid", value: value };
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
    if (output && (output.ok === false || (typeof output.code === "number" && output.code !== 0))) {
      throw failure(shortError(output), output.code === UNUSABLE ? "secrets" : "process");
    }
    return output || {};
  }

  function shortError(output) {
    const text = String((output && (output.stderr || output.error)) || "").trim().slice(0, 300);
    const code = output && output.code !== undefined && output.code !== null ? output.code : "?";
    return text !== "" ? "process failed (" + code + "): " + text : "process failed (" + code + ")";
  }

  async function readParts(parts) {
    const output = await run(readScriptWin(parts), readScriptPosix(parts), {});
    return parseParts(output.stdout);
  }

  function configPart(part) {
    const read = objectPart(part);
    const usable = read.state === "ok" || read.state === "missing";
    return { state: read.state, value: usable ? model.normalizeConfig(read.value) : null };
  }

  function keysPart(part) {
    const parsed = (part && parseObject(part.text)) || {};
    const out = {};
    for (const name of model.KEYS) {
      const status = parsed[name];
      out[name] = status === "env" || status === "file" ? status : "none";
    }
    return out;
  }

  // Everything the settings page shows, from a single process. config, last and retry come as { state, value };
  // state is "ok", "missing", "invalid" or "unreadable".
  async function readAll() {
    const parts = await readParts(["config", "last", "retry", "keys"]);
    return {
      config: configPart(parts.config),
      last: objectPart(parts.last),
      retry: objectPart(parts.retry),
      keys: keysPart(parts.keys),
      secretsState: parts.keys ? parts.keys.state : "unreadable",
    };
  }

  // Defaults only when there is no config.json: a file that cannot be used is an error, never "no settings".
  async function readConfig() {
    const read = configPart((await readParts(["config"])).config);
    if (!read.value) {
      throw failure("config.json is " + read.state, read.state);
    }
    return read.value;
  }

  async function writeConfig(cfg) {
    const normalized = model.normalizeConfig(cfg);
    await run(writeScriptWin("config.json"), writeScriptPosix("config.json"), {
      env: { HS_JSON: JSON.stringify(normalized) },
    });
    return normalized;
  }

  // Provider id -> when "Retry now" was pressed. The server ignores the pauses recorded before that.
  async function writeRetry(providers) {
    await run(writeScriptWin("retry.json"), writeScriptPosix("retry.json"), {
      env: { HS_JSON: JSON.stringify({ version: 1, providers: providers }) },
    });
    return true;
  }

  async function readLast() {
    return objectPart((await readParts(["last"])).last).value;
  }

  async function keyStatus() {
    return keysPart((await readParts(["keys"])).keys);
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
    await run(secretsScriptWin(true), secretsScriptPosix(true), {
      env: { HS_NAME: name },
      stdin: clean,
    });
    return true;
  }

  async function deleteKey(name) {
    checkName(name);
    await run(secretsScriptWin(false), secretsScriptPosix(false), {
      env: { HS_NAME: name },
    });
    return true;
  }

  return {
    readAll: readAll,
    writeRetry: writeRetry,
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
