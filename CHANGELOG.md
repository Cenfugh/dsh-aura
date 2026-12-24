# Changelog

All notable changes to this project are documented in this file. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project follows [Semantic Versioning](https://semver.org/). While pre-1.0, minor versions may include breaking changes.

## [0.2.8-ble.0] - 2026-12-24

### Added

- macOS Bluetooth transport for the MelGeek MADE90. A small CoreBluetooth
  helper (`native/macos/dsh-aura-ble-bridge`, universal arm64 + x86_64) exposes
  the vendor GATT service `0x3854`, write endpoint `0x3855`, and notify
  endpoint `0x3856` to the Node Host. It reuses the existing MelGeek MG packet
  codec/lighting driver.
- BLE transport status (`ble`), `BLE` marker in `aura_control` device output,
  and Bluetooth / Raw HID generic labels in Settings.
- BLE writes use acknowledged GATT writes for control commands and
  `writeWithoutResponse` for colour chunks, with a 15 FPS BLE animation cap.

### Fixed

- Recognise a MADE90 vendor Raw HID interface exposed as `0x303a:0x8360`
  after a connection-mode switch and drive it with the non-wireless protocol.
- Keep the 2.4GHz receiver path working when the keyboard is in Bluetooth
  mode: prefer the live BLE GATT device and ignore the receiver's stale Raw HID
  candidate.

## [0.2.7] - 2026-12-13

### Added

- Logitech G PRO X TKL RAPID (`0x046D:0xC35B`) HID++ 2.0 driver: whole-keyboard firmware steady/breath status lighting through `0x8071`.
- Logitech status lighting uses the keyboard firmware Fixed/Breathing effects (`steady` / `breath`) with per-state colours; the host writes `0x8071` only when the semantic colour or speed changes instead of streaming per-key `0x8081` frames.
- Debounce Logitech firmware-breathing colour changes (quantised RGB + 250ms stability) and apply them at the next breathing trough, so preview flashes and state changes do not restart the effect at a bright phase.
- Logitech onboard-mode gating and profile restore: only take over while the keyboard runs its onboard profile, skip host-layer ownership (G HUB or another process), and reactivate the saved onboard profile with `0x8101 fn9 Configure` on release so the onboard lighting returns.
- Show a persistent "Host lighting layer active: takeover skipped" hint in Settings and `aura_control status` when the host lighting layer is owned by G HUB or another process (host and WebHID channels).
- Open macOS vendor HID interfaces non-exclusively so G HUB keeps seeing the keyboard while dsh-aura owns it.
- Windows support for the Logitech driver. Windows lists the HID++ short (`0x10`, usage `0x01`) and long (`0x11`, usage `0x02`) reports as two top-level collections with separate device paths, rejects a write whose size does not match the collection, and answers every request with a long report. Enumeration now merges the two collections into one port, routes short/long writes to the matching collection, and merges input from both; the WebHID adapter applies the same grouping when the browser exposes the long collection as a separate device. Hardware smoke-tested on Windows 11 with `node-hid`.
- Linux permission diagnostics: when a supported keyboard is enumerated but its `/dev/hidraw` node cannot be opened (`EACCES`), Settings, `aura_control status`, and `npm run doctor` now show the exact udev rule for the detected device with a copy button; `npm run udev -- --install` writes it through `sudo`, verifies the node is openable as the invoking user, and retries the udev reload once (udevd occasionally processes the first `change` trigger with the previous rule set), warning when the `plugdev` group does not exist. Rules are scoped to the HID vendor collection's USB interface, so the keyboard's input collections stay root-only. Idle rescans probe newly detected devices with an open/close so a permission failure surfaces before the first takeover, and a fixed rule clears the hint without waiting for a live program.

### Changed

- Lower the `engines.dsh` floor from `0.2.2-rc.5` to `0.2.2-rc.1`. The old floor tracked the tested build, not a required API: every contract this plugin uses already exists in `0.2.2-rc.1` — `configEditor.edit(entry, change)`, `connection.fetch.register` with `requestBody: 'buffered'`, `tools.register` with `parameters` / `output.render` / `isConcurrencySafe`, the client `slots.register` options for `settings.section` and `settings.section.icon`, `locale.register` / `locale.bind`, and the loader's `Schema.volatile()` + `loader/volatile-update` in-place commit path. `0.2.2-rc.5` stays the hardware-tested build.
- `NodeHidPort` now owns one or more collection handles instead of a single handle (Windows HID++ short/long split); construct ports through `discoverNodeHidPorts()` rather than instantiating the adapter directly.

### Fixed

- The Logitech turn-end cue could be invisible: the board kept breathing the previous state colour and then handed back to onboard lighting without ever showing the green completion flash/ending. Live `complete` flashes and `green`/`amber` endings were still routed through the 250ms colour debounce and the wait-for-breathing-trough, but the breathing period is 3s, so whenever the turn ended far from a trough the cue was replaced by the idle black before it could be written. Every active cue (alert, completion flash, ending) is now painted immediately as one static firmware effect, and `commitEffect` records steady motion so the base breathing returns immediately when the cue ends. The controller now passes the active `ending` (and its id) to drivers, gated exactly like `flash`, so firmware-effect devices can paint it and then release the cue colour. The completion cue survives a cold preview too, and `preview` `completed` now paints the same static green as the live cue. Waking from the idle black frame now paints the first state colour immediately instead of waiting for the black commit's breathing trough, so the next prompt lights up at once.
- Logitech breathing colours could get stuck on the previous state colour over the browser WebHID channel. The breathing sweep rounds the RGB bytes, so a colour sitting on a 16-step quantisation boundary (purple is one) flipped its quantised key every frame; the 250ms stability window restarted each time and the new colour was never written — switching "thinking" (blue) to "orchestrating" (purple) stayed blue forever. Near-equal normalised colours (within 12 bytes) now count as the same firmware effect for stability and for the already-painted check, so the debounce completes and a wobble no longer restarts the breathing.
- The WebHID controller now receives the Host's preview flag in the lighting snapshot. A remote browser replays the Host's effective program, but without the flag its drivers treated a Settings/`aura_control` preview as an ordinary state change: the Logitech driver kept the 3s live breathing period and the 250ms colour debounce instead of the 1.5s preview period and the immediate swap, so test plays lagged or appeared to do nothing compared with the local `node-hid` channel.
- Linux udev rules combined `ATTRS` from two sysfs levels (`idVendor`/`idProduct` on the USB device, `bInterfaceNumber` on its interface child). udev's `ATTRS` lookup is sticky — all attributes in one rule must resolve at the same level — so the interface-scoped rule never matched and the node stayed `root:root` while a broader probe rule could over-grant neighbouring collections. Rules are now emitted as a USB identity marker plus a scoped permission rule; the copy-paste installer also retriggers once and prints the node permissions.
- The copy-paste udev hint could appear to do nothing on the first `change` event: a udev worker forked before the reload can still evaluate the previous rule set, so the node kept `root:root`. The generated command now retriggers once (with `udevadm settle`), prints the node permissions, and Settings explains the retry; `npm run udev -- --install` already verified and retried.
- The README Linux `udev` example omitted the Logitech vendor id and relied on `TAG+="uaccess"` alone, which never applies to headless SSH sessions (no logind seat). Document the interface-scoped Logitech rule and the `GROUP="plugdev"` fallback that works over SSH.
- Logitech status lighting: render `error` / `attention` alerts as an immediate static firmware effect instead of waiting for the 250ms colour debounce and the next breathing trough, which outlasted a 0.2-1.1s flash and made the alert invisible. The device presentation holds the alert long enough to read, and `preview` prewarms the HID handle so a cold takeover cannot finish after the flash is over.
- Pass a flash to drivers only while it is still playing. The program's `flash` field survives until the next program event, so a firmware-effect device kept the static alert colour for the whole preview/program and the sustained amber breathing never appeared; the driver now switches back to the base effect as soon as the alert ends.
- Harden Logitech profile discovery with a CRC32-validated user directory and a dynamic-length fallback, so a torn or resized directory is skipped instead of activating a wrong profile.
- Keep the vendor-yield cooldown from freezing rendering of other devices that already have an active sink.
- Report configuration persistence truthfully: return `queued` until `configEditor.edit` resolves, surface editor rejections and a `persist` status block, retry transient write failures, and keep pending writes across disable/reload.
- Write only the fields changed during the current debounce window so an external edit made by another writer is not overwritten by the plugin's stale full snapshot.
- Persist discrete controls (`enabled`, `transportMode`, `driverId`, `zones`, `colorMode`, `motion`) and `aura_control configure` before the call returns; continuous sliders keep the debounce.

## [0.2.6] - 2026-12-07

### Fixed

- Raise the `@deepseek-ai/schemastery` floor to `^3.19.0`. The previous `^3.18.1` range admitted 3.18.1/3.18.2, whose `Schema` has no `.volatile()`; a profile whose lockfile still resolved 3.18.2 failed at import with `TypeError: Schema.boolean(...).default(...).volatile is not a function`, leaving `dsh-aura` unmounted (`fiberPhase: null`). Fresh installs that already resolved 3.19.0 are unaffected.

## [0.2.5] - 2026-12-07

### Added

- Chinese README is now the default; English remains available as `README.en.md`.
- Tag-triggered npm release workflow with provenance and a duplicate-version guard.

### Changed

- Installation docs lead with the npm package name; local checkout and GitHub install remain fallbacks.

## [0.2.4] - 2026-12-06

### Added

- CI workflow: Linux/macOS/Windows test matrix, browser bundle sync check, and lighting invariant replay.
- Pull request template and `.gitattributes` LF normalization.

### Fixed

- Align `engines.node` with the JSON import attribute floor (`>=20.10.0`) and narrow `engines.dsh` to the tested `>=0.2.2-rc.5 <0.3.0` range.
- Hand the keyboard back through `driver.release()` before closing when a write fails, and guarantee the port is closed even when the release throws.
- Wait for an in-flight HID write before releasing or fading, serialize concurrent releases, and make `scanNow()` wait for an in-flight release.
- Close the HID handle when a takeover handshake fails, so sleep/wake retries can re-acquire the device.
- Widen the idle-release test window to avoid CI flakiness.

## [0.2.3] - 2026-12-05

### Fixed

- Breath rendering and preview output now match the real hardware.

## [0.2.1] - 2026-12-05

### Added

- Fade into and out of idle with a warm hand-off instead of a hard cut.
- Interactive lighting simulator (`npm run simulate`).

## [0.2.0] - 2026-12-05

### Added

- Event-driven lighting language: base tone, one-shot flash, and batch ending.
- Device-independent 2 x 3 presentation matrix: `colorMode` (`single` / `state`) and `motion` (`steady` / `breath` / `flow`).
- Settings page for colour mode, motion, single colour, brightness, animation FPS, and rhythm scales.
- Browser WebHID passthrough for remote SSH hosts.

### Changed

- Driver capabilities now declare `color` / `layout` / `motions` / `flowStyles`.

### Removed

- Legacy shader exports (`ShaderMixer`, `sampleShaderRgb`, `renderShaderFrame`, `samplePreviewStrip`).
- The `idleBehavior` config value; idle always releases the keyboard.

## [0.1.0] - 2026-12-04

### Added

- Initial release with MelGeek MADE90 (2.4GHz and wired) and generic QMK/VIA Raw HID support.
