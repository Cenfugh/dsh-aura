/**
 * Logitech HID++ 2.0 driver for the G PRO X TKL RAPID (0x046D:0xC35B).
 *
 * The keyboard exposes its RGB through two vendor features:
 *   0x8071 RGB_EFFECTS       - one firmware cluster; static / breathing / cycle...
 *   0x8101 PROFILE_MANAGEMENT - host mode (0x05) / firmware mode (0x03)
 *
 * dsh-aura uses the keyboard's firmware effect engine for status lighting:
 * steady maps to the Fixed effect, breath maps to Breathing with the state
 * colour and a period derived from breathScale.  The host writes 0x8071 only
 * when the semantic colour or speed changes; there is no per-frame 0x8081
 * streaming.
 *
 * When G HUB is running it already owns the 0x8071 software-control flags; the
 * driver borrows those exact flags and gives them back on release.  It also
 * paints black before handing back, so a preview colour never sticks and G HUB
 * keeps working without a replug.
 *
 * Pure ECMAScript + Uint8Array, so the same code runs over node-hid and WebHID.
 *
 * Transport note: the vendor interface exposes HID++ over two top-level
 * collections — usage 0x01 for short (0x10) reports and usage 0x02 for long
 * (0x11) reports.  Linux hidraw and macOS IOHIDDevice hand both report ids to a
 * single handle, but Windows enumerates each collection as its own device path
 * and rejects a write whose size does not match that collection.  Port adapters
 * therefore route short/long writes to the matching collection and merge the
 * replies (the firmware answers every request as a long report, so a short
 * request's reply only shows up on the long collection there).
 */

import {
  HIDPP_LONG_REPORT_ID,
  HIDPP_SHORT_REPORT_ID,
  HIDPP_USAGE_LONG,
  HIDPP_USAGE_PAGE,
  HIDPP_USAGE_SHORT,
} from '../hidpp-transport.js'

export const LOGITECH_VENDOR_ID = 0x046d
export const LOGITECH_PRO_X_TKL_RAPID_PID = 0xc35b

export {
  HIDPP_LONG_REPORT_ID,
  HIDPP_SHORT_REPORT_ID,
  HIDPP_USAGE_LONG,
  HIDPP_USAGE_PAGE,
}
/** Vendor collection that accepts HID++ short (0x10) reports. */
export const HIDPP_USAGE = HIDPP_USAGE_SHORT
export const HIDPP_DEVICE_INDEX = 0xff
export const HIDPP_FEATURE_ROOT = 0x0000
export const HIDPP_FEATURE_RGB_EFFECTS = 0x8071
export const HIDPP_FEATURE_PROFILE_MANAGEMENT = 0x8101
export const HIDPP_FN_GET_INFO = 0x00
export const HIDPP_FN_SET_EFFECT = 0x01
export const HIDPP_FN_SW_CONTROL = 0x05
export const HIDPP_FN_PROFILE_MODE = 0x06
export const HIDPP_FN_POWER_MODE = 0x08
export const HIDPP_MODE_HOST = 0x05
export const HIDPP_MODE_FIRMWARE = 0x03
export const HIDPP_STATIC_EFFECT_ID = 0x0001
export const HIDPP_BREATHING_EFFECT_ID = 0x000a

const EFFECT_DEBOUNCE_MS = 250
const TROUGH_WINDOW_MS = 80
const RELEASE_FLUSH_MS = 200
const PREVIEW_MAX_PERIOD_MS = 1500
const COLOR_QUANTIZATION = 16
/** Two normalised colours closer than this are the same firmware effect.
 *  The renderer scales the buffer by the breathing/flow level, so the integer
 *  PWM bytes (and therefore the normalised ratio) wobble by a byte or two from
 *  frame to frame.  Treating that wobble as a colour change would restart the
 *  debounce forever and the keyboard would never leave the previous colour. */
const COLOR_STABILITY_TOLERANCE = 12
/** G PRO X TKL RAPID user profile directory: 5 entries, 56 bytes. */
export const HIDPP_PROFILE_DIR_ADDR = 0x0000
export const HIDPP_PROFILE_DIR_SIZE = 56
export const HIDPP_PROFILE_FN_LOAD = 0x08
export const HIDPP_PROFILE_FN_CONFIGURE = 0x09
export const HIDPP_PROFILE_FN_READ_BUFFER = 0x0c
export const HIDPP_PROFILE_TYPE_LIGHTING = 0x8101
/** CRC32 (IEEE) over the user profile directory. */
let crc32Table = null
function crc32Ieee(bytes) {
  if (!crc32Table) {
    crc32Table = new Uint32Array(256)
    for (let i = 0; i < 256; i++) {
      let c = i
      for (let k = 0; k < 8; k++) {
        c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
      }
      crc32Table[i] = c >>> 0
    }
  }
  let crc = 0xffffffff
  for (let i = 0; i < bytes.length; i++) {
    crc = crc32Table[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

/** Effect marker byte used by the static effect: 0x02 = explicit colour, 0x00 = off/pass-through. */
export const HIDPP_STATIC_FIXED_COLOR = 0x02

/** Build the payload passed to RawHidPort.writeOutput (the report ID is separate). */
export function encodeHidppPayload(featureIndex, functionId, swId, params = []) {
  const payload = new Uint8Array(3 + params.length)
  payload[0] = HIDPP_DEVICE_INDEX
  payload[1] = featureIndex & 0xff
  payload[2] = ((functionId & 0x0f) << 4) | (swId & 0x0f)
  payload.set(params, 3)
  return payload
}

/**
 * Normalize an input report from either transport.  node-hid returns the HID++
 * report ID as byte 0; WebHID strips it and only exposes the payload.
 */
export function normalizeHidppReport(report) {
  if (!report || report.length < 4) return null
  if (report[0] === HIDPP_SHORT_REPORT_ID || report[0] === HIDPP_LONG_REPORT_ID) {
    return report.subarray(1)
  }
  return report
}

function staticEffectArgs(staticEffectIndex, r, g, b) {
  const args = new Uint8Array(16)
  args[0] = 0x00 // cluster 0 (the keyboard exposes a single cluster)
  args[1] = staticEffectIndex & 0xff
  args[2] = r & 0xff
  args[3] = g & 0xff
  args[4] = b & 0xff
  args[5] = (r || g || b) ? HIDPP_STATIC_FIXED_COLOR : 0x00
  args[12] = 0x01 // volatile only; never write the onboard profile
  return args
}

async function request(session, reportId, featureIndex, functionId, params, timeoutMs = 300) {
  session.swId = (session.swId % 8) + 1
  const swId = session.swId
  await session.port.writeOutput(reportId, encodeHidppPayload(featureIndex, functionId, swId, params))
  const deadline = Date.now() + timeoutMs
  while (true) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) return null
    const report = await session.port.readInput(Math.min(remaining, 100))
    const response = normalizeHidppReport(report)
    if (!response) continue
    if (response[0] !== HIDPP_DEVICE_INDEX) continue
    if (response[1] !== featureIndex) continue
    if ((response[2] >> 4) !== (functionId & 0x0f)) continue
    if ((response[2] & 0x0f) !== swId) continue
    return response
  }
}

async function drainInput(port, budgetMs = 60) {
  const deadline = Date.now() + budgetMs
  while (Date.now() < deadline) {
    const report = await port.readInput(10)
    if (!report) return
  }
}

async function findFeatureIndex(session, featureId) {
  const params = new Uint8Array([(featureId >> 8) & 0xff, featureId & 0xff, 0x00])
  const response = await request(session, HIDPP_SHORT_REPORT_ID, HIDPP_FEATURE_ROOT, 0x00, params)
  return response ? response[3] : 0
}

async function readSwControl(session) {
  const response = await request(
    session,
    HIDPP_SHORT_REPORT_ID,
    session.featureIndex,
    HIDPP_FN_SW_CONTROL,
    new Uint8Array([0x00, 0x00, 0x00]),
  )
  if (!response) return { control: 0, events: 0 }
  return { control: response[4], events: response[5] }
}

async function writeSwControl(session, control, events) {
  const response = await request(
    session,
    HIDPP_SHORT_REPORT_ID,
    session.featureIndex,
    HIDPP_FN_SW_CONTROL,
    new Uint8Array([0x01, control & 0xff, events & 0xff]),
  )
  return Boolean(response)
}

async function setPowerMode(session, mode) {
  await request(
    session,
    HIDPP_SHORT_REPORT_ID,
    session.featureIndex,
    HIDPP_FN_POWER_MODE,
    new Uint8Array([0x01, mode & 0xff, 0x00]),
  )
}

async function setProfileMode(session, mode) {
  if (!session.profileIndex) return
  // 1-byte FAP payload: OpenRGB uses a short (0x10) report here.  Sending the
  // long form makes the firmware reject/ignore the mode switch on this keyboard.
  await request(
    session,
    HIDPP_SHORT_REPORT_ID,
    session.profileIndex,
    HIDPP_FN_PROFILE_MODE,
    new Uint8Array([mode & 0xff, 0x00, 0x00]),
  )
}

/**
 * Read the current ProfileManagement state.  Reply is [mode, activeFileHi,
 * activeFileLo]; mode 0 is the vendor app's host/software mode.
 */
async function readProfileMode(session) {
  if (!session.profileIndex) return null
  const response = await request(
    session,
    HIDPP_SHORT_REPORT_ID,
    session.profileIndex,
    HIDPP_FN_PROFILE_MODE,
    new Uint8Array([0x00, 0x00, 0x00]),
  )
  if (!response) return null
  return { mode: response[3], activeHi: response[4], activeLo: response[5] }
}

/** Load a profile file into the device buffer and return its bytes. */
async function readProfileFile(session, address, size) {
  // fn8 is a long (0x11) report: its 4 parameter bytes must be padded to the
  // full 16-byte payload or the device rejects the write.
  const args = new Uint8Array(16)
  args[0] = (address >> 8) & 0xff
  args[1] = address & 0xff
  args[2] = (size >> 8) & 0xff
  args[3] = size & 0xff
  const load = await request(
    session,
    HIDPP_LONG_REPORT_ID,
    session.profileIndex,
    HIDPP_PROFILE_FN_LOAD,
    args,
  )
  if (!load) return null
  const out = new Uint8Array(size)
  for (let offset = 0; offset < size; offset += 16) {
    const response = await request(
      session,
      HIDPP_SHORT_REPORT_ID,
      session.profileIndex,
      HIDPP_PROFILE_FN_READ_BUFFER,
      new Uint8Array([(offset >> 8) & 0xff, offset & 0xff, 0x00]),
    )
    if (!response) return null
    const chunk = response.subarray(3, 19)
    out.set(chunk.subarray(0, Math.min(16, size - offset)), offset)
  }
  return out
}

/**
 * Validate a directory header and its checksum.  The directory is
 * [crc32 u32, count, count x 10-byte entry, ff]; the CRC covers bytes 4 to
 * the end.  A torn read (G HUB writing concurrently) fails here and the
 * driver declines takeover rather than activating a wrong profile.
 */
function validateProfileDirectory(dir, size) {
  if (!dir || dir.length < size || size < 6) return 0
  const count = dir[4]
  if (!count || count > 24) return 0
  if (5 + count * 10 + 1 !== size) return 0
  if (dir[size - 1] !== 0xff) return 0
  const expected = (
    (dir[0] << 24)
    | (dir[1] << 16)
    | (dir[2] << 8)
    | dir[3]
  ) >>> 0
  if (crc32Ieee(dir.subarray(4, size)) !== expected) return 0
  return count
}

/**
 * Read the user directory and return the active lighting profile descriptor
 * ({ id, length, crc }) for fn9 activation.  Prefer the known 56-byte RAPID
 * layout, then fall back to a header read so a firmware/G HUB change that
 * resizes the directory is handled instead of blindly activating a profile.
 */
async function readUserProfile(session, activeId) {
  let dir = await readProfileFile(session, HIDPP_PROFILE_DIR_ADDR, HIDPP_PROFILE_DIR_SIZE)
  let count = dir ? validateProfileDirectory(dir, HIDPP_PROFILE_DIR_SIZE) : 0
  if (!count) {
    const head = await readProfileFile(session, HIDPP_PROFILE_DIR_ADDR, 16)
    if (!head) return null
    const headerCount = head[4]
    if (!headerCount || headerCount > 24) return null
    const size = 5 + headerCount * 10 + 1
    dir = await readProfileFile(session, HIDPP_PROFILE_DIR_ADDR, size)
    count = dir ? validateProfileDirectory(dir, size) : 0
  }
  if (!count) return null
  const profiles = []
  for (let i = 0; i < count; i++) {
    const offset = 5 + i * 10
    if (offset + 10 > dir.length) break
    const id = dir[offset]
    const type = (dir[offset + 1] << 8) | dir[offset + 2]
    const length = dir[offset + 4]
    const crc = (
      (dir[offset + 5] << 24)
      | (dir[offset + 6] << 16)
      | (dir[offset + 7] << 8)
      | dir[offset + 8]
    ) >>> 0
    const location = dir[offset + 9]
    if (type === HIDPP_PROFILE_TYPE_LIGHTING) profiles.push({ id, location, length, crc })
  }
  // fn6 sometimes reports the profile location (0x08/0x09/0x0a) instead of the
  // logical file id (1/2/3).  Match either; never guess by activating the
  // first lighting profile.
  return profiles.find(profile => profile.id === activeId || profile.location === activeId) || null
}

/**
 * fn9 Configure activates a stored profile and reloads its lighting records.
 * This is the command that actually restores the onboard effect after a
 * 0x8071 takeover; switching the mode bit alone does not.
 */
async function activateProfile(session, profile) {
  if (!session.profileIndex || !profile) return
  const args = new Uint8Array(16)
  args[0] = 0x81
  args[1] = 0x01
  args[2] = 0x01
  args[3] = 0x00
  args[4] = profile.id & 0xff
  args[5] = 0x00
  args[6] = profile.length & 0xff
  args[7] = (profile.crc >>> 24) & 0xff
  args[8] = (profile.crc >>> 16) & 0xff
  args[9] = (profile.crc >>> 8) & 0xff
  args[10] = profile.crc & 0xff
  await request(session, HIDPP_LONG_REPORT_ID, session.profileIndex, HIDPP_PROFILE_FN_CONFIGURE, args)
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function findStaticEffectIndex(session) {
  const index = await findEffectIndex(session, HIDPP_STATIC_EFFECT_ID)
  return index >= 0 ? index : 1
}

async function findEffectIndex(session, effectId) {
  const cluster = await request(
    session,
    HIDPP_SHORT_REPORT_ID,
    session.featureIndex,
    HIDPP_FN_GET_INFO,
    new Uint8Array([0x00, 0xff, 0x00]),
  )
  const effects = cluster ? cluster[7] : 0
  for (let effectIndex = 0; effectIndex < Math.min(effects, 16); effectIndex++) {
    const info = await request(
      session,
      HIDPP_SHORT_REPORT_ID,
      session.featureIndex,
      HIDPP_FN_GET_INFO,
      new Uint8Array([0x00, effectIndex, 0x00]),
    )
    if (!info) continue
    const id = (info[5] << 8) | info[6]
    if (id === effectId) return effectIndex
  }
  return -1
}

function normalizeEffectColor(r, g, b) {
  const max = Math.max(r, g, b)
  if (max < 8) return { r: 0, g: 0, b: 0 }
  const scale = 255 / max
  return {
    r: Math.round(r * scale),
    g: Math.round(g * scale),
    b: Math.round(b * scale),
  }
}

function breathingEffectArgs(effectIndex, r, g, b, periodMs, intensity) {
  const args = new Uint8Array(16)
  args[0] = 0x00
  args[1] = effectIndex & 0xff
  args[2] = r & 0xff
  args[3] = g & 0xff
  args[4] = b & 0xff
  args[5] = (periodMs >> 8) & 0xff
  args[6] = periodMs & 0xff
  // Waveform is ignored by this firmware; period is the only usable knob.
  args[7] = 0x01
  args[8] = Math.max(1, Math.min(100, Math.round(intensity))) & 0xff
  args[12] = 0x01 // volatile only
  return args
}

function untilTrough(session, nowMs) {
  if (session.breathingPeriod <= 0) return 0
  const elapsed = nowMs - session.breathingSetAt
  const phase = ((elapsed % session.breathingPeriod) + session.breathingPeriod) % session.breathingPeriod
  return phase < 1 ? 0 : session.breathingPeriod - phase
}

function colorNear(a, b) {
  if (!a || !b) return false
  return Math.max(
    Math.abs(a.r - b.r),
    Math.abs(a.g - b.g),
    Math.abs(a.b - b.b),
  ) <= COLOR_STABILITY_TOLERANCE
}

function clearPending(session) {
  session.pendingKey = null
  session.pendingArgs = null
  session.pendingShape = null
  session.pendingColor = null
  session.pendingSince = 0
}

async function commitEffect(session, args, key, motion, effectPeriod, shape = null, color = null) {
  await request(session, HIDPP_LONG_REPORT_ID, session.featureIndex, HIDPP_FN_SET_EFFECT, args)
  session.lastEffect = key
  session.lastMotion = motion
  session.lastShape = shape
  session.lastColor = color
  session.breathingSetAt = Date.now()
  session.breathingPeriod = effectPeriod
  clearPending(session)
}

/** Static frame with a matching ACK read, used by acquire/release. */
async function writeStaticAndWait(session, r, g, b) {
  const args = staticEffectArgs(session.staticEffectIndex, r, g, b)
  await request(session, HIDPP_LONG_REPORT_ID, session.featureIndex, HIDPP_FN_SET_EFFECT, args)
}

export function createLogitechHidppDriver() {
  // Physical TKL ANSI layout.  The zone ids come from OpenRGB's
  // hidpp20_key_name_to_zone map; x is a keyboard column, row is the physical
  // row.  They describe the board for getLamps() and the status/average colour;
  // the firmware effect itself paints the whole board.
  const KEY_ROWS = [
    // top strip (Brightness / Play/Pause / Next)
    [[150, 15.5], [152, 16.5], [154, 17.5]],
    // F row
    [[38, 0], [55, 2], [56, 3], [57, 4], [58, 5], [59, 6], [60, 7], [61, 8],
      [62, 9], [63, 10], [64, 11], [65, 12], [66, 13],
      [67, 15.5], [68, 16.5], [69, 17.5]],
    // digits row
    [[50, 0], [27, 1], [28, 2], [29, 3], [30, 4], [31, 5], [32, 6], [33, 7],
      [34, 8], [35, 9], [36, 10], [42, 11], [43, 12], [39, 13.5],
      [70, 15.5], [71, 16.5], [72, 17.5]],
    // Q row
    [[40, 0], [17, 1.5], [23, 2.5], [5, 3.5], [18, 4.5], [20, 5.5], [25, 6.5],
      [21, 7.5], [9, 8.5], [15, 9.5], [16, 10.5], [44, 11.5], [45, 12.5],
      [46, 13.5], [73, 15.5], [74, 16.5], [75, 17.5]],
    // A row
    [[54, 0], [1, 1.7], [19, 2.7], [4, 3.7], [6, 4.7], [7, 5.7], [8, 6.7],
      [10, 7.7], [11, 8.7], [12, 9.7], [48, 10.7], [49, 11.7], [37, 12.7]],
    // Z row
    [[105, 0], [26, 2.2], [24, 3.2], [3, 4.2], [22, 5.2], [2, 6.2], [14, 7.2],
      [13, 8.2], [51, 9.2], [52, 10.2], [53, 11.2], [109, 12.2], [79, 16.5]],
    // bottom row
    [[104, 0], [107, 1.3], [106, 2.3], [41, 3.3], [110, 8.3], [111, 9.3],
      [98, 10.3], [108, 11.3], [77, 15.5], [78, 16.5], [76, 17.5]],
  ]
  let nextLampId = 0
  const lamps = Object.freeze(KEY_ROWS.flatMap((row, rowIndex) =>
    row.map(([hwZone, x]) => Object.freeze({
      id: nextLampId++,
      zone: 'ambient',
      u: x / 18.5,
      v: rowIndex / (KEY_ROWS.length - 1),
      hwZone,
    })),
  ))

  return {
    id: 'logitech-hidpp',
    displayName: 'Logitech G PRO X TKL RAPID',
    // Hardware smoke-tested on macOS and Windows: onboard-mode gating, firmware
    // Fixed/Breathing status effects, fn9 profile restore, host-mode skip.
    verified: true,
    filters: [
      {
        vendorId: LOGITECH_VENDOR_ID,
        productId: LOGITECH_PRO_X_TKL_RAPID_PID,
        usagePage: HIDPP_USAGE_PAGE,
        usage: HIDPP_USAGE,
        linuxInterface: 2,
      },
      {
        // Windows exposes the long-report collection as a separate WebHID
        // device; the picker needs this filter for the browser channel.
        vendorId: LOGITECH_VENDOR_ID,
        productId: LOGITECH_PRO_X_TKL_RAPID_PID,
        usagePage: HIDPP_USAGE_PAGE,
        usage: HIDPP_USAGE_LONG,
      },
    ],
    capabilities: {
      zones: ['ambient'],
      defaultZones: ['ambient'],
      color: true,
      layout: 'area',
      motions: ['steady', 'breath'],
      flowStyles: [],
      maxFps: 15,
      keepAliveMs: null,
    },
    presentation: {
      defaultColorMode: 'state',
      defaultMotion: 'breath',
      defaultSingleColor: '#FFD9A0',
      // The firmware paints one effect at a time and a flash becomes a static
      // colour swap, so give alerts enough hold time to read on a
      // whole-keyboard light (and to survive a cold takeover).
      flashStyles: {
        error: { durationMs: 600 },
        attention: { durationMs: 300 },
      },
    },

    match(desc) {
      if (!desc) return false
      if (desc.vendorId !== LOGITECH_VENDOR_ID || desc.productId !== LOGITECH_PRO_X_TKL_RAPID_PID) {
        return false
      }
      if (desc.usagePage === HIDPP_USAGE_PAGE && desc.usage === HIDPP_USAGE) return true
      // Linux hidraw fallback when the usage descriptors are not parsed.
      return desc.usagePage === 0 && desc.interfaceNumber === 2
    },

    getLamps(activeZones) {
      if (!activeZones || activeZones.has('ambient')) return lamps
      return []
    },

    async acquire(port) {
      const session = {
        port,
        swId: 0,
        featureIndex: 0,
        profileIndex: 0,
        staticEffectIndex: 1,
        breathingIndex: -1,
        lastEffect: null,
        lastMotion: null,
        lastShape: null,
        lastColor: null,
        cueId: null,
        breathingSetAt: 0,
        breathingPeriod: 0,
        pendingKey: null,
        pendingArgs: null,
        pendingShape: null,
        pendingColor: null,
        pendingSince: 0,
        previous: { control: 0, events: 0 },
        vendorProfile: null,
      }
      let claimed = false
      try {
        await drainInput(port)
        session.featureIndex = await findFeatureIndex(session, HIDPP_FEATURE_RGB_EFFECTS)
        if (!session.featureIndex) {
          throw new Error(
            'Logitech keyboard did not answer the HID++ handshake (RGB_EFFECTS 0x8071); '
            + 'wake it with a key press and, in a Windows browser, authorize both HID++ collections, then rescan',
          )
        }
        session.profileIndex = await findFeatureIndex(session, HIDPP_FEATURE_PROFILE_MANAGEMENT)
        session.previous = await readSwControl(session)

        // Only take over when the keyboard runs its onboard profile.  Mode 0
        // means G HUB (or another vendor app) owns the host lighting layer.
        const mode = await readProfileMode(session)
        if (!mode) return { skipped: true, reason: 'mode-unreadable' }
        if (mode.mode === 0x00) return { skipped: true, reason: 'host-layer-active' }
        const vendorProfile = await readUserProfile(session, mode.activeLo)
        if (!vendorProfile) return { skipped: true, reason: 'profile-unreadable' }
        session.vendorProfile = vendorProfile

        session.staticEffectIndex = await findStaticEffectIndex(session)
        session.breathingIndex = await findEffectIndex(session, HIDPP_BREATHING_EFFECT_ID)

        // Reuse the vendor app's own control/event flags when it already owns
        // the device.  Claiming a different set would disturb G HUB's session.
        const control = session.previous.control || 0x03
        const events = session.previous.control ? session.previous.events : 0x00
        if (!(await writeSwControl(session, control, events))) {
          throw new Error('Logitech keyboard did not acknowledge software control')
        }
        claimed = true
        await setPowerMode(session, 1)
        await setProfileMode(session, HIDPP_MODE_HOST)

        // Black base until the first effect write.
        await writeStaticAndWait(session, 0, 0, 0)
        return session
      } catch (err) {
        if (claimed) {
          // Never leave the keyboard claimed with a half-applied preview.
          try {
            await writeStaticAndWait(session, 0, 0, 0)
            await writeSwControl(session, 0, 0)
            try { await setProfileMode(session, HIDPP_MODE_FIRMWARE) } catch { /* best effort */ }
            try { await activateProfile(session, session.vendorProfile) } catch { /* best effort */ }
            if (session.previous.control) {
              await writeSwControl(session, session.previous.control, session.previous.events)
            }
          } catch { /* link went away */ }
        }
        throw err
      }
    },

    async render(session, rgbBuffer, options = {}) {
      if (!session || !rgbBuffer || rgbBuffer.length < 3) return
      const count = Math.floor(rgbBuffer.length / 3)
      let avgR = 0
      let avgG = 0
      let avgB = 0
      for (let i = 0; i < count; i++) {
        avgR += rgbBuffer[i * 3]
        avgG += rgbBuffer[i * 3 + 1]
        avgB += rgbBuffer[i * 3 + 2]
      }
      const normalized = normalizeEffectColor(
        Math.round(avgR / count),
        Math.round(avgG / count),
        Math.round(avgB / count),
      )
      const rawBrightness = Number(options.brightness)
      const brightness = Number.isFinite(rawBrightness)
        ? Math.max(0, Math.min(100, Math.round(rawBrightness)))
        : 100
      const motion = options.motion === 'steady' ? 'steady' : 'breath'

      // Quantise the representative colour.  The preview breathes/flashes the
      // buffer every frame, so an exact RGB comparison would rewrite 0x8071
      // constantly and restart the firmware breathing.
      const qr = Math.min(255, Math.round(normalized.r / COLOR_QUANTIZATION) * COLOR_QUANTIZATION)
      const qg = Math.min(255, Math.round(normalized.g / COLOR_QUANTIZATION) * COLOR_QUANTIZATION)
      const qb = Math.min(255, Math.round(normalized.b / COLOR_QUANTIZATION) * COLOR_QUANTIZATION)

      // One-shot cues (alerts, the completion flash, and the green/amber ending)
      // are 0.2-1.4 s of full-field colour.  The firmware engine paints one
      // static effect at a time, and the trough wait below can be a whole 3 s
      // breathing period away, so deferring a cue means it is often never
      // written at all: the board keeps breathing the previous base colour and
      // the turn-end cue is invisible.  Paint every active cue immediately as a
      // static colour; commitEffect records motion 'steady', so the base state
      // is restored immediately (not after a trough) once the cue is over.
      const cueKind = options.flash ?? options.ending ?? null
      if (cueKind) {
        // The complete flash and both endings fade in from black. Painting that
        // first frame would blank the board for a frame before the cue appears.
        if (normalized.r + normalized.g + normalized.b === 0) return
        const cueId = options.flash
          ? `flash:${options.flashId ?? options.flash}`
          : `ending:${options.endingId ?? options.ending}`
        if (session.cueId === cueId) return
        const scale = brightness / 100
        const cueArgs = staticEffectArgs(
          session.staticEffectIndex,
          Math.round(qr * scale),
          Math.round(qg * scale),
          Math.round(qb * scale),
        )
        await commitEffect(session, cueArgs, `cue:${cueId}`, 'steady', 0)
        session.cueId = cueId
        return
      }
      session.cueId = null

      let key
      let args
      let shape
      let effectPeriod = 0
      if (motion === 'steady' || session.breathingIndex < 0) {
        const scale = brightness / 100
        const r = Math.round(qr * scale)
        const g = Math.round(qg * scale)
        const b = Math.round(qb * scale)
        args = staticEffectArgs(session.staticEffectIndex, r, g, b)
        key = `steady:${r},${g},${b}`
        // Brightness is baked into the written static colour, so it belongs to
        // the stable "shape" instead of being smoothed away as colour noise.
        shape = `steady:${scale}`
      } else {
        const rawScale = Number(options.scales?.breathScale)
        const scale = Math.max(0.5, Math.min(2, Number.isFinite(rawScale) ? rawScale : 1))
        const configuredPeriod = Math.max(500, Math.min(20000, Math.round(3000 / scale)))
        const period = options.preview
          ? Math.min(configuredPeriod, PREVIEW_MAX_PERIOD_MS)
          : configuredPeriod
        const intensity = Math.max(1, Math.min(100, brightness || 1))
        args = breathingEffectArgs(
          session.breathingIndex,
          qr,
          qg,
          qb,
          period,
          intensity,
        )
        effectPeriod = period
        key = `breath:${qr},${qg},${qb}:${period}:${intensity}`
        shape = `breath:${period}:${intensity}`
      }

      if (session.lastEffect === key) {
        clearPending(session)
        return
      }

      // The normalised colour can wobble by a byte or two while the renderer
      // sweeps the breathing level, which flips the quantised key between two
      // adjacent buckets every frame.  Treat such a near-equal colour as the
      // same effect: adopt the latest key without rewriting 0x8071 (which would
      // restart the firmware effect) and without resetting the debounce.
      const sameEffect = session.lastShape === shape
        && colorNear(normalized, session.lastColor)
      if (sameEffect) {
        session.lastEffect = key
        clearPending(session)
        return
      }

      const now = Date.now()
      const modeChanged = session.lastMotion !== null && session.lastMotion !== motion
      // Waking from an idle black frame is a takeover, not a colour tweak: the
      // firmware breathing period the trough wait would use was started by the
      // black commit, so colouring in there can waste up to a full 3s.
      const lastColor = session.lastColor
      const risingFromBlack = Boolean(
        lastColor && lastColor.r + lastColor.g + lastColor.b === 0,
      )

      if (session.lastEffect === null || modeChanged || risingFromBlack) {
        await commitEffect(session, args, key, motion, effectPeriod, shape, normalized)
        return
      }

      if (options.preview) {
        // Preview skips the stability debounce but still waits for the current
        // breathing to reach its trough, so the swap happens in the dark.
        if (
          motion === 'breath' &&
          session.lastMotion === 'breath' &&
          untilTrough(session, now) > TROUGH_WINDOW_MS
        ) {
          session.pendingArgs = args
          return
        }
        await commitEffect(session, args, key, motion, effectPeriod, shape, normalized)
        return
      }

      // Hold the semantic colour stable, then wait for the next breathing
      // trough so the effect reset is invisible.  A wobbling key must not
      // restart the 250 ms window, or a colour that sits on a quantisation
      // boundary (purple over breath is one) would never be written at all.
      if (session.pendingKey !== key) {
        const pendingMatches = session.pendingShape === shape
          && colorNear(normalized, session.pendingColor)
        session.pendingKey = key
        session.pendingArgs = args
        session.pendingShape = shape
        session.pendingColor = normalized
        if (!pendingMatches) {
          session.pendingSince = now
          return
        }
      }
      if (now - session.pendingSince < EFFECT_DEBOUNCE_MS) return
      if (
        motion === 'breath' &&
        session.lastMotion === 'breath' &&
        untilTrough(session, now) > TROUGH_WINDOW_MS
      ) {
        session.pendingArgs = args
        return
      }
      await commitEffect(session, args, key, motion, effectPeriod, shape, normalized)
    },

    async release(session) {
      if (!session) return
      const { port } = session
      if (session.pendingArgs) {
        try {
          await request(session, HIDPP_LONG_REPORT_ID, session.featureIndex, HIDPP_FN_SET_EFFECT, session.pendingArgs)
          session.pendingArgs = null
          await sleep(RELEASE_FLUSH_MS)
        } catch { /* best effort */ }
      }
      try {
        await writeStaticAndWait(session, 0, 0, 0)
      } catch { /* device may already be asleep */ }
      try {
        // Release software control, return to onboard mode, then activate the
        // stored profile.  fn9 Configure is what reloads the onboard lighting
        // effect; the mode bit alone leaves the keyboard dark.
        await writeSwControl(session, 0, 0)
        if (session.profileIndex) {
          try { await setProfileMode(session, HIDPP_MODE_FIRMWARE) } catch { /* best effort */ }
        }
        try { await activateProfile(session, session.vendorProfile) } catch { /* best effort */ }
        if (session.previous.control) {
          await writeSwControl(session, session.previous.control, session.previous.events)
        }
      } catch { /* device may already be gone */ }
      try { await port.close() } catch { /* already closed */ }
    },
  }
}
