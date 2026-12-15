---
name: rexphone
description: Open, watch, screenshot, focus, and close live Android, iPhone, Emulator, Simulator, and Lusor Cloud phone panes inside Superlogical Rex on macOS with the rexphone CLI. Use when running inside a Rex terminal and you need to inspect or show a phone screen beside the session.
---

# Rexphone

Use `rexphone` inside Superlogical Rex on macOS to open and manage live phone panes beside a terminal.

## Detecting Rex

Check `REX_BLOCK` before opening a pane:

```bash
[ -n "${REX_BLOCK:-}" ]
```

Rex 1.0.2 and later does not export `REX_SESSION`. Do not rely on `REX_SESSION` to detect a Rex session.

## Agent conventions

- **Keep terminal focus.** Always pass `--focus=false` or `--no-focus` when opening a pane from an agent so keyboard focus stays in the terminal.
- **Reuse one side pane.** Pass `--reuse` to reuse a pane for the same device key, or pass `--reuse=<key>` such as `--reuse=agent` to update one named slot instead of spawning duplicate panes.
- **Stay local for local tasks.** Pass `--local-only` to `rexphone devices` and `rexphone open` during local work so an unavailable local phone never silently resolves to Lusor Cloud.
- **Inspect screens with screenshots.** Run `rexphone screenshot /tmp/phone.png`, or pass `-b <blockId>`, to save a PNG and view it directly.
- **Watch cloud runs by URL.** Pass `--url <liveViewUrl> --reuse=<key> --focus=false` to display or update a Lusor Cloud Live View inside a reusable pane.

## Commands

### Discover phones

```bash
rexphone devices [--wda-url URL] [--local-only] [--json]
```

Lists local Android devices, local iPhones, paired phones, and Lusor Cloud Phones. Use `--json` for machine-readable output.

### Open or reuse a phone pane

```bash
rexphone open [flags]
```

| Flag | Purpose |
|---|---|
| `--device KEY\|ID`, `-d` | Phone key (`adb:<serial>`, `wda:<url>`, or `cloud:<id>`), serial, UDID, Lusor device ID, or unique name. |
| `--wda-url URL` | Local iPhone runner URL over USB `iproxy`, an isolated tunnel, or Simulator. |
| `--url URL` | Lusor Cloud `liveViewUrl` or web viewer URL. |
| `--local-only` | Match only local Android or iPhone devices and skip Lusor Cloud. |
| `--reuse[=KEY]` | Reuse an existing pane matching `KEY`, or the resolved device key when `KEY` is omitted. |
| `--split=right\|left\|above\|below` | Split direction relative to the anchor block. Default is `right`. |
| `--ratio PCT` | Split percentage from `1` to `99`. Default is `35`. |
| `--tab` | Open the phone in a new Rex tab instead of a split. |
| `--title TEXT` | Override the pane title. |
| `--focus=true\|false`, `--no-focus` | Control whether Rex focuses the phone pane. Default is `true`. Agents should pass `--focus=false`. |
| `-b`, `--block BLOCK` | Anchor block ID for splits. Default is `REX_BLOCK`. |
| `-s`, `--session SESSION` | Target Rex session ID. |
| `--json` | Output pane metadata as JSON (`blockId`, `reuseKey`, `title`, `url`, `visible`). |

Examples:

```bash
# Open or reuse a local phone beside the current terminal without stealing focus
rexphone open --local-only --reuse --focus=false --json

# Open a specific Android device on the right at 35% width
rexphone open --device adb:emulator-5554 --reuse --split=right --ratio 35 --focus=false

# Open an iPhone via an isolated tunnel or USB iproxy
rexphone open --wda-url http://127.0.0.1:8100 --local-only --reuse --focus=false

# Watch a Lusor Cloud liveViewUrl in a single reusable slot
rexphone open --url "<liveViewUrl>" --reuse=agent --title "Cloud Run" --focus=false
```

### List, focus, screenshot, and close panes

```bash
rexphone ls [--json]
rexphone focus [-b BLOCK] [--json]
rexphone screenshot [-b BLOCK] [PATH.png] [--json]
rexphone close [-b BLOCK] [--json]
```

- `ls` (alias `list`) lists open phone panes managed by `RexPhone.app`.
- `focus` brings an open phone pane to the front.
- `screenshot` (alias `shot`) writes a PNG of the pane and prints the saved path. Omit `PATH.png` to save to the default temporary path.
- `close` closes the pane and its Rex block. `-b` accepts a full `blockId`, a `blockId` suffix, or a `reuseKey`. Omit `-b` to close the first open pane. To close every open pane, iterate block IDs from `rexphone ls --json`:

```bash
rexphone ls --json | jq -r '.panes[].blockId' | while IFS= read -r id; do rexphone close -b "$id"; done
```

### Check installation

```bash
rexphone doctor [--json]
```

Checks `PATH`, the Rex CLI, Node 22 or later, `jq`, `RexPhone.app`, Rex Lua wiring, `RexPhone.app` health, optional `adb` and `ffmpeg`, and whether `LUSOR_API_KEY` is set.

## Connection paths

All local and remote connection paths work:

- **Android over USB.** Enable USB debugging and connect the phone so `adb devices` lists it.
- **Android over Wi-Fi.** Connect with `adb connect <host>:<port>` or Android Wireless Debugging.
- **Android Emulator.** Start any AVD. The bridge streams via local emulator gRPC and falls back to `adb exec-out screencap`.
- **iPhone over USB.** Start the Lusor iPhone runner and forward port 8100 with `iproxy 8100 8100`. Forward `iproxy 9302 9302`, or `9300` during a ReplayKit Broadcast, for H.264 video.
- **iPhone over an isolated tunnel.** Reach a remote iPhone runner through an encrypted CoreDevice tunnel or an SSH loopback forward, then set `LUSOR_WDA_URL` or pass `--wda-url`. Raw shared Wi-Fi LAN binds are refused because the runner has no viewer auth.
- **iOS Simulator.** Start the Lusor iPhone runner in Simulator on `http://127.0.0.1:8100`.
- **Paired remote phones and Lusor Cloud Phones.** Export `LUSOR_API_KEY` from [Lusor API keys](https://app.lusor.ai/settings/api-keys?utm_source=rex&utm_medium=integration&utm_campaign=lusor-phones) or add a phone at [Lusor Phones](https://app.lusor.ai/phones?utm_source=rex&utm_medium=integration&utm_campaign=lusor-phones). Any `app.lusor.ai` link opened with `--url` receives UTM parameters automatically.

## Troubleshooting

- **Command missing or app fails to start.** Run `rexphone doctor` and confirm `~/.local/bin` is on `PATH` and `RexPhone.app` is installed in `~/Applications`.
- **No local phone appears.** Run `rexphone devices --local-only --json`. Confirm `adb devices` shows `device` for Android, or confirm `curl http://127.0.0.1:8100/status` answers for iPhone or Simulator.
- **Cloud phones fail or are missing.** Export `LUSOR_API_KEY` in the shell. If the API rejects the key, generate a new key at [Lusor API keys](https://app.lusor.ai/settings/api-keys?utm_source=rex&utm_medium=integration&utm_campaign=lusor-phones).
- **Pane opened in the wrong place.** Confirm `REX_BLOCK` is set in the shell, or pass `-b <blockId>` explicitly.
