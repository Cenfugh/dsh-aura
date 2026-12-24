# dsh-aura

English | [中文](README.md)

**Driverless ambient peripheral lighting sync for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`)** — plus a standalone, zero-framework Raw HID lighting core (`dsh-aura/core`).

[![License: MIT](https://img.shields.io/badge/License-MIT-0969da.svg)](./LICENSE)
[![CI](https://github.com/Cenfugh/dsh-aura/actions/workflows/ci.yml/badge.svg)](https://github.com/Cenfugh/dsh-aura/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/dsh-aura.svg)](https://www.npmjs.com/package/dsh-aura)

![dsh-aura preview](./docs/preview.svg)

---

## Highlights

- **Zero Vendor Bloatware**: Talks directly to your keyboard's custom Raw HID collection (`0xFF60:0x61`) in RAM — no MelGeek Hive, Razer Synapse, or OpenRGB background daemon required, and **zero onboard flash wear**.
- **Dual-Channel Adaptive Transport (`node-hid` + Browser `WebHID`)**:
  - **Local Desktop / Web / CLI**: Driven in the background by `node-hid` (works even when the browser tab is closed or minimized).
  - **Remote SSH Linux Host + Local Browser**: When `dsh --profile web` runs on a remote Linux box over SSH port forwarding (`http://127.0.0.1:<port>`), the Host streams small semantic state transitions and your **local browser drives the keyboard plugged into your desk via WebHID** (powered by an unthrottled Web Worker timer).
- **Clean Onboard Hand-off**: Fades the light to black, keeps the HID handle warm for a short window (`idleHoldMs`, 3 s default) so an immediate follow-up turn crossfades instead of re-acquiring, then releases (`0x85: 0x00`) and restores your keyboard's native onboard lighting profile.
- **Extensible Hardware Core (`dsh-aura/core`)**:
  - A device-agnostic **2 × 3 lighting matrix** — `colorMode` (`single` / `state`) × `motion` (`steady` / `breath` / `flow`). The same semantic program renders onto a 201-LED matrix lightbox, a line strip, or a 1-LED global VIA board.
  - Built-in driver for **MelGeek MADE90**: the 2.4GHz receiver (`0x3854:0x0303`) is hardware-verified, including independent **201-LED top ambient lightbox** control without disturbing per-key backlights. USB-wired MADE90 is matched generically and remains best-effort. A generic **QMK / VIA** RGB Matrix driver covers other boards at the protocol level (not hardware-verified).
  - Built-in driver for **Logitech G PRO X TKL RAPID** (`0x046D:0xC35B`, HID++ 2.0): whole-keyboard firmware steady/breath status lighting (state colour + speed), hardware smoke-tested on macOS and Windows; it only takes over in onboard mode, restores the onboard profile with fn9 on release, and skips when the host lighting layer is owned by G HUB or another process — no need to quit G HUB.
  - New devices only declare `color` / `motions` / `flowStyles` / zones, lamp geometry, and presentation defaults; no state machine.

---

## Compatibility

| Component | Supported / verified |
| :--- | :--- |
| DSH | `>=0.2.2-rc.1 <0.3.0`; hardware-tested with `0.2.2-rc.5`; `0.2.2-rc.1` checked against the interfaces this plugin uses |
| Node (DSH host) | `>=24.9.0` (DSH's own requirement) |
| Node (`dsh-aura/core` only) | `>=20.10.0` |
| OS | macOS: MADE90 2.4GHz and Logitech G PRO X TKL RAPID tested. Windows: the Logitech Host (`node-hid`) channel is verified on Windows 11 and its HID++ short/long collections are merged into one port; MADE90 is protocol-compatible on Windows but not hardware-verified there. Linux: needs `hidraw` + a udev rule; the Logitech Host (`node-hid`) channel is verified on Debian 13. |
| Browser WebHID | Chromium-based Chrome / Edge / Opera. Firefox and Safari do not expose WebHID. On Windows the browser lists the HID++ short and long collections as two devices — authorize both on first pairing (the Windows grouping is implemented but not yet hardware-verified in a browser; one keyboard per model). |
| Hardware | MADE90 2.4GHz: verified. MADE90 wired: best-effort. Logitech G PRO X TKL RAPID: macOS and Windows verified (whole-keyboard firmware steady/breath, G HUB coexistence); the Linux Host (`node-hid`) channel is verified on Debian 13 (a udev rule is required). QMK/VIA generic: protocol-level, not hardware-verified. |

`dsh-aura` is pre-1.0: configuration and the `dsh-aura/core` API may change between minor releases. Pin a version if you embed the core.

---

## Logitech G PRO X TKL RAPID and G HUB coexistence

G HUB does not need to be quit. The driver opens the vendor HID interface non-exclusively so G HUB always keeps sight of the keyboard. It **only takes over while the keyboard is in onboard-memory mode** (`0x8101 fn6` mode non-zero); when the host lighting layer is already owned (mode 0, by G HUB or another process) it skips entirely and never touches the host lighting layer. Before takeover it records the active onboard profile's id / length / crc; on release it switches to `mode 3` and reactivates that profile with **fn9 `Configure`**, which reloads the saved onboard lighting.

Windows splits the vendor interface into two top-level collections: short reports (usage `0x01`) and long reports (usage `0x02`). Host discovery merges them into one port: `0x10` short requests go to the short collection, `0x11` long requests to the long collection, and reads watch both — the firmware always answers with a long report, so a short request's reply only appears on the long collection. macOS / Linux expose a single collection and behave exactly as before.

- Verified on macOS + G HUB 2026.8 and on Windows 11 + `node-hid`, `0x046D:0xC35B`: onboard-mode takeover + fn9 restore; host-layer ownership is skipped with a persistent "Host lighting layer active: takeover skipped" hint in Settings and `aura_control status`.
- Status lighting is rendered by the keyboard's firmware Fixed / Breathing effects (`steady` / `breath`); the colour follows the dsh state and the host writes `0x8071` only when the state changes — no per-key `0x8081` streaming.
- Error / confirmation alerts become one static colour flash on the firmware (it runs a single effect), so the driver bypasses the 250ms colour debounce and the breathing-trough wait, paints immediately and holds the colour for the whole flash; previews prewarm the HID handle so a cold takeover cannot outlast the flash.
- Colour changes are quantised, held stable for 250ms, then applied at the current breathing cycle's darkest point, so preview flashes and bright-phase swaps do not restart the effect.
- Platform scope: macOS and Windows (Host `node-hid`) verified; the browser WebHID channel applies the same short/long grouping on Windows but is not hardware-verified in a real browser yet, and the authorization picker must be given both collections; the Linux Host (`node-hid`) channel is verified on Debian 13 (a udev rule is required), while browser WebHID on Linux is not hardware-verified.
- Does not read G HUB's private configuration; only the keyboard's own user directory / profile descriptor.
- Writes volatile effects only; never touches the keyboard's onboard flash / NV configuration.
- dsh-aura's own status lighting is whole-keyboard single colour (`steady` / `breath`); per-key `0x8081` spatial effects are planned.

---

## State-to-Aura Mapping

The semantic layer is device-independent. A base tone says what is happening; a one-shot flash says what just happened; an ending farewells the batch and releases the keyboard.

| Priority | Base tone | Trigger | Typical presentation |
| :---: | :--- | :--- | :--- |
| **P0** | **Amber** | Any session waiting for approval / an answer | Amber base; double amber flash on arrival |
| **P1** | **Purple** | Subagents or `workflow` running | Purple base; fixed-count comet drift in `flow` |
| **P2** | **Cyan** | Shell / file / web tool executing | Cyan base; slow sweep in `flow` |
| **P3** | **Blue** | Model / session running | DeepSeek blue; slow wave in `flow` |

| Event | Presentation |
| :--- | :--- |
| Session completes | Green single flash; green inward ending if it was the last work |
| Approval / question arrives | Amber double flash (luminance gaps in `single` mode) |
| Error | Red single flash (double luminance gap in `single` mode); cancels an ending |
| All work ends | Green ending → off; or amber slow ending if a confirmation is still pending |

> When only a confirmation is pending and no other work is running, the light plays one amber slow ending and releases; it does not stay on as a persistent reminder.

Two presentation axes:

- `colorMode: single | state` — one colour for every state (alerts use luminance), or per-state semantic colours (alerts use colour).
- `motion: steady | breath | flow` — steady (with optional state blink), breathing, or spatial lightbar flow. `flow` needs a multi-LED line/area device.

Transitions are time-based and frame-rate independent: a base change crossfades over 520 ms while the outgoing tone keeps animating, work starting from idle rises from black, a cold takeover soft-starts from 45% instead of dipping, and every release dims the last frame to black in three steps. A steady-mode crossfade temporarily runs at the animation frame rate and drops back to the 5 FPS idle cadence when it finishes.

The Settings page exposes colour mode, motion, single colour, brightness, animation FPS and four global rhythm scales. Per-state colour/rhythm editing is planned for a later release; device profiles carry the defaults.

---

## Installation

> **Requirements**: DSH `>=0.2.2-rc.1 <0.3.0` (the floor is `0.2.2-rc.1`: every Host / Client interface this plugin uses already exists there, while `0.2.2-rc.5` is the hardware-tested build). DSH itself requires Node `>=24.9.0`; this package's own `engines.node` floor is `>=20.10.0` (the first Node release with JSON import attributes), so the standalone `dsh-aura/core` export can also be embedded in Node 20.10+ projects.

```bash
# From npm (0.2.5+)
dsh plugin --profile web add dsh-aura

# DSH Desktop uses the "desktop" profile:
dsh plugin --profile desktop add dsh-aura

# Or from a local checkout:
git clone https://github.com/Cenfugh/dsh-aura.git
dsh plugin --profile web add /absolute/path/to/dsh-aura
```

> **`node-hid` prebuilds**: During installation, DSH Plugin Manager may ask you to approve `node-hid`'s install check (`pkg-prebuilds-verify`). It verifies the bundled N-API prebuilt binary without a local C++ compiler. If you skip it, the Host `node-hid` channel is unavailable, but browser WebHID still works.

### Upgrading from 0.1.x

- `idleBehavior` is removed. Existing `dim` values are ignored and deleted from the saved config; idle always releases the keyboard back to onboard lighting.
- Driver `capabilities.perLed` is replaced by `color` / `layout` / `motions` / `flowStyles`.
- The old `ShaderMixer` / `sampleShaderRgb` / `renderShaderFrame` / `samplePreviewStrip` exports are gone. Use the lighting program APIs (`createProgram`, `renderProgram`, `programFromSnapshot`, `resolvePresentation`, …) from `dsh-aura/core`.

Open **Settings → Ambient aura** (`设置 → 氛围外设`) to inspect connection status, pair a WebHID keyboard on remote SSH hosts, choose colour mode / motion, adjust brightness and rhythm, or preview effects. You can also ask the agent directly via the `aura_control` tool.

### macOS Bluetooth (0.2.8-ble.0 local build)

With the MADE90 in Bluetooth mode and connected to macOS, the Host discovers the
`MADE90 PW-BT1` vendor GATT service and drives lighting through the bundled
CoreBluetooth helper `native/macos/dsh-aura-ble-bridge` (universal arm64 +
x86_64). Control frames use acknowledged GATT writes; colour chunks use
`writeWithoutResponse` and the BLE animation loop is capped at 15 FPS. Rebuild
the helper with `npm run ble:build`. Bluetooth is macOS-only in this build.

---

## Remote SSH + WebUI Setup

When running DSH on a remote Linux machine while your keyboard is plugged into your local Windows/macOS laptop:

1. Forward the DSH Web port over SSH so the browser runs in a **Secure Context** (`127.0.0.1` / `localhost`):
   ```bash
   ssh -L 12933:127.0.0.1:12933 user@your-linux-server
   ```
2. Open the printed `http://127.0.0.1:12933/?token=<launch-token>` URL in Chrome or Edge on your local machine.
3. Go to **Settings → Ambient aura** and click **Pair via Browser WebHID** once. Future visits reconnect automatically via `navigator.hid.getDevices()`.

---

## Linux `udev` Permissions (for Local Linux Host)

Linux creates `/dev/hidraw*` as `root:root 600`, so the plugin can **enumerate** a keyboard through libudev but cannot open its vendor collection. Install a udev rule once (`/etc/udev/rules.d/70-dsh-aura.rules`):

```udev
# Logitech G PRO X TKL RAPID (046d:c35b) — HID++ vendor collection only (USB iface 2).
# udev's ATTRS lookup is sticky: every ATTRS token in one rule must resolve at
# the same sysfs level. idVendor/idProduct live on the USB device while
# bInterfaceNumber lives on its interface child, so split it into identity +
# scoped permission rules.
SUBSYSTEM=="hidraw", ATTRS{idVendor}=="046d", ATTRS{idProduct}=="c35b", ENV{DSH_AURA_DEV_046D_C35B}="1"
SUBSYSTEM=="hidraw", ENV{DSH_AURA_DEV_046D_C35B}=="1", ATTRS{bInterfaceNumber}=="02", MODE="0660", GROUP="plugdev", TAG+="uaccess"

# MelGeek keyboards & 2.4GHz receivers
SUBSYSTEM=="hidraw", ATTRS{idVendor}=="3854", MODE="0660", GROUP="plugdev", TAG+="uaccess"

# Other QMK/VIA boards: replace 1234 with the vendor id reported by `lsusb`
SUBSYSTEM=="hidraw", ATTRS{idVendor}=="1234", MODE="0660", GROUP="plugdev", TAG+="uaccess"
```

- Interface scoping must be split into two rules as above (`ENV{DSH_AURA_DEV_…}` is just an internal marker). udev's `ATTRS` search is sticky: all `ATTRS` tokens in one rule must resolve at the same level, and `idVendor` (USB device) / `bInterfaceNumber` (interface) are different levels.
- The keyboard's input collections stay `root:root 600`, so other processes in `plugdev` cannot read keystrokes.
- `GROUP="plugdev"` covers headless / SSH-only hosts where `TAG+="uaccess"` has no logind seat to attach to. A local graphical session can rely on `uaccess` alone.
- `plugdev` is a Debian/Ubuntu convention; Fedora/openSUSE may not have it. If `getent group plugdev` is empty, replace `GROUP="plugdev"` with a group your user belongs to (e.g. `users`), or rely on `uaccess` in a local graphical session.
- Your user must be in `plugdev`: `sudo usermod -aG plugdev $USER` (log out and back in).

Let the plugin generate or install it:

```bash
npm run udev               # print the rule for detected devices; changes nothing
npm run udev -- --install  # write it through sudo and reload udev
```

When a keyboard is enumerated but cannot be opened, **Settings → Ambient aura** shows the same rule with a **Copy command** button, and both `aura_control status` and `npm run doctor` report it. After a manual install, reload udev:

```bash
sudo udevadm control --reload-rules
sudo udevadm trigger --subsystem-match=hidraw --action=change
sudo udevadm settle --timeout=5
# A udev worker forked before the reload can evaluate the old rule set for the
# first change event, so trigger a second time.
sudo udevadm trigger --subsystem-match=hidraw --action=change
sudo udevadm settle --timeout=5
ls -l /dev/hidraw*
```

If `ls` still shows `root:root`, run the last two `udevadm` commands again; `npm run udev -- --install` retries and verifies automatically.

Building `node-hid` from source, when no prebuilt binary matches your platform, needs libudev headers: `libudev-dev` on Debian/Ubuntu, `systemd-devel` on Fedora, `libudev-devel` on openSUSE.

---

## Standalone SDK Usage (`dsh-aura/core`)

`dsh-aura/core` has zero DSH, Node, or DOM dependencies and can be embedded into any JavaScript/TypeScript project:

```js
import { AuraController, createProgram, createDefaultDriverRegistry } from 'dsh-aura/core'
import { discoverNodeHidPorts } from 'dsh-aura/host'

const controller = new AuraController({
  registry: createDefaultDriverRegistry(),
  discoverPorts: discoverNodeHidPorts,
})

await controller.configure({
  enabled: true,
  zones: ['ambient'],
  colorMode: 'state',   // or 'single'
  motion: 'flow',       // or 'steady' / 'breath'
  brightness: 80,
})

const program = createProgram(Date.now())
program.base = 'blue'
program.working = true
controller.setProgram(program)
```

---

## Troubleshooting

- **`exclusive access` / `device already open` on macOS or Windows**: the keyboard is asleep, another lighting app (MelGeek Hive, OpenRGB, etc.) still owns the Raw HID collection, or a stale handle survived sleep/wake. The plugin hands the keyboard back before closing on a failed takeover or write, and releases a stale sink when the same device re-enumerates with a new HID path. Wake the keyboard with a key press, close other lighting apps, then click **Rescan**. Windows HID handles are usually shared, but a vendor app can still open its collection exclusively: close it, then unplug/replug the keyboard or receiver.
- **Linux: device is detected but cannot be opened**: check the node's group with `ls -l /dev/hidraw*`. Settings now shows the exact udev rule for the detected device with a copy button — run it, then click **Rescan**, or use `npm run udev -- --install`. A plain SSH session has no logind seat, so `uaccess` does not apply: the rule must carry `GROUP="plugdev"` and your user must be a member (`sudo usermod -aG plugdev $USER`, then log back in).
- **No effect while the keyboard is asleep**: raw HID writes cannot reliably wake a sleeping keyboard. Wake it first, then preview or rescan.
- **`node-hid` unavailable**: the plugin keeps running and falls back to browser WebHID; the settings panel shows which channel is active.
- **Browser WebHID unsupported**: Firefox and Safari do not implement WebHID. Use Chrome/Edge, or use the local Host `node-hid` channel.

## Testing & Simulation

From cheapest to most physical:

| Command | Needs hardware | Covers |
| :--- | :---: | :--- |
| `npm test` | no | 57 deterministic suites: CRC / 0x0F / VIA / HID++ codecs, driver lifecycles over a mock HID port, preview/trough/release flush, onboard-profile detection / fn9 restore, directory CRC validation and dynamic length, profile id/location matching, Windows HID++ short/long collection grouping and routing, serial-less identical-keyboard grouping, the single-device dual-collection WebHID path, immediate static error/attention flashes, base effect resuming after the alert, preview prewarm, the 2×3 lighting matrix, director event ledger, controller release/rescan/host-mode skip hint, plugin route/tool wiring, and configuration persistence (queued / rejected / recovered on reload / concurrent writes) |
| `npm run simulate` | no | Interactive preview console: pick a lamp type and edit colour mode / motion / brightness / rhythm live, with every frame rendered by the real `renderProgram()`; plus a full `AuraController` + driver replay over an in-memory Raw HID port |
| `npm run doctor` | yes | Enumerate matching Raw HID interfaces |
| `npm run smoke` | yes | Live 5-stage ambient-light sequence and clean hand-off |

`npm run simulate` writes a self-contained console to `.simulation/report.html`. It no longer splits the preview by physical keyboard. A single **预览对象** selector is ordered simple → complex: **单色灯珠 (monochrome LED)**, **RGB 灯珠 (single RGB LED)**, **灯条 (strip)**, then **QMK / VIA** (generic single-point RGB), then specific supported models such as **MelGeek MADE90** (201-lamp / 3-row ambient layout). Then edit the settings deck directly: colour mode (`state` / `single`), motion (`steady` / `breath` / `flow`), brightness, single colour, strip length (24 / 60 / 120 / 201), and the four rhythm scales. Switching a setting re-renders the current scene immediately with the browser build of the same `renderProgram()`; unsupported combinations fall back automatically (`flow → breath` on point LEDs, `state → single` on monochrome).

Scenarios are now device-agnostic: full lifecycle, real `LightingDirector` truth, the four base states, five alert/ending envelopes, and six preview programs. The same run still replays the real controller and drivers against a mock HID transport, asserting the `0x85` takeover, zone mask, 12-chunk partial render (`startId 97`), forced full-frame fallback, VIA custom-set packets, clean `0x85:0x00` release, and port close.

```bash
npm run simulate                                  # HTML + JSON + terminal summary
npm run simulate:check                            # exit non-zero on invariant failure (CI)
npm run simulate -- --list                        # list scenarios / variant ids
npm run simulate -- --scenario lifecycle,alerts   # render a subset
npm run simulate -- --ansi                        # ANSI lifecycle strips for all three lamp types
```

The generated `.simulation/` directory is gitignored; open `report.html` directly in a browser.

CI runs `npm test` on Linux, macOS and Windows (Node 24.9+) and fails when the committed `client.js` differs from `npm run build`.

Every preview surface — the Settings lightbar, the simulator canvas and the `--ansi` terminal strips — sRGB-encodes the linear LED bytes before painting them, because screens are gamma-encoded while keyboard drivers take linear PWM levels. Without it, dim states look far darker on screen than on the hardware; with it, what you see is what the LEDs do.

## Contributing New Keyboards

See [CONTRIBUTING.md](./CONTRIBUTING.md) for the general workflow and [docs/CONTRIBUTING-DEVICES.md](./docs/CONTRIBUTING-DEVICES.md) for adding hardware support. Adding another MelGeek model takes a sanitized JSON profile plus one line in the driver registry; adding a new vendor protocol takes a single pure-`Uint8Array` file.

```bash
npm run doctor   # Enumerate matching HID interfaces
npm run smoke    # Run a live 5-stage lighting smoke test and release cleanly
npm test         # Run offline protocol, lighting-matrix, director and controller unit tests
```

## Security

Report vulnerabilities privately through GitHub Security Advisories; see [SECURITY.md](./SECURITY.md).

## Changelog

See [CHANGELOG.md](./CHANGELOG.md).

## License

[MIT](./LICENSE)
