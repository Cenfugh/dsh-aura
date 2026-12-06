/**
 * Generic QMK / VIA RGB Matrix global ambient driver (raw HID 0xFF60:0x61, 32-byte reports).
 * Covers 1000+ custom keyboards with stock VIA firmware by downsampling the spatial shader
 * to its dominant vivid HSV color and throttling writes to meaningful color deltas.
 */

export const VIA_RAW_USAGE_PAGE = 0xff60
export const VIA_RAW_USAGE = 0x61
export const VIA_REPORT_BYTES = 32

const CMD_CUSTOM_SET = 0x07
const CHANNEL_RGB_MATRIX = 0x03
const VAL_BRIGHTNESS = 0x01
const VAL_EFFECT = 0x02
const VAL_COLOR = 0x04

const SOLID_COLOR_EFFECT = 0x01

const SINGLE_VIRTUAL_LAMP = Object.freeze([
  Object.freeze({ id: 0, zone: 'ambient', u: 0.5, v: 0.5 }),
])

export function rgbToViaHsv(r, g, b) {
  const rf = r / 255
  const gf = g / 255
  const bf = b / 255
  const max = Math.max(rf, gf, bf)
  const min = Math.min(rf, gf, bf)
  const delta = max - min
  let hueDeg = 0
  if (delta > 0) {
    if (max === rf) hueDeg = ((gf - bf) / delta) % 6
    else if (max === gf) hueDeg = (bf - rf) / delta + 2
    else hueDeg = (rf - gf) / delta + 4
    hueDeg *= 60
    if (hueDeg < 0) hueDeg += 360
  }
  return {
    h: Math.round((hueDeg / 360) * 255) & 0xff,
    s: Math.round((max > 0 ? delta / max : 0) * 255) & 0xff,
    v: Math.round(max * 255) & 0xff,
  }
}

export function encodeViaRgbSet(valueId, bytes) {
  const packet = new Uint8Array(VIA_REPORT_BYTES)
  packet[0] = CMD_CUSTOM_SET
  packet[1] = CHANNEL_RGB_MATRIX
  packet[2] = valueId & 0xff
  for (let i = 0; i < bytes.length && 3 + i < VIA_REPORT_BYTES; i++) {
    packet[3 + i] = bytes[i] & 0xff
  }
  return packet
}

export function createQmkViaDriver({ excludedVendorIds = [0x3854] } = {}) {
  const excluded = new Set(excludedVendorIds)

  return {
    id: 'qmk-via-generic',
    displayName: 'QMK / VIA Compatible Keyboard',
    verified: false,
    filters: [
      { usagePage: VIA_RAW_USAGE_PAGE, usage: VIA_RAW_USAGE, linuxInterface: 1 },
    ],
    capabilities: {
      zones: ['ambient'],
      defaultZones: ['ambient'],
      color: true,
      layout: 'point',
      motions: ['steady', 'breath'],
      flowStyles: [],
      maxFps: 12,
      keepAliveMs: null,
    },
    presentation: {
      defaultColorMode: 'state',
      defaultMotion: 'steady',
      defaultSingleColor: '#FFD9A0',
    },

    match(desc) {
      if (excluded.has(desc.vendorId)) return false
      return desc.usagePage === VIA_RAW_USAGE_PAGE && desc.usage === VIA_RAW_USAGE
    },

    getLamps() {
      return SINGLE_VIRTUAL_LAMP
    },

    async acquire(port) {
      await port.writeOutput(0x00, encodeViaRgbSet(VAL_EFFECT, [SOLID_COLOR_EFFECT]))
      return {
        port,
        lastH: -1,
        lastS: -1,
        lastV: -1,
      }
    },

    async render(session, rgbBuffer) {
      if (rgbBuffer.length < 3) return
      const { h, s, v } = rgbToViaHsv(rgbBuffer[0], rgbBuffer[1], rgbBuffer[2])
      if (Math.abs(h - session.lastH) > 2 || Math.abs(s - session.lastS) > 4) {
        await session.port.writeOutput(0x00, encodeViaRgbSet(VAL_COLOR, [h, s]))
        session.lastH = h
        session.lastS = s
      }
      if (Math.abs(v - session.lastV) > 4) {
        await session.port.writeOutput(0x00, encodeViaRgbSet(VAL_BRIGHTNESS, [v]))
        session.lastV = v
      }
    },

    async release(session) {
      await session.port.close()
    },
  }
}
