# RexPhone

Live, interactive Android and iOS phone panes inside [Superlogical Rex](https://www.superlogical.com/rex) on macOS.

https://github.com/user-attachments/assets/47fee0be-ae82-4ff0-8358-652454ab6e77

RexPhone ships under the MIT License with zero external npm dependencies. A thin Swift overlay, `RexPhone.app`, tracks Rex splits, tabs, zooms, and floating layers. A local Node bridge handles phone discovery, frame streaming, and input dispatch.

## Requirements

RexPhone runs on macOS only. Linux and Windows hosts are not supported.

Required:

- macOS 14 or later with Xcode Command Line Tools (`xcode-select --install`, providing `swiftc` and `make`)
- [Superlogical Rex](https://www.superlogical.com/rex) for macOS with the `rex` CLI installed. See the [Rex installation docs](https://www.superlogical.com/rex/docs/installation).
- Node.js 22 or later
- `jq`, installed with `brew install jq`

Optional, depending on which phones you connect:

- **Local Android phones and emulators.** Android `adb` (`platform-tools`, such as `brew install --cask android-platform-tools` or the Android Studio SDK).
- **Local iPhones and iOS Simulators.** Requires the separate Lusor iOS runner built with Xcode. This repository does not bundle it, and it is not published as a standalone release yet. Stock upstream WebDriverAgent is not compatible because RexPhone calls the Lusor runner's `/state`, `/vision/screenshot`, `/gestures/*`, `/inputs/*`, and `/stream/*` routes. Physical iPhones over USB also need `iproxy` (`brew install libusbmuxd`). Optional `ffmpeg` (`brew install ffmpeg`) decodes H.264 video; without it, RexPhone falls back to PNG screenshot polling.
- **Paired remote phones and Lusor Cloud Phones.** A `LUSOR_API_KEY` from [Lusor API keys](https://app.lusor.ai/settings/api-keys?utm_source=rex&utm_medium=integration&utm_campaign=lusor-phones) or a direct session `liveViewUrl`. No Lusor account or API key is required for local Android or local iPhone panes.

## Install

Clone the repository and run the installer from the checkout directory:

```bash
git clone https://github.com/lusor-ai/rexphone.git
cd rexphone
./install.sh
```

`install.sh` builds and ad-hoc signs `RexPhone.app` into `~/Applications`, links `rexphone` into `~/.local/bin`, links the agent skill into `~/.agents/skills/rexphone`, copies the Lua module to `~/.config/rex/rexphone/init.lua`, adds `require("rexphone").setup{}` to `~/.config/rex/init.lua`, checks the config with `rex config check`, reloads Rex config, and runs `rexphone doctor`.

If `~/.local/bin` is not on your `PATH`, add it in your shell profile:

```bash
echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zprofile
export PATH="$HOME/.local/bin:$PATH"
```

You can override install paths with `APPDIR`, `PREFIX`, `SKILLDIR`, `REX_CONFIG`, and `REXPHONE_HOME`. To update an existing clone later, run `git pull && ./install.sh`.

Open Rex's Command Palette (`Shift-Cmd-P` by default) and choose `Open Phone Pane`.

## Connect a phone

Choose a connection:

- **Android over USB.** Enable USB debugging so `adb devices` lists the phone.
- **Android over Wi-Fi.** Connect with `adb connect <host>:<port>` or Android Wireless Debugging.
- **Android Emulator.** Start any AVD. The bridge uses local emulator gRPC for frames and portrait taps, and falls back to `adb`.
- **iPhone over USB.** Start the separate Lusor iOS runner and forward `iproxy 8100 8100`. Forward `9302` (or `9300` during a ReplayKit Broadcast) for H.264 video when `ffmpeg` is installed.
- **iPhone over an isolated tunnel.** Reach a remote Lusor iOS runner over an encrypted CoreDevice tunnel or SSH loopback forward, then set `LUSOR_WDA_URL` or pass `--wda-url`. Raw shared Wi-Fi LAN binds are refused because the runner has no viewer auth.
- **iOS Simulator.** Start the separate Lusor iOS runner in Simulator on `http://127.0.0.1:8100`.
- **Paired remote phones and Lusor Cloud Phones.** Export `LUSOR_API_KEY` from [Lusor API keys](https://app.lusor.ai/settings/api-keys?utm_source=rex&utm_medium=integration&utm_campaign=lusor-phones), add a phone at [Lusor Phones](https://app.lusor.ai/phones?utm_source=rex&utm_medium=integration&utm_campaign=lusor-phones), or pass any `liveViewUrl` to `--url`.

## Usage

```bash
# List local Android, local iPhone, paired, and Lusor Cloud phones
rexphone devices
rexphone devices --json

# Open the first ready phone beside the current Rex pane
rexphone open

# Open a specific phone or iPhone tunnel URL without stealing focus
rexphone open --device adb:emulator-5554 --reuse --focus=false
rexphone open --wda-url http://127.0.0.1:8100 --split=right --ratio 35

# Watch a Lusor Cloud liveViewUrl in a reusable side pane
rexphone open --url "https://app.lusor.ai/live/example" --reuse=agent --focus=false

# Manage open panes
rexphone ls
rexphone focus
rexphone screenshot ./phone.png
rexphone close
rexphone doctor
```

Inside an interactive phone pane:

- Click to tap, hold for 500 ms to long press, drag to swipe, and scroll to swipe.
- Type on the keyboard to send text. `Enter` and `Backspace` work on local Android and local iPhone; `Tab`, `Escape`, and arrow keys apply on Android.
- Use the top toolbar for Back, Home, Recents, Screenshot, Reload, and Close.
- Press `Ctrl-Opt-Arrow` or `Ctrl-Opt-\`` to move focus back to Rex.

## Agent skill

`./install.sh` installs the bundled `rexphone` skill at `~/.agents/skills/rexphone`, ready for Pi, Claude Code, Codex, Cursor, and other tools that load Agent Skills. Set `SKILLDIR` to install to a different directory.

You can also install `skills/rexphone/SKILL.md` directly with `npx skills add lusor-ai/rexphone`, or copy the `skills/rexphone` directory into your agent's skills folder.

## Configuration

Customize RexPhone in `~/.config/rex/init.lua`:

```lua
require("rexphone").setup{
  key = false,
  split = "right",
  ratio = 0.35,
}
```

RexPhone doesn't bind a shortcut by default. To open the picker directly, replace `false` with an unused key combination such as `"ctrl+alt+p"`.

Optional settings live in `~/.rexphone/config.json`:

```json
{
  "port": 18804,
  "rex_bin": "/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex"
}
```

## Security

- `RexPhone.app` listens only on `127.0.0.1` on default port `18804`, requires a random 32-byte token from `~/.rexphone/token` with mode `0600` in `X-RexPhone-Token`, and rejects browser cross-origin headers (`Origin`, `Sec-Fetch-Site`, `Sec-Fetch-Mode`).
- Each phone bridge listens only on `127.0.0.1` with a per-session random token and runs fixed-verb device commands (`tap`, `swipe`, `type`, `key`, `back`, `home`, `recent`) through `execFile` without shell interpolation.
- Requests to Lusor Cloud go only to `https://api.lusor.ai` or a validated `LUSOR_API_URL` origin with `redirect: "error"` and `User-Agent: lusor-rex/0.1.0`.

## Development and test coverage

Run syntax checks and the zero-dependency Node test suite with Node 22 or later:

```bash
for f in bridge/*.mjs tests/*.test.mjs; do node --check "$f"; done
for f in install.sh uninstall.sh bin/rexphone bin/rexphone-pane; do bash -n "$f"; done
node --test tests/*.test.mjs
```

On macOS, build the app bundle locally without installing it:

```bash
make build
```

CI in `.github/workflows/ci.yml` runs on `ubuntu-latest` (file, shell, JS, `viewer.html`, and `Info.plist` checks plus `tests/*.test.mjs`) and `macos-latest` (`make build`, bundle/`plutil`/`codesign` verification, bundled CLI checks, and `tests/*.test.mjs`) with zero credentials and read-only permissions.

- **Covered automatically.** Unit and mocked-integration tests in `tests/*.test.mjs` for bridge parsers, coordinate mapping, discovery, `--local-only` guards, auth and backpressure, viewer input gating, emulator gRPC fallback, installer/uninstaller/`Makefile` paths, Lua wiring, and pane reuse, plus macOS Swift compilation and ad-hoc signing.
- **Not covered automatically.** Live `RexPhone.app`, `WKWebView`, or Superlogical Rex UI tests, and live physical phones, Android Emulators, iOS Simulators, the Lusor iOS runner, or Lusor Cloud sessions. Verify those manually on macOS.

## Uninstall

From your cloned `rexphone` directory:

```bash
./uninstall.sh
```

Pass `--purge` to delete `~/.rexphone` and saved WebKit data as well.

## License

MIT. See [LICENSE](LICENSE).
