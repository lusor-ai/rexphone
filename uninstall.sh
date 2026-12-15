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
home_dir="${REXPHONE_HOME:-$HOME/.rexphone}"
clear_manifest=0
remove_skill=""

if command -v node >/dev/null 2>&1; then
  resolve_tmp="$(mktemp)"
  if ! node -e '
    const fs = require("node:fs");
    const path = require("node:path");

    const [outFile, cwdNow, userHome, homeDir, rawAppdir, rawPrefix, rawSkilldir] = process.argv.slice(1);
    const myUid = typeof process.getuid === "function" ? process.getuid() : null;
    const fail = (msg) => { process.stderr.write(`rexphone: ${msg}\n`); process.exit(1); };
    const isSafeAbs = (p) => typeof p === "string" && p.startsWith("/") && p !== "/" && !p.includes("\0") && path.resolve(p) === p;
    const lstat = (p) => { try { return fs.lstatSync(p); } catch { return null; } };
    const isFile = (p) => { const s = lstat(p); return Boolean(s && s.isFile() && !s.isSymbolicLink()); };
    const isDir = (p) => { const s = lstat(p); return Boolean(s && s.isDirectory() && !s.isSymbolicLink()); };
    const canon = (p) => {
      let cur = path.resolve(p);
      const tail = [];
      for (;;) {
        try { return path.join(fs.realpathSync(cur), ...tail.reverse()); }
        catch {
          const parent = path.dirname(cur);
          if (parent === cur) return path.resolve(p);
          tail.push(path.basename(cur));
          cur = parent;
        }
      }
    };
    const samePath = (a, b) => a === b || canon(a) === canon(b);
    const stat = (p) => { try { return fs.statSync(p, { bigint: true }); } catch { return null; } };
    const hasDotDot = (raw) => raw.split("/").includes("..");
    const isRexPhoneApp = (dir) => {
      const contents = path.join(dir, "RexPhone.app", "Contents");
      if (!isDir(path.join(dir, "RexPhone.app")) || !isDir(contents)) return false;
      const plist = path.join(contents, "Info.plist");
      if (isFile(plist)) {
        try { if (fs.readFileSync(plist, "utf8").includes("ai.lusor.rexphone")) return true; } catch {}
      }
      const res = path.join(contents, "Resources");
      return isDir(res) && (isFile(path.join(res, "rexphone")) || isFile(path.join(res, "skills", "rexphone", "SKILL.md")));
    };
    const isVerifiedLink = (linkPath, expected) => {
      const linkLstat = lstat(linkPath);
      if (!linkLstat || !linkLstat.isSymbolicLink()) return false;
      const expectedLstat = lstat(expected);
      if (expectedLstat) {
        if (expectedLstat.isSymbolicLink()) return false;
        const linkStat = stat(linkPath);
        const expectedStat = stat(expected);
        return Boolean(linkStat && expectedStat && linkStat.dev === expectedStat.dev && linkStat.ino === expectedStat.ino);
      }
      if (stat(linkPath)) return false;
      let rawTarget;
      try { rawTarget = fs.readlinkSync(linkPath); } catch { return false; }
      if (!rawTarget || hasDotDot(rawTarget)) return false;
      const absTarget = path.isAbsolute(rawTarget) ? path.resolve(rawTarget) : path.resolve(canon(path.dirname(linkPath)), rawTarget);
      return absTarget === expected
        || (path.basename(absTarget) === path.basename(expected) && samePath(path.dirname(absTarget), path.dirname(expected)));
    };
    const isVerifiedCli = (dir, appdir) => isVerifiedLink(
      path.join(dir, "bin", "rexphone"),
      path.join(appdir, "RexPhone.app", "Contents", "Resources", "rexphone"),
    );
    const isVerifiedSkill = (dir, appdir) => isVerifiedLink(
      path.join(dir, "rexphone"),
      path.join(appdir, "RexPhone.app", "Contents", "Resources", "skills", "rexphone"),
    );

    const manifestPath = path.join(homeDir, "install.json");
    let manifest = null;
    let manifestError = null;
    const mStat = lstat(manifestPath);
    if (mStat) {
      const hStat = lstat(homeDir);
      if (!hStat || !hStat.isDirectory() || hStat.isSymbolicLink() || (myUid !== null && hStat.uid !== myUid) || (hStat.mode & 0o022) !== 0) {
        manifestError = `untrusted directory ${homeDir}`;
      } else if (!mStat.isFile() || mStat.isSymbolicLink() || (myUid !== null && mStat.uid !== myUid) || (mStat.mode & 0o022) !== 0) {
        manifestError = `untrusted file ${manifestPath}`;
      } else {
        try {
          const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
          if (!parsed || typeof parsed !== "object" || parsed.version !== 1
            || !isSafeAbs(parsed.cwd) || !isSafeAbs(parsed.appdir)
            || !isSafeAbs(parsed.prefix) || !isSafeAbs(parsed.skilldir)) {
            manifestError = `invalid install metadata in ${manifestPath}`;
          } else {
            manifest = parsed;
          }
        } catch {
          manifestError = `unreadable JSON in ${manifestPath}`;
        }
      }
    }

    const resolveTarget = ({ name, raw, defAbs, recAbs, exists, owned, allowAbsent = false }) => {
      let target;
      if (raw.startsWith("/")) {
        target = path.resolve(raw);
        if (!isSafeAbs(target)) fail(`invalid ${name} "${raw}".`);
      } else {
        if (manifestError) fail(`refusing to resolve ${name} from untrusted install metadata (${manifestError}); pass explicit absolute paths.`);
        if (raw) {
          const cwdDir = path.resolve(cwdNow, raw);
          const matched = manifest && (samePath(path.resolve(manifest.cwd, raw), recAbs) || samePath(cwdDir, recAbs)) ? recAbs : null;
          if (matched) {
            if (!samePath(cwdDir, matched) && exists(cwdDir)) {
              fail(`ambiguous relative ${name} "${raw}": target exists at both "${cwdDir}" and installed "${matched}"; pass an explicit absolute ${name}.`);
            }
            target = matched;
          } else if (manifest) {
            fail(`relative ${name} "${raw}" does not match installed "${recAbs}"; pass an explicit absolute ${name}.`);
          } else if (owned(cwdDir) || (allowAbsent && !exists(cwdDir))) {
            target = cwdDir;
          } else {
            fail(`cannot safely resolve relative ${name} "${raw}" from "${cwdNow}"; pass an explicit absolute ${name}.`);
          }
        } else if (manifest && !samePath(defAbs, recAbs)) {
          if (exists(defAbs)) fail(`ambiguous ${name}: target exists at both default "${defAbs}" and installed "${recAbs}"; pass an explicit absolute ${name}.`);
          target = recAbs;
        } else {
          target = defAbs;
        }
      }
      if (exists(target) && !owned(target)) fail(`refusing to remove unverified ${name} entry under "${target}".`);
      return target;
    };

    const appdir = resolveTarget({
      name: "APPDIR",
      raw: rawAppdir,
      defAbs: path.resolve(userHome, "Applications"),
      recAbs: manifest?.appdir ?? null,
      exists: (d) => lstat(path.join(d, "RexPhone.app")) !== null,
      owned: isRexPhoneApp,
    });
    const prefix = resolveTarget({
      name: "PREFIX",
      raw: rawPrefix,
      defAbs: path.resolve(userHome, ".local"),
      recAbs: manifest?.prefix ?? null,
      exists: (d) => lstat(path.join(d, "bin", "rexphone")) !== null,
      owned: (d) => isVerifiedCli(d, appdir),
    });
    const skilldir = resolveTarget({
      name: "SKILLDIR",
      raw: rawSkilldir,
      defAbs: path.resolve(userHome, ".agents", "skills"),
      recAbs: manifest?.skilldir ?? null,
      exists: (d) => isVerifiedSkill(d, appdir),
      owned: (d) => isVerifiedSkill(d, appdir),
      allowAbsent: !isRexPhoneApp(appdir),
    });

    const removeSkill = isVerifiedSkill(skilldir, appdir);
    const clearManifest = Boolean(manifest && samePath(appdir, manifest.appdir));
    fs.writeFileSync(
      outFile,
      [appdir, prefix, skilldir, removeSkill ? "1" : "0", clearManifest ? "1" : "0"].join("\0") + "\0",
      { mode: 0o600 },
    );
  ' -- "$resolve_tmp" "$(pwd -P)" "$HOME" "$home_dir" "${APPDIR:-}" "${PREFIX:-}" "${SKILLDIR:-}"; then
    rm -f "$resolve_tmp"
    exit 1
  fi
  {
    IFS= read -r -d '' appdir
    IFS= read -r -d '' prefix
    IFS= read -r -d '' skilldir
    IFS= read -r -d '' remove_skill
    IFS= read -r -d '' clear_manifest
  } < "$resolve_tmp"
  rm -f "$resolve_tmp"
else
  for _raw in "${APPDIR:-}" "${PREFIX:-}" "${SKILLDIR:-}"; do
    case "$_raw" in
      ""|/*) ;;
      *)
        echo "rexphone: cannot safely resolve relative APPDIR, PREFIX, or SKILLDIR without node; pass explicit absolute paths." >&2
        exit 1
        ;;
    esac
  done
  unset _raw
  canon_path() {
    local cur="$1"
    local tail=""
    local base parent real
    while [ -n "$cur" ]; do
      if [ -d "$cur" ] && real="$(cd -P -- "$cur" 2>/dev/null && pwd -P)"; then
        [ "$real" = "/" ] && [ -n "$tail" ] && real=""
        printf '%s%s' "$real" "$tail"
        return 0
      fi
      [ "$cur" != "/" ] || break
      case "$cur" in */*) ;; *) break ;; esac
      base="${cur##*/}"
      parent="${cur%/*}"
      [ -n "$parent" ] || parent="/"
      if [ -n "$base" ]; then
        tail="/$base$tail"
      fi
      cur="$parent"
    done
    printf '%s' "$1"
  }
  is_rexphone_app() {
    local app="$1/RexPhone.app"
    local contents="$app/Contents"
    local plist="$contents/Info.plist"
    local res="$contents/Resources"
    [ -d "$app" ] && [ ! -L "$app" ] || return 1
    [ -d "$contents" ] && [ ! -L "$contents" ] || return 1
    if [ -f "$plist" ] && [ ! -L "$plist" ] && grep -Fq "ai.lusor.rexphone" -- "$plist" 2>/dev/null; then
      return 0
    fi
    [ -d "$res" ] && [ ! -L "$res" ] || return 1
    { [ -f "$res/rexphone" ] && [ ! -L "$res/rexphone" ]; } || \
      { [ -f "$res/skills/rexphone/SKILL.md" ] && [ ! -L "$res/skills/rexphone/SKILL.md" ]; }
  }
  is_verified_link() {
    local link_path="$1"
    local expected_path="$2"
    [ -L "$link_path" ] || return 1
    if [ -e "$expected_path" ] || [ -L "$expected_path" ]; then
      [ ! -L "$expected_path" ] || return 1
      [ "$link_path" -ef "$expected_path" ]
      return $?
    fi
    [ ! -e "$link_path" ] || return 1
    local target target_abs link_dir
    target="$(readlink "$link_path" 2>/dev/null || true)"
    [ -n "$target" ] || return 1
    case "/$target/" in
      */../*) return 1 ;;
    esac
    case "$target" in
      /*) target_abs="$target" ;;
      *)
        link_dir="$(canon_path "$(dirname -- "$link_path")")"
        [ "$link_dir" = "/" ] && link_dir=""
        target_abs="$link_dir/$target"
        ;;
    esac
    [ "$target_abs" = "$expected_path" ] && return 0
    [ "$(basename -- "$target_abs")" = "$(basename -- "$expected_path")" ] && \
      [ "$(canon_path "$(dirname -- "$target_abs")")" = "$(canon_path "$(dirname -- "$expected_path")")" ]
  }
  appdir="$(resolve_abs "${APPDIR:-$HOME/Applications}")"
  prefix="$(resolve_abs "${PREFIX:-$HOME/.local}")"
  skilldir="$(resolve_abs "${SKILLDIR:-$HOME/.agents/skills}")"
  for _pair in "APPDIR:$appdir" "PREFIX:$prefix" "SKILLDIR:$skilldir"; do
    _name="${_pair%%:*}"
    _val="${_pair#*:}"
    if [ -z "$_val" ] || [ "$(canon_path "$_val")" = "/" ]; then
      echo "rexphone: invalid $_name \"$_val\"." >&2
      exit 1
    fi
  done
  unset _pair _name _val
  if [ -e "$appdir/RexPhone.app" ] || [ -L "$appdir/RexPhone.app" ]; then
    if ! is_rexphone_app "$appdir"; then
      echo "rexphone: refusing to remove unverified APPDIR entry under \"$appdir\"." >&2
      exit 1
    fi
  fi
  if [ -e "$prefix/bin/rexphone" ] || [ -L "$prefix/bin/rexphone" ]; then
    if ! is_verified_link "$prefix/bin/rexphone" "$appdir/RexPhone.app/Contents/Resources/rexphone"; then
      echo "rexphone: refusing to remove unverified PREFIX entry under \"$prefix\"." >&2
      exit 1
    fi
  fi
  if is_verified_link "$skilldir/rexphone" "$appdir/RexPhone.app/Contents/Resources/skills/rexphone"; then
    remove_skill=1
  else
    remove_skill=0
  fi
fi

bindir="$prefix/bin"
cli="$bindir/rexphone"

find_rex() {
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
  return 0
}

rex_bin="$(find_rex)"

if [ -x "$cli" ] && [ -n "$rex_bin" ] && command -v jq >/dev/null 2>&1; then
  ids="$("$cli" ls --json 2>/dev/null | jq -r '.panes[]?.blockId // empty' 2>/dev/null || true)"
  if [ -n "$ids" ]; then
    while IFS= read -r id; do
      [ -n "$id" ] && "$rex_bin" block close "$id" >/dev/null 2>&1 || true
    done <<< "$ids"
  fi
fi

APPDIR="$appdir" PREFIX="$prefix" make -C "$here" uninstall >/dev/null
rm -rf "$config_dir/rexphone"

skill_dst="$skilldir/rexphone"
if [ "$remove_skill" = 1 ] && [ -L "$skill_dst" ]; then
  rm -f -- "$skill_dst"
fi

if [ -f "$config_file" ]; then
  any_re="require[[:space:]]*\(?[\"']rexphone[\"']"
  exact_re='^[[:space:]]*require\("rexphone"\)\.setup\{\}[[:space:]]*$'
  if grep -Eq "$any_re" "$config_file" 2>/dev/null; then
    if grep -E "$any_re" "$config_file" | grep -Eqv "$exact_re"; then
      echo "Left customized rexphone config in $config_file untouched. Remove the require(\"rexphone\") block manually."
    else
      tmp="$(mktemp)"
      grep -Ev "$exact_re" "$config_file" > "$tmp" || true
      cat "$tmp" > "$config_file"
      rm -f "$tmp"
    fi
  fi
fi

if [ -n "$rex_bin" ]; then
  "$rex_bin" config reload >/dev/null 2>&1 || true
fi

if [ "${1:-}" = "--purge" ]; then
  rm -rf \
    "$home_dir" \
    "$HOME/Library/WebKit/ai.lusor.rexphone" \
    "$HOME/Library/Caches/ai.lusor.rexphone" \
    "$HOME/Library/HTTPStorages/ai.lusor.rexphone" \
    "$HOME/Library/Saved Application State/ai.lusor.rexphone.savedState"
  rm -f "$config_file.before-rexphone"
  echo "Removed RexPhone, its config, token, and WebKit data."
else
  if [ "$clear_manifest" = 1 ] && [ ! -L "$home_dir/install.json" ]; then
    rm -f -- "$home_dir/install.json"
  fi
  echo "Removed RexPhone. Config and WebKit data remain in $home_dir and ~/Library."
  echo "Run ./uninstall.sh --purge to delete them too."
fi
