/**
 * Logitech HID++ 2.0 driver for the G PRO X TKL RAPID (0x046D:0xC35B).
 *
 * The keyboard exposes its RGB through two vendor features:
 *   0x8071 RGB_EFFECTS       - one firmware cluster; static / breathing / cycle...
 *   0x8101 PROFILE_MANAGEMENT - host mode (0x05) / firmware mode (0x03)
 *
 * dsh-aura treats the whole keyboard as a single virtual lamp: the status colour
 * is rendered into 0x8071's static effect.  When G HUB is running it already
 * owns the 0x8071 software-control flags; the driver borrows those exact flags
 * and gives them back on release.  It also paints black before handing back, so
 * a preview colour never sticks and G HUB keeps working without a replug.
 *
 * Pure ECMAScript + Uint8Array, so the same code runs over node-hid and WebHID.
 */

export const LOGITECH_VENDOR_ID = 0x046d
export const LOGITECH_PRO_X_TKL_RAPID_PID = 0xc35b
export const HIDPP_USAGE_PAGE = 0xff00
export const HIDPP_USAGE = 0x01
export const HIDPP_SHORT_REPORT_ID = 0x10
export const HIDPP_LONG_REPORT_ID = 0x11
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

async function findStaticEffectIndex(session) {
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
    const effectId = (info[5] << 8) | info[6]
    if (effectId === HIDPP_STATIC_EFFECT_ID) return effectIndex
  }
  return 1
}

/** Fire-and-forget static frame.  The render loop must not wait for an ACK. */
async function writeStatic(session, r, g, b) {
  const swId = 0x0f
  const args = staticEffectArgs(session.staticEffectIndex, r, g, b)
  await session.port.writeOutput(
    HIDPP_LONG_REPORT_ID,
    encodeHidppPayload(session.featureIndex, HIDPP_FN_SET_EFFECT, swId, args),
  )
}

/** Static frame with a matching ACK read, used by acquire/release. */
async function writeStaticAndWait(session, r, g, b) {
  const args = staticEffectArgs(session.staticEffectIndex, r, g, b)
  await request(session, HIDPP_LONG_REPORT_ID, session.featureIndex, HIDPP_FN_SET_EFFECT, args)
}

export function createLogitechHidppDriver() {
  const lamps = Object.freeze([
    Object.freeze({ id: 0, zone: 'ambient', u: 0.5, v: 0.5 }),
  ])

  return {
    id: 'logitech-hidpp',
    displayName: 'Logitech G PRO X TKL RAPID',
    // Hardware smoke-tested on macOS: onboard-mode gating, static colour,
    // fn9 profile restore, and host-mode skip.
    verified: true,
    filters: [{
      vendorId: LOGITECH_VENDOR_ID,
      productId: LOGITECH_PRO_X_TKL_RAPID_PID,
      usagePage: HIDPP_USAGE_PAGE,
      usage: HIDPP_USAGE,
      linuxInterface: 2,
    }],
    capabilities: {
      zones: ['ambient'],
      defaultZones: ['ambient'],
      color: true,
      layout: 'point',
      motions: ['steady', 'breath'],
      flowStyles: [],
      maxFps: 15,
      keepAliveMs: null,
    },
    presentation: {
      defaultColorMode: 'state',
      defaultMotion: 'breath',
      defaultSingleColor: '#FFD9A0',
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

    getLamps() {
      return lamps
    },

    async acquire(port) {
      const session = {
        port,
        swId: 0,
        featureIndex: 0,
        profileIndex: 0,
        staticEffectIndex: 1,
        previous: { control: 0, events: 0 },
        vendorProfile: null,
        lastRgb: null,
        lastWriteAt: 0,
      }
      let claimed = false
      try {
        await drainInput(port)
        session.featureIndex = await findFeatureIndex(session, HIDPP_FEATURE_RGB_EFFECTS)
        if (!session.featureIndex) {
          throw new Error('Logitech keyboard does not expose RGB_EFFECTS (0x8071)')
        }
        session.profileIndex = await findFeatureIndex(session, HIDPP_FEATURE_PROFILE_MANAGEMENT)
        session.previous = await readSwControl(session)

        // Only take over when the keyboard runs its onboard profile.  Mode 0
        // means G HUB (or another vendor app) owns the host lighting layer.
        const mode = await readProfileMode(session)
        if (!mode) return { skipped: true, reason: 'mode-unreadable' }
        if (mode.mode === 0x00) return { skipped: true, reason: 'vendor-host-mode' }
        const vendorProfile = await readUserProfile(session, mode.activeLo)
        if (!vendorProfile) return { skipped: true, reason: 'profile-unreadable' }
        session.vendorProfile = vendorProfile

        session.staticEffectIndex = await findStaticEffectIndex(session)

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

    async render(session, rgbBuffer) {
      if (!session || !rgbBuffer || rgbBuffer.length < 3) return
      const r = rgbBuffer[0]
      const g = rgbBuffer[1]
      const b = rgbBuffer[2]
      const now = Date.now()
      const last = session.lastRgb
      if (
        last &&
        now - session.lastWriteAt < 40 &&
        Math.abs(r - last[0]) <= 2 &&
        Math.abs(g - last[1]) <= 2 &&
        Math.abs(b - last[2]) <= 2
      ) {
        return
      }
      await writeStatic(session, r, g, b)
      session.lastRgb = [r, g, b]
      session.lastWriteAt = now
    },

    async release(session) {
      if (!session) return
      const { port } = session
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
