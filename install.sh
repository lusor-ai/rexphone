#!/bin/bash
set -euo pipefail

resolve_abs() {
  local raw="$1"
  [ -n "$raw" ] || return 0
  local base
  base="$(pwd -P)"
  if command -v node >/dev/null 2>&1; then
    node -e 'const path = require("node:path"); process.stdout.write(path.resolve(process.argv[1], process.argv[2]));' -- "$base" "$raw"
    return 0
  fi
  case "$raw" in
    /*) printf '%s' "$raw" ;;
    .) printf '%s' "$base" ;;
    ./*) printf '%s/%s' "$base" "${raw#./}" ;;
    *) printf '%s/%s' "$base" "$raw" ;;
  esac
}

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
config_file="${REX_CONFIG:-${XDG_CONFIG_HOME:-$HOME/.config}/rex/init.lua}"
config_dir="$(dirname "$config_file")"
appdir="$(resolve_abs "${APPDIR:-$HOME/Applications}")"
prefix="$(resolve_abs "${PREFIX:-$HOME/.local}")"
bindir="$prefix/bin"
skilldir="$(resolve_abs "${SKILLDIR:-$HOME/.agents/skills}")"
home_dir="${REXPHONE_HOME:-$HOME/.rexphone}"

fail() { echo "rexphone: $*" >&2; exit 1; }

[ "$(uname -s)" = "Darwin" ] || fail "rexphone runs on macOS only."
major="$(sw_vers -productVersion | cut -d. -f1)"
[ "$major" -ge 14 ] || fail "rexphone requires macOS 14 or later. Found $(sw_vers -productVersion)."
xcode-select -p >/dev/null 2>&1 && xcrun --find swiftc >/dev/null 2>&1 ||
  fail "rexphone requires Xcode Command Line Tools. Run: xcode-select --install"

command -v node >/dev/null 2>&1 || fail "rexphone requires Node 22 or later."
node_major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
[ "$node_major" -ge 22 ] || fail "rexphone requires Node 22 or later. Found $(node -v)."

command -v jq >/dev/null 2>&1 || fail "rexphone requires jq. Install with: brew install jq"

find_rex() {
  if [ -n "${REX_BIN_DIR:-}" ] && [ -x "$REX_BIN_DIR/rex" ]; then echo "$REX_BIN_DIR/rex"; return; fi
  if [ -n "${REX_BIN:-}" ] && [ -x "$REX_BIN" ]; then echo "$REX_BIN"; return; fi
  if command -v rex >/dev/null 2>&1; then command -v rex; return; fi
  local candidate
  for candidate in \
    "/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex" \
    "$HOME/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex" \
    "/Applications/Rex Beta.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex" \
    "/opt/homebrew/bin/rex" "/usr/local/bin/rex" "$HOME/.local/bin/rex"; do
    [ -x "$candidate" ] && { echo "$candidate"; return; }
  done
}

rex_bin="$(find_rex)"
[ -n "$rex_bin" ] || fail "rexphone requires Rex: https://www.superlogical.com/rex"
"$rex_bin" version >/dev/null 2>&1 || fail "$rex_bin did not run cleanly. Check your Rex install."

echo "Building RexPhone.app..."
APPDIR="$appdir" PREFIX="$prefix" make -C "$here" install >/dev/null

skill_src="$appdir/RexPhone.app/Contents/Resources/skills/rexphone"
skill_dst="$skilldir/rexphone"
skill_installed=0
mkdir -p -- "$skilldir"
if [ -L "$skill_dst" ] || [ ! -e "$skill_dst" ]; then
  ln -sfn -- "$skill_src" "$skill_dst"
  skill_installed=1
else
  echo "Warning: $skill_dst already exists and is not a symlink; leaving it untouched." >&2
fi

mkdir -p "$home_dir"
chmod 700 "$home_dir"
cfg="$home_dir/config.json"
if [ -f "$cfg" ] && jq -e 'type == "object"' "$cfg" >/dev/null 2>&1; then
  tmp="$(mktemp)"
  jq --arg b "$rex_bin" '.rex_bin = $b' "$cfg" > "$tmp" && mv "$tmp" "$cfg"
elif [ -f "$cfg" ]; then
  echo "Warning: $cfg is not valid JSON. Fix it and run ./install.sh again." >&2
else
  jq -n --arg b "$rex_bin" '{rex_bin: $b}' > "$cfg"
fi

node -e '
  const crypto = require("node:crypto");
  const fs = require("node:fs");
  const path = require("node:path");
  const [homeDir, cwd, appdir, prefix, skilldir] = process.argv.slice(1);
  const tmp = path.join(homeDir, `.install.json.${process.pid}.${crypto.randomBytes(6).toString("hex")}`);
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, cwd, appdir, prefix, skilldir }, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, path.join(homeDir, "install.json"));
' -- "$home_dir" "$(pwd -P)" "$appdir" "$prefix" "$skilldir"

mkdir -p "$config_dir/rexphone"
node -e '
  const fs = require("node:fs");
  const [srcPath, dstPath, appdir] = process.argv.slice(1);
  const luaQuoted = "\"" + appdir.replace(/[\\"\x00-\x1f\x7f]/g, (ch) => {
    if (ch === "\\") return "\\\\";
    if (ch === "\"") return "\\\"";
    if (ch === "\n") return "\\n";
    if (ch === "\r") return "\\r";
    if (ch === "\t") return "\\t";
    return "\\" + String(ch.charCodeAt(0)).padStart(3, "0");
  }) + "\"";
  const src = fs.readFileSync(srcPath, "utf8");
  const placeholder = "local APPDIR = \"@APPDIR@\"";
  if (!src.includes(placeholder)) throw new Error("missing @APPDIR@ placeholder");
  fs.writeFileSync(dstPath, src.replace(placeholder, () => `local APPDIR = ${luaQuoted}`));
' -- "$here/lua/rexphone.lua" "$config_dir/rexphone/init.lua" "$appdir"

line='require("rexphone").setup{}'
if ! grep -Eqs "require[[:space:]]*\(?[\"']rexphone[\"']" "$config_file" 2>/dev/null; then
  mkdir -p "$config_dir"
  [ -f "$config_file" ] && cp "$config_file" "$config_file.before-rexphone"
  printf '\n%s\n' "$line" >> "$config_file"
  if "$rex_bin" config check "$config_file" >/dev/null 2>&1 || ! "$rex_bin" config check --help >/dev/null 2>&1; then
    echo "Added $line to $config_file"
  else
    if [ -f "$config_file.before-rexphone" ]; then
      cp "$config_file.before-rexphone" "$config_file"
    else
      rm -f "$config_file"
    fi
    fail "Adding $line made $config_file invalid, so the previous file was restored."
  fi
fi

if ! "$rex_bin" config reload >/dev/null 2>&1; then
  echo 'Warning: rex config reload failed; run "rex config reload" manually.' >&2
fi

echo
"$bindir/rexphone" doctor || true
case ":$PATH:" in
  *":$bindir:"*) ;;
  *)
    echo
    echo "$bindir is not on your PATH. Add it with:"
    echo "  echo 'export PATH=\"$bindir:\$PATH\"' >> ~/.zprofile && export PATH=\"$bindir:\$PATH\""
    ;;
esac
echo
if [ "$skill_installed" = 1 ]; then
  echo "Installed agent skill at $skill_dst"
fi
echo "Installed RexPhone. Open Rex's Command Palette (Shift-Cmd-P by default) and choose 'Open Phone Pane', or run: rexphone devices"
