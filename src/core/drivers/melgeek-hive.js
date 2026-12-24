/**
 * MelGeek Hive 0x0F Raw HID protocol codec and driver factory.
 * Pure Uint8Array implementation — runs identically on Node.js (node-hid) and WebHID.
 */
import { crc16CcittFalse } from '../crc16.js'

export const MELGEEK_RAW_USAGE_PAGE = 0xff60
export const MELGEEK_RAW_USAGE = 0x61
export const MELGEEK_REPORT_BYTES = 64
export const MELGEEK_MAX_PAYLOAD = 56
export const MELGEEK_LAMPS_PER_PACKET = 17 // 5-byte chunk header + 17 * 3 RGB bytes = 56 bytes

const CMD_SET_ZONES = 0x83
const CMD_TAKEOVER = 0x85
const CMD_RGB_CHUNK = 0x86

/**
 * Encode one 64-byte MelGeek 0x0F control payload (excluding reportId 0x00).
 * @param {number} command
 * @param {Uint8Array} payload
 * @param {boolean} wirelessTarget - true when routing through a paired 2.4GHz receiver
 * @returns {Uint8Array}
 */
export function encodeMelgeekPacket(command, payload, wirelessTarget) {
  if (payload.length > MELGEEK_MAX_PAYLOAD) {
    throw new RangeError(`MelGeek payload length ${payload.length} exceeds ${MELGEEK_MAX_PAYLOAD}`)
  }
  const packet = new Uint8Array(MELGEEK_REPORT_BYTES)
  const crc = crc16CcittFalse(payload)
  packet[0] = 0x0f
  packet[1] = command & 0xff
  packet[2] = payload.length & 0xff
  packet[3] = 0x00
  packet[4] = wirelessTarget ? 0x01 : 0x00
  packet[5] = 0x00
  packet[6] = crc & 0xff
  packet[7] = (crc >>> 8) & 0xff
  packet.set(payload, 8)
  return packet
}

/**
 * Validate a 64-byte Input Report against an expected command ACK from the 2.4GHz receiver.
 * @param {Uint8Array} report
 * @param {number} command
 * @returns {'ignore' | 'ok' | { statusHex: string }}
 */
export function parseMelgeekWirelessAck(report, command) {
  if (report.length < 12) return 'ignore'
  if (report[0] !== 0x0f || report[1] !== (command & 0x7f) || report[4] !== 0x01) {
    return 'ignore'
  }
  const size = report[2] | (report[3] << 8)
  if (size < 4 || 8 + size > report.length) return 'ignore'
  const body = report.subarray(8, 8 + size)
  const expectedCrc = report[6] | (report[7] << 8)
  if (crc16CcittFalse(body) !== expectedCrc) return 'ignore'
  if (body[0] === 0 && body[1] === 0 && body[2] === 0 && body[3] === 0) {
    return 'ok'
  }
  const statusHex = Array.from(body.subarray(0, 4), b => b.toString(16).padStart(2, '0')).join('')
  return { statusHex }
}

/**
 * Encode RGB24 lamp data into MelGeek 0x86 chunk packets.
 * @param {number} startLampId - hardware lamp index of the first RGB triplet in `rgbBuffer`
 * @param {Uint8Array} rgbBuffer - contiguous RGB24 bytes (`lampCount * 3`)
 * @param {boolean} wirelessTarget
 * @returns {Uint8Array[]}
 */
export function encodeMelgeekColorChunks(startLampId, rgbBuffer, wirelessTarget) {
  const totalLamps = Math.floor(rgbBuffer.length / 3)
  if (totalLamps <= 0) return []
  const packets = []
  for (let offset = 0; offset < totalLamps; offset += MELGEEK_LAMPS_PER_PACKET) {
    const count = Math.min(MELGEEK_LAMPS_PER_PACKET, totalLamps - offset)
    const isFinal = offset + count === totalLamps ? 1 : 0
    const hwStart = startLampId + offset
    const payload = new Uint8Array(5 + count * 3)
    payload[0] = isFinal
    payload[1] = count & 0xff
    payload[2] = (count >>> 8) & 0xff
    payload[3] = hwStart & 0xff
    payload[4] = (hwStart >>> 8) & 0xff
    payload.set(rgbBuffer.subarray(offset * 3, (offset + count) * 3), 5)
    packets.push(encodeMelgeekPacket(CMD_RGB_CHUNK, payload, wirelessTarget))
  }
  return packets
}

async function waitForWirelessAck(port, command, timeoutMs = 550) {
  const deadline = Date.now() + timeoutMs
  while (true) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      throw new Error(`MelGeek wireless ACK timeout for command 0x${command.toString(16)}`)
    }
    const report = await port.readInput(Math.min(90, remaining))
    if (!report) continue
    const parsed = parseMelgeekWirelessAck(report, command)
    if (parsed === 'ignore') continue
    if (parsed === 'ok') return
    throw new Error(`MelGeek lighting rejected command 0x${command.toString(16)} (status ${parsed.statusHex})`)
  }
}

async function sendControl(port, command, valueByte, isWireless) {
  const packet = encodeMelgeekPacket(command, new Uint8Array([valueByte & 0xff]), isWireless)
  await port.writeOutput(0x00, packet)
  if (isWireless) {
    await waitForWirelessAck(port, command)
  }
}

function resolveZoneMask(activeZones) {
  let mask = 0
  if (activeZones.has('key')) mask |= 0x01
  if (activeZones.has('ambient')) mask |= 0x02
  return mask || 0x02
}

/**
 * Create a LightingDriver from a declarative MelGeek profile JSON object.
 * @param {object} profile
 */
function inferLayout(lamps) {
  if (!Array.isArray(lamps) || lamps.length <= 1) return 'point'
  const first = lamps[0].v
  return lamps.every(l => Math.abs(l.v - first) < 0.01) ? 'line' : 'area'
}

export function createMelgeekHiveDriver(profile) {
  const wirelessPids = new Set(profile.wirelessProductIds || [])
  const wiredPids = new Set(profile.wiredProductIds || [])
  const hints = (profile.productNameHints || []).map(s => s.toUpperCase())
  const allLamps = profile.lamps

  const filters = [
    ...Array.from(wirelessPids, productId => ({
      vendorId: profile.vendorId,
      productId,
      usagePage: MELGEEK_RAW_USAGE_PAGE,
      usage: MELGEEK_RAW_USAGE,
      linuxInterface: 2,
    })),
    ...Array.from(wiredPids, productId => ({
      vendorId: profile.vendorId,
      productId,
      usagePage: MELGEEK_RAW_USAGE_PAGE,
      usage: MELGEEK_RAW_USAGE,
      linuxInterface: 2,
    })),
    {
      vendorId: profile.vendorId,
      usagePage: MELGEEK_RAW_USAGE_PAGE,
      usage: MELGEEK_RAW_USAGE,
      linuxInterface: 2,
    },
  ]

  function isRawInterface(desc) {
    if (desc.usagePage === MELGEEK_RAW_USAGE_PAGE && desc.usage === MELGEEK_RAW_USAGE) {
      return true
    }
    // Linux hidraw fallback when unprivileged udev has not parsed HID usage descriptors
    return desc.usagePage === 0 && desc.usage === 0 && desc.interfaceNumber === 2
  }

  function isWirelessDevice(desc) {
    // The 0x303a:0x8360 wired interface uses the same Raw HID/ MG framing but
    // does not route through the 2.4GHz receiver, so byte 4 must stay 0 and
    // there is no receiver ACK to wait for.  Do not infer this from the
    // product name here: it still says "MADE90 PW-2.4G" in that mode.
    if (desc.transport === 'ble' || desc.vendorId === 0x303a || desc.productId === 0x8360) {
      return false
    }
    if (wirelessPids.has(desc.productId)) return true
    return (desc.productName || '').toUpperCase().includes('2.4G')
  }

  return {
    id: profile.id,
    displayName: profile.displayName,
    verified: Boolean(profile.verified),
    filters,
    capabilities: {
      zones: profile.zones,
      defaultZones: profile.defaultZones,
      color: true,
      layout: inferLayout(allLamps),
      motions: ['steady', 'breath', 'flow'],
      flowStyles: ['wave', 'sweep', 'comet', 'converge'],
      maxFps: 60,
      // BLE writes are individually acknowledged and a full 201-lamp frame is
      // 12 packets.  Cap the controller loop so busy frames do not starve the
      // CoreBluetooth queue; 15 FPS still reads as smooth ambient flow.
      bleMaxFps: 15,
      keepAliveMs: 850,
    },
    presentation: profile.presentation || null,

    match(desc) {
      if (!isRawInterface(desc)) return false
      const upper = (desc.productName || '').toUpperCase()
      const namedProfileDevice = hints.length > 0 && hints.some(h => upper.includes(h))
      // Some MADE90 firmware revisions enumerate the same vendor Raw HID
      // interface under Espressif's 0x303a:0x8360 ID after switching connection
      // modes.  The product name + raw usage page still identify it uniquely,
      // so do not require MelGeek's 0x3854 vendor ID for a named MADE90.
      if (desc.vendorId !== profile.vendorId && !namedProfileDevice) return false
      if (wirelessPids.has(desc.productId) || wiredPids.has(desc.productId)) return true
      if (hints.length === 0) return true
      return namedProfileDevice || upper === ''
    },

    getLamps(activeZones) {
      const filtered = allLamps.filter(l => activeZones.has(l.zone))
      return filtered.length > 0 ? filtered : allLamps.filter(l => l.zone === 'ambient')
    },

    async acquire(port, activeZones) {
      const wireless = isWirelessDevice(port.info)
      const lamps = this.getLamps(activeZones)
      const zoneMask = resolveZoneMask(activeZones)

      let takeoverSent = false
      try {
        // Drain any stale unread ACK packets before handshake
        if (wireless) {
          while (await port.readInput(5)) { /* flush */ }
        }
        await sendControl(port, CMD_TAKEOVER, 0x01, wireless)
        takeoverSent = true
        await sendControl(port, CMD_SET_ZONES, zoneMask, wireless)
      } catch (err) {
        // A half-finished handshake (common when the keyboard is asleep) must not
        // leak the open handle, and should try to hand the keyboard back to its
        // own lighting instead of leaving it stuck in custom mode.
        if (takeoverSent) {
          try { await sendControl(port, CMD_TAKEOVER, 0x00, wireless) } catch { /* link is gone */ }
        }
        try { await port.close() } catch { /* already closed */ }
        throw err
      }

      // Check whether active lamps form one contiguous hardware range (e.g. 97..297 for ambient)
      let contiguous = lamps.length > 0
      for (let i = 1; i < lamps.length; i++) {
        if (lamps[i].id !== lamps[i - 1].id + 1) {
          contiguous = false
          break
        }
      }

      return {
        port,
        wireless,
        lamps,
        forceFullFrame: !contiguous,
        fullBuffer: new Uint8Array(profile.lampCount * 3),
      }
    },

    async render(session, rgbBuffer) {
      let startId = 0
      let payloadBytes = rgbBuffer

      if (!session.forceFullFrame && session.lamps.length > 0 && session.lamps[0].id > 0) {
        startId = session.lamps[0].id
      } else if (session.forceFullFrame && session.lamps.length !== allLamps.length) {
        session.fullBuffer.fill(0)
        for (let i = 0; i < session.lamps.length; i++) {
          const dst = session.lamps[i].id * 3
          const src = i * 3
          session.fullBuffer[dst] = rgbBuffer[src]
          session.fullBuffer[dst + 1] = rgbBuffer[src + 1]
          session.fullBuffer[dst + 2] = rgbBuffer[src + 2]
        }
        startId = 0
        payloadBytes = session.fullBuffer
      }

      try {
        const packets = encodeMelgeekColorChunks(startId, payloadBytes, session.wireless)
        for (const packet of packets) {
          await session.port.writeOutput(0x00, packet)
        }
        if (session.wireless) {
          await waitForWirelessAck(session.port, CMD_RGB_CHUNK)
        }
      } catch (err) {
        // If firmware rejects non-zero partial start offset, transparently fall back to full-frame indexing once
        if (!session.forceFullFrame && startId > 0) {
          session.forceFullFrame = true
          return this.render(session, rgbBuffer)
        }
        throw err
      }
    },

    async release(session) {
      try {
        await sendControl(session.port, CMD_TAKEOVER, 0x00, session.wireless)
      } finally {
        await session.port.close()
      }
    },
  }
}
