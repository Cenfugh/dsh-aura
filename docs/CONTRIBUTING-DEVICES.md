# Contributing New Keyboards & Peripherals

`dsh-aura` separates the **2×3 presentation matrix**, **protocol codecs**, and **declarative device profiles** so you can add hardware support in ~15 minutes without touching DSH internals or React UI code.

> **Sanitization**: never commit the raw Hive cache, `chipId`, serial numbers, MAC addresses, or personal paths. The profile extractor strips known identifying fields, but review the generated JSON diff before committing.

---

## Path A: Same Protocol Family (JSON Profile + Registry Entry)

If your keyboard uses the MelGeek Hive `0x0F` Raw HID protocol (such as MADE68 Ultra, MADE84 Pro, REAL67, etc.):

1. Open the MelGeek Hive desktop/cached layout once so its lamp geometry is cached locally, then run our sanitizer script:
   ```bash
   npm run extract-profile -- --id melgeek-made68-ultra --name "MelGeek MADE68 Ultra"
   ```
   - The script normalizes all lamp coordinates into `(u, v) ∈ [0, 1]` and **automatically strips `chipId`, serial numbers, and personal metadata**.
2. Edit the generated `src/core/drivers/profiles/<id>.json` to fill in `wirelessProductIds` and/or `wiredProductIds` (from the USB descriptor, Hive, or `lsusb` / `system_profiler`).
3. Register the profile in `src/core/drivers/registry.js`; `npm run doctor` only prints devices that already have a matching driver.
4. After registering, run `npm run doctor` to confirm the VID/PID and update the JSON if needed, then:
   ```bash
   npm run build
   npm test
   npm run smoke
   ```
5. Paste the terminal output of `npm run smoke` into your Pull Request description! (If you generated the profile from public specs without physical hardware on hand, pass `--unverified` so `"verified": false` is recorded accurately.)

---

## Path B: New Vendor Protocol (Single Pure-JS Driver PR)

To add a brand-new vendor protocol (for example Wooting, Razer, Keychron Hall-Effect, or a USB status light):

1. Create `src/core/drivers/<vendor>.js` using **only standard ECMAScript and `Uint8Array`** (no `node:fs`, no `node-hid`, no `window` globals — this guarantees your driver works on both local `node-hid` and remote SSH `WebHID` automatically!).
2. Implement the `LightingDriver` contract:
   ```js
   export function createMyVendorDriver() {
     return {
       id: 'my-vendor-board',
       displayName: 'My Vendor Board',
       verified: true,
       filters: [{ vendorId: 0x1234, usagePage: 0xff00, usage: 0x01, linuxInterface: 1 }],
       capabilities: {
         zones: ['ambient'],
         defaultZones: ['ambient'],
         color: true,                 // false for monochrome hardware
         layout: 'line',              // point | line | area (or let the core infer it)
         motions: ['steady', 'breath', 'flow'],
         flowStyles: ['wave', 'sweep', 'comet', 'converge'],
         maxFps: 20,
         keepAliveMs: null,           // or e.g. 900 if firmware times out back to onboard mode
       },
       // Optional: palette / per-state rhythm / flash & ending defaults.
       presentation: {
         defaultColorMode: 'state',
         defaultMotion: 'flow',
         defaultSingleColor: '#FFD9A0',
         // Partial overrides merge over the built-in rhythm defaults. Large
         // diffused lightboxes need a deeper, slightly faster breath than a
         // single LED to read as "breathing".
         stateStyles: {
           streaming: { breath: { hz: 0.16, amplitude: 0.35 } },
         },
       },
       match(desc) {
         return desc.vendorId === 0x1234 && desc.usagePage === 0xff00
       },
       getLamps(activeZones) {
         // Return normalized u, v in [0, 1]
         return [{ id: 0, zone: 'ambient', u: 0.0, v: 0.5 }, { id: 1, zone: 'ambient', u: 1.0, v: 0.5 }]
       },
       async acquire(port, activeZones) {
         // Optional handshake via port.writeOutput(reportId, bytes) or port.sendFeature(...)
         return { port }
       },
       async render(session, rgbBuffer) {
         // Encode `rgbBuffer` (lamps.length * 3 bytes) and send via `session.port`
       },
       async release(session) {
         // Restore onboard lighting if supported, then always close `session.port`
         await session.port.close()
       },
     }
   }
   ```
3. Register the new factory in `src/core/drivers/registry.js` (the registry is explicit; there is no directory auto-discovery).
4. Add offline packet assertions in `test/run.mjs` using `MockHidPort` so CI can validate packet lengths, checksums, and clean release without physical hardware attached.
5. Run `npm run build && npm test` before opening your PR.

> The 2 × 3 presentation matrix (`single`/`state` × `steady`/`breath`/`flow`) lives in `src/core/lighting.js`. A driver only declares capabilities, lamp geometry and optional presentation defaults; it never implements a semantic state machine.

> **Windows top-level collections**: Windows exposes each HID top-level collection as its own device path, so a vendor interface that uses short and long report ids (Logitech HID++ `0x10`/`0x11`) shows up as two collections. The `node-hid` and WebHID port adapters group sibling collections of one interface into a single port, route `writeOutput(reportId, ...)` to the collection that accepts that report size, and merge input from every collection. A driver only ever sees the primary descriptor, so `port.writeOutput(...)` / `port.readInput(...)` keep working unchanged.

## Verification expectations

- Set `"verified": true` only after testing the profile or driver on the physical device; protocol-only support stays `false`.
- Run `npm run build && npm test && npm run simulate:check` before opening a PR, and commit the regenerated `client.js`.
- Do not include vendor-private tools, firmware dumps, device serial numbers, or unredacted capture files in a PR.
- See [CONTRIBUTING.md](../CONTRIBUTING.md) for the general workflow.
