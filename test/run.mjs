#!/usr/bin/env node
/**
 * Deterministic test suite for dsh-aura 0.2.0:
 * - CRC / MelGeek / VIA codecs and driver lifecycles
 * - lighting 2x3 matrix (single/state x steady/breath/flow), flash/ending envelopes
 * - resolvePresentation fallbacks, snapshot adoption
 * - LightingDirector session ledger, pending-only collapse, error collision
 * - AuraController program scheduling/release + Host plugin route/tool wiring
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { crc32 as nodeCrc32 } from 'node:zlib'

import {
  AuraController,
  DriverRegistry,
  advanceFlowClock,
  buildLinuxUdevHint,
  buildUdevInstallScript,
  buildUdevRuleLines,
  createDefaultDriverRegistry,
  createProgram,
  crc16CcittFalse,
  encodeMelgeekColorChunks,
  encodeMelgeekPacket,
  flashDurationMs,
  isPermissionDeniedError,
  parseMelgeekWirelessAck,
  previewProgram,
  programFromSnapshot,
  programIsLive,
  programIsSettling,
  programNeedsAnimation,
  resolvePresentation,
  sampleStrip,
  snapshotFromProgram,
} from '../src/core/index.js'
import { buildMelgeekProfileFromHiveCache } from '../scripts/extract-profile.mjs'
import { NodeHidPort, planNodeHidPorts } from '../src/host/node-hid-port.js'
import { BleBridgeClient, BlePort } from '../src/host/ble-port.js'
import { WebHidPort, discoverWebHidPorts } from '../src/client/web-hid-port.js'
import { LightingDirector } from '../src/host/state-aggregator.js'
import { Config as HostConfigSchema, apply as applyHostPlugin, normalizeAuraConfig } from '../index.js'

class MockHidPort {
  constructor(info, { rejectNonZeroStartOnce = false } = {}) {
    this.info = info
    this.rejectNonZeroStartOnce = rejectNonZeroStartOnce
    this.writes = []
    this.features = []
    this.inbox = []
    this.closed = false
  }

  enqueueAck(command, statusBytes = [0, 0, 0, 0]) {
    const body = new Uint8Array(statusBytes)
    const crc = crc16CcittFalse(body)
    const pkt = new Uint8Array(64)
    pkt[0] = 0x0f
    pkt[1] = command & 0x7f
    pkt[2] = body.length
    pkt[3] = 0
    pkt[4] = 1
    pkt[5] = 0
    pkt[6] = crc & 0xff
    pkt[7] = (crc >>> 8) & 0xff
    pkt.set(body, 8)
    this.inbox.push(pkt)
  }

  async writeOutput(reportId, payload) {
    this.writes.push({ reportId, payload: new Uint8Array(payload) })
    const cmd = payload[1]
    const isWireless = payload[4] === 0x01
    if (!isWireless) return
    if (cmd === 0x85 || cmd === 0x83) {
      this.enqueueAck(cmd)
    } else if (cmd === 0x86) {
      const isFinal = payload[8] === 1
      const startId = payload[11] | (payload[12] << 8)
      if (isFinal) {
        if (this.rejectNonZeroStartOnce && startId > 0) {
          this.rejectNonZeroStartOnce = false
          this.enqueueAck(0x86, [1, 0, 0, 0])
        } else {
          this.enqueueAck(0x86, [0, 0, 0, 0])
        }
      }
    }
  }

  async sendFeature(reportId, payload) {
    this.features.push({ reportId, payload: new Uint8Array(payload) })
  }

  async readInput() {
    return this.inbox.shift() ?? null
  }

  async close() {
    this.closed = true
  }
}

function makeOptions({ colorMode = 'state', motion = 'steady', brightness = 100, lampCount = 8, singleColor = '' } = {}) {
  const resolved = resolvePresentation({
    capabilities: { color: true, layout: 'area', motions: ['steady', 'breath', 'flow'] },
    presentation: null,
    config: { colorMode, motion, singleColor, brightness },
  })
  return { ...resolved, brightness, lampCount }
}

function makeProgram(overrides = {}) {
  const now = overrides.nowMs ?? 0
  return {
    ...createProgram(now - 10_000),
    base: 'blue',
    working: true,
    ...overrides,
  }
}

const suites = []
function test(name, fn) {
  suites.push({ name, fn })
}

test('CRC-16/CCITT-FALSE matches standard 123456789 check value 0x29B1', () => {
  const ascii = new TextEncoder().encode('123456789')
  assert.equal(crc16CcittFalse(ascii), 0x29b1)
  assert.equal(crc16CcittFalse(new Uint8Array([0x01])), 0xf1d1)
})

test('udev rule builder splits identity from interface scope (sticky ATTRS), dedupes, and emits an installer', () => {
  const logitech = { vendorId: 0x046d, productId: 0xc35b, interfaceNumber: 2, productName: 'PRO X RAPID' }
  const lines = buildUdevRuleLines([
    logitech,
    { ...logitech },
    { vendorId: 0x3854, productId: 0x0303, interfaceNumber: 2, productName: 'MADE90' },
  ])
  assert.equal(lines.length, 4, 'one identity marker + one scoped permission rule per device')
  // Identity rule: USB-device level only, no permissions.
  assert.match(lines[0], /ATTRS\{idVendor\}=="046d"/)
  assert.match(lines[0], /ATTRS\{idProduct\}=="c35b"/)
  assert.match(lines[0], /ENV\{DSH_AURA_DEV_046D_C35B\}="1"/)
  assert.equal(lines[0].includes('MODE='), false)
  // Scoped rule: marker + the single interface attribute (same sysfs level).
  assert.match(lines[1], /ENV\{DSH_AURA_DEV_046D_C35B\}=="1"/)
  assert.match(lines[1], /ATTRS\{bInterfaceNumber\}=="02"/)
  assert.equal(lines[1].includes('idVendor'), false)
  assert.match(lines[1], /MODE="0660"/)
  assert.match(lines[1], /GROUP="plugdev"/)
  assert.match(lines[1], /TAG\+="uaccess"/)

  // A descriptor without a USB interface number keeps the rule device-wide.
  const wholeDevice = buildUdevRuleLines([{ vendorId: 0x046d, productId: 0xc35b }])
  assert.equal(wholeDevice.length, 2)
  assert.equal(wholeDevice[1].includes('bInterfaceNumber'), false)
  // An unsafe group name falls back to plugdev instead of injecting rule syntax.
  assert.match(buildUdevRuleLines([logitech], { group: 'x"y' })[1], /GROUP="plugdev"/)

  const script = buildUdevInstallScript([logitech])
  assert.match(script, /sudo tee \/etc\/udev\/rules\.d\/70-dsh-aura\.rules/)
  assert.match(script, /udevadm control --reload-rules/)
  assert.equal(script.match(/udevadm trigger --subsystem-match=hidraw --action=change/g).length, 2)
  assert.match(script, /udevadm settle/)
  assert.match(script, /ls -l \/dev\/hidraw\*/)
  assert.equal(buildUdevInstallScript([]), '')
})

test('Linux udev hint is built only for permission-blocked Linux snapshots', () => {
  const blocked = {
    lastErrorCode: 'permission-denied',
    permissionBlocked: [{ descriptor: { vendorId: 0x046d, productId: 0xc35b, interfaceNumber: 2 } }],
  }
  const hint = buildLinuxUdevHint(blocked, 'linux')
  assert.ok(hint)
  assert.match(hint.command, /sudo tee \/etc\/udev\/rules\.d\/70-dsh-aura\.rules/)
  assert.match(hint.command, /046d/)
  assert.equal(buildLinuxUdevHint(blocked, 'darwin'), null)
  assert.equal(buildLinuxUdevHint({ ...blocked, lastErrorCode: 'hid-error' }, 'linux'), null)
  assert.equal(buildLinuxUdevHint({ ...blocked, permissionBlocked: [] }, 'linux'), null)
  assert.equal(buildLinuxUdevHint(null, 'linux'), null)
})

test('permission-denied classification matches hidraw and macOS-style messages', () => {
  assert.equal(isPermissionDeniedError(new Error("Failed to open a device with path '/dev/hidraw4': Permission denied")), true)
  assert.equal(isPermissionDeniedError(new Error('EACCES: permission denied, open /dev/hidraw4')), true)
  assert.equal(isPermissionDeniedError(new Error('Operation not permitted')), true)
  assert.equal(isPermissionDeniedError(new Error('device already open')), false)
  assert.equal(isPermissionDeniedError(new Error('MelGeek wireless ACK timeout for command 0x85')), false)
  assert.equal(isPermissionDeniedError(null), false)
})

test('MelGeek 0x0F packet framing, chunking (201 lamps -> 12 packets), and wireless ACK parser', () => {
  const pkt = encodeMelgeekPacket(0x85, new Uint8Array([0x01]), true)
  assert.equal(pkt.length, 64)
  assert.equal(pkt[0], 0x0f)
  assert.equal(pkt[1], 0x85)
  assert.equal(pkt[2], 1)
  assert.equal(pkt[4], 1)
  assert.equal(pkt[8], 1)

  const rgb = new Uint8Array(201 * 3).fill(120)
  const chunks = encodeMelgeekColorChunks(97, rgb, true)
  assert.equal(chunks.length, 12)
  assert.equal(chunks[0][8], 0)
  assert.equal(chunks[0][9], 17)
  assert.equal(chunks[0][11] | (chunks[0][12] << 8), 97)
  const last = chunks[11]
  assert.equal(last[8], 1)
  assert.equal(last[9], 14)
  assert.equal(last[11] | (last[12] << 8), 284)

  const port = new MockHidPort({ vendorId: 0x3854, productId: 0x0303, productName: 'MADE90 24-2.4G', usagePage: 0xff60, usage: 0x61, interfaceNumber: 2 })
  port.enqueueAck(0x85, [0, 0, 0, 0])
  assert.equal(parseMelgeekWirelessAck(port.inbox[0], 0x85), 'ok')
})

test('MADE90 driver lifecycle over MockHidPort (partial range + full-frame fallback + clean release)', async () => {
  const registry = createDefaultDriverRegistry()
  const desc = {
    vendorId: 0x3854,
    productId: 0x0303,
    productName: 'MADE90 24-2.4G',
    usagePage: 0xff60,
    usage: 0x61,
    interfaceNumber: 2,
  }
  const driver = registry.resolveDriver(desc)
  assert.ok(driver)
  assert.equal(driver.id, 'melgeek-made90')
  assert.equal(driver.capabilities.color, true)
  assert.equal(driver.capabilities.layout, 'area')
  assert.deepEqual(driver.capabilities.motions, ['steady', 'breath', 'flow'])
  assert.ok(driver.capabilities.flowStyles.includes('wave'))

  const port = new MockHidPort(desc, { rejectNonZeroStartOnce: true })
  const zones = new Set(['ambient'])
  const session = await driver.acquire(port, zones)
  assert.equal(session.lamps.length, 201)

  const frame = new Uint8Array(201 * 3).fill(120)
  await driver.render(session, frame)
  assert.equal(session.forceFullFrame, true)

  await driver.release(session)
  assert.equal(port.closed, true)
  const releasePkt = port.writes.at(-1).payload
  assert.equal(releasePkt[1], 0x85)
  assert.equal(releasePkt[8], 0x00)
})

test('QMK/VIA driver matches non-MelGeek boards, exposes point capabilities, and dedupes HSV frames', async () => {
  const registry = createDefaultDriverRegistry()
  const desc = {
    vendorId: 0x3434,
    productId: 0x0120,
    productName: 'Keychron Q1',
    usagePage: 0xff60,
    usage: 0x61,
    interfaceNumber: 1,
  }
  const driver = registry.resolveDriver(desc)
  assert.ok(driver)
  assert.equal(driver.id, 'qmk-via-generic')
  assert.equal(driver.capabilities.color, true)
  assert.equal(driver.capabilities.layout, 'point')
  assert.deepEqual(driver.capabilities.motions, ['steady', 'breath'])
  assert.equal(driver.capabilities.motions.includes('flow'), false)

  const port = new MockHidPort(desc)
  const session = await driver.acquire(port, new Set(['ambient']))
  const writesAfterAcquire = port.writes.length
  await driver.render(session, new Uint8Array([30, 140, 255]))
  const writesAfterFirst = port.writes.length
  assert.ok(writesAfterFirst > writesAfterAcquire)
  await driver.render(session, new Uint8Array([30, 140, 255]))
  assert.equal(port.writes.length, writesAfterFirst)
  await driver.release(session)
  assert.equal(port.closed, true)
})

test('Profile sanitizer strips chipId and infers multi-row v coordinates', () => {
  const fakeRaw = {
    chipId: 'SECRET_CHIP_SERIAL_DO_NOT_LEAK', // intentionally fake; asserted to be stripped
    lamps: [
      { lamp_id: 0, lamp_purposes: 1, input_Binding: 41, x: 10000, y: 20000 },
      { lamp_id: 1, lamp_purposes: 1, input_Binding: 42, x: 50000, y: 60000 },
      { lamp_id: 2, lamp_purposes: 2, input_Binding: 0, x: 10000, y: 4450 },
      { lamp_id: 3, lamp_purposes: 2, input_Binding: 0, x: 30000, y: 4450 },
      { lamp_id: 4, lamp_purposes: 2, input_Binding: 0, x: 10000, y: 4450 },
      { lamp_id: 5, lamp_purposes: 2, input_Binding: 0, x: 30000, y: 4450 },
    ],
  }
  const profile = buildMelgeekProfileFromHiveCache(fakeRaw, {
    id: 'test-board',
    displayName: 'Test Board',
    verified: false,
    vendorId: 0x3854,
    wirelessProductIds: [],
    wiredProductIds: [0x9999],
    productNameHints: ['TEST'],
  })
  assert.equal('chipId' in profile, false)
  assert.equal(JSON.stringify(profile).includes('SECRET_CHIP'), false)
  assert.equal(profile.lamps[2].v, 0)
  assert.equal(profile.lamps[4].v, 1)
})

test('resolvePresentation resolves auto, mono state, and flow fallbacks', () => {
  const area = resolvePresentation({
    capabilities: { color: true, layout: 'area', motions: ['steady', 'breath', 'flow'] },
    presentation: { defaultColorMode: 'state', defaultMotion: 'flow' },
    config: { colorMode: 'auto', motion: 'auto' },
  })
  assert.equal(area.colorMode, 'state')
  assert.equal(area.motion, 'flow')
  assert.equal(area.deviceColor, true)

  const singleLed = resolvePresentation({
    capabilities: { color: true, layout: 'point', motions: ['steady', 'breath'] },
    presentation: { defaultColorMode: 'state', defaultMotion: 'flow' },
    config: { colorMode: 'auto', motion: 'auto' },
  })
  assert.equal(singleLed.motion, 'breath')
  assert.match(singleLed.fallback, /flow/)

  const mono = resolvePresentation({
    capabilities: { color: false, layout: 'point', motions: ['steady', 'breath'] },
    presentation: null,
    config: { colorMode: 'state', motion: 'steady' },
  })
  assert.equal(mono.colorMode, 'single')
  assert.equal(mono.deviceColor, false)
  assert.match(mono.fallback, /state/)
})

test('state mode renders semantic colours; single mode renders one colour with luminance alerts', () => {
  const program = makeProgram({ base: 'blue' })
  const stateOpts = makeOptions({ colorMode: 'state', motion: 'steady' })
  const singleOpts = makeOptions({ colorMode: 'single', motion: 'steady', singleColor: '#FF0000' })
  const stateColors = sampleStrip(program, 3, 1000, stateOpts)
  const singleColors = sampleStrip(program, 3, 1000, singleOpts)
  assert.match(stateColors[0], /^rgb\(47, 123, 255\)$/)
  assert.match(singleColors[0], /^rgb\(255, 0, 0\)$/)

  const flashProgram = {
    ...makeProgram({ base: 'blue' }),
    flash: { id: 1, kind: 'error', startedAtMs: 1000 },
  }
  const singleFlash = sampleStrip(flashProgram, 1, 1010, singleOpts)
  const stateFlash = sampleStrip(flashProgram, 1, 1010, stateOpts)
  assert.match(singleFlash[0], /^rgb\(0, 0, 0\)$/)
  assert.match(stateFlash[0], /^rgb\(255, 22, 32\)$/)

  const mono = resolvePresentation({
    capabilities: { color: false, layout: 'point', motions: ['steady', 'breath'] },
    presentation: null,
    config: { colorMode: 'single', motion: 'steady', singleColor: '#FF0000', brightness: 100 },
  })
  const monoSample = sampleStrip(program, 1, 1000, { ...mono, brightness: 100, lampCount: 1 })[0]
  assert.match(monoSample, /^rgb\(255, 255, 255\)$/)
})

test('attention flash dips between amber pulses so it is visible on an amber base', () => {
  const program = {
    ...makeProgram({ base: 'amber' }),
    flash: { id: 1, kind: 'attention', startedAtMs: 1000 },
  }
  const opts = makeOptions({ colorMode: 'state', motion: 'steady' })
  const onPulse = sampleStrip(program, 1, 1010, opts)[0]
  const gap = sampleStrip(program, 1, 1150, opts)[0]
  assert.match(onPulse, /^rgb\(255, 160, 18\)$/)
  assert.notEqual(gap, onPulse)
  assert.match(gap, /^rgb\(38, 24, [23]\)$/)
})

test('single steady busy states can blink differently; state steady busy states do not', () => {
  const tooling = makeProgram({ base: 'cyan' })
  const singleOpts = makeOptions({ colorMode: 'single', motion: 'steady', singleColor: '#FF0000' })
  const stateOpts = makeOptions({ colorMode: 'state', motion: 'steady' })
  const singleOn = sampleStrip(tooling, 1, 0, singleOpts)[0]
  const singleOff = sampleStrip(tooling, 1, 400, singleOpts)[0]
  const stateAt400 = sampleStrip(tooling, 1, 400, stateOpts)[0]
  assert.match(singleOn, /^rgb\(255, 0, 0\)$/)
  assert.match(singleOff, /^rgb\(0, 0, 0\)$/)
  assert.match(stateAt400, /^rgb\(18, 191, 169\)$/)
})

test('breath and flow motions produce time/space variation; endings collapse inward', () => {
  const blue = makeProgram({ base: 'blue' })
  const breath = makeOptions({ colorMode: 'state', motion: 'breath' })
  assert.equal(programNeedsAnimation(blue, 0, breath), true)
  const breathA = sampleStrip(blue, 1, 0, breath)[0]
  const breathB = sampleStrip(blue, 1, 4000, breath)[0]
  assert.notEqual(breathA, breathB)

  const flow = makeOptions({ colorMode: 'state', motion: 'flow' })
  const flowColors = sampleStrip(blue, 5, 500, flow)
  assert.notEqual(flowColors[1], flowColors[2])

  const ending = {
    ...createProgram(0),
    ending: { id: 1, kind: 'green', startedAtMs: 1000 },
  }
  const endingOpts = makeOptions({ colorMode: 'state', motion: 'steady', lampCount: 3 })
  const edge = sampleStrip(ending, 3, 1450, endingOpts)[0]
  const center = sampleStrip(ending, 3, 1450, endingOpts)[1]
  assert.match(edge, /^rgb\(0, 0, 0\)$/)
  assert.notEqual(center, edge)

  const pendingProgram = { ...createProgram(0), base: 'amber', baseChangedAtMs: -10000, pending: true, working: true }
  const pendingFlow = makeOptions({ colorMode: 'state', motion: 'flow' })
  const pendingA = sampleStrip(pendingProgram, 5, 0, pendingFlow)
  const pendingB = sampleStrip(pendingProgram, 5, 1000, pendingFlow)
  assert.equal(pendingA[0], pendingA[4]) // symmetric from both edges
  assert.notEqual(pendingA[1], pendingA[2]) // spatial gradient
  assert.notEqual(pendingA[2], pendingB[2]) // center changes over time
})

test('flow phase accumulates across speed changes and base changes crossfade for 520ms', () => {
  const program = makeProgram({ base: 'blue' })
  const flowOpts = makeOptions({ colorMode: 'state', motion: 'flow' })
  const clock = { phase: 0, lastMs: 1000 }
  const phase0 = advanceFlowClock(program, flowOpts, 1000, clock)
  const phase1 = advanceFlowClock(program, flowOpts, 1100, clock)
  const phase2 = advanceFlowClock(program, {
    ...flowOpts,
    scales: { ...flowOpts.scales, flowScale: 2 },
  }, 1200, clock)
  const expected1 = 0.4 * Math.PI * 2 * 0.1
  const expected2 = 0.4 * Math.PI * 2 * 2 * 0.1
  assert.ok(Math.abs((phase1 - phase0) - expected1) < 1e-9)
  assert.ok(Math.abs((phase2 - phase1) - expected2) < 1e-9)

  const crossProgram = {
    ...makeProgram({ base: 'cyan' }),
    prevBase: 'blue',
    baseChangedAtMs: 1000,
  }
  const steady = makeOptions({ colorMode: 'state', motion: 'steady' })
  const early = sampleStrip(crossProgram, 1, 1010, steady)[0]
  const late = sampleStrip(crossProgram, 1, 1600, steady)[0]
  assert.notEqual(early, late)
  assert.match(late, /^rgb\(18, 191, 169\)$/)
})

test('idle -> base rises from black over 520ms; cold takeover ramps without dipping', () => {
  const opts = makeOptions({ colorMode: 'state', motion: 'steady' })
  const rising = { ...createProgram(0), base: 'blue', baseChangedAtMs: 1000 }
  const at = ms => sampleStrip(rising, 1, 1000 + ms, opts)[0]
  assert.match(at(0), /^rgb\(0, 0, 0\)$/)
  assert.notEqual(at(130), at(0))
  assert.notEqual(at(260), at(130))
  assert.match(at(520), /^rgb\(47, 123, 255\)$/)
  assert.notEqual(at(260), at(520))

  // Steady motion alone would schedule 5 fps; an active transition must animate.
  assert.equal(programNeedsAnimation(rising, 1010, opts), true)
  assert.equal(programNeedsAnimation(rising, 1600, opts), false)

  // Cold takeover (device was still showing onboard lighting) skips the black rise.
  const cold = sampleStrip(rising, 1, 1010, { ...opts, idleFade: false })[0]
  assert.match(cold, /^rgb\(47, 123, 255\)$/)

  // The takeover ramp only scales the base layer, never an alert flash.
  const flashy = { ...rising, flash: { id: 1, kind: 'error', startedAtMs: 1600 } }
  const dimBase = sampleStrip(rising, 1, 1600, { ...opts, takeoverGain: 0.5 })[0]
  assert.notEqual(dimBase, at(600))
  assert.match(sampleStrip(flashy, 1, 1610, { ...opts, takeoverGain: 0.5 })[0], /^rgb\(255, 22, 32\)$/)

  // Settling keeps the controller at the helm until the idle fade-out finishes.
  assert.equal(programIsSettling({ ...createProgram(0), base: null, prevBase: 'blue', baseChangedAtMs: 1000 }, 1100), true)
  assert.equal(programIsSettling({ ...createProgram(0), base: null, prevBase: 'blue', baseChangedAtMs: 1000 }, 1600), false)
  assert.equal(programIsSettling({ ...createProgram(0), base: null, prevBase: null, baseChangedAtMs: 1000 }, 1100), false)
})

test('preview strip sRGB encoding keeps dim states honest', () => {
  const program = makeProgram({ base: 'blue' })
  const opts = makeOptions({ colorMode: 'state', motion: 'steady' })
  assert.match(sampleStrip(program, 1, 1000, opts)[0], /^rgb\(47, 123, 255\)$/)
  assert.match(sampleStrip(program, 1, 1000, { ...opts, encode: 'srgb' })[0], /^rgb\(118, 183, 255\)$/)

  // A 15% PWM level is still clearly lit on hardware but nearly black when the
  // same bytes are painted straight into an sRGB canvas; encoding restores it.
  assert.match(sampleStrip(program, 1, 1000, { ...opts, takeoverGain: 0.15 })[0], /^rgb\(7, 18, 38\)$/)
  assert.match(sampleStrip(program, 1, 1000, { ...opts, takeoverGain: 0.15, encode: 'srgb' })[0], /^rgb\(50, 77, 108\)$/)
})

test('a just-anchored base never paints a full-brightness frame when the render clock lags', () => {
  const opts = makeOptions({ colorMode: 'state', motion: 'steady' })
  // The Settings page anchors a preview at Date.now() while React renders with the
  // previous rAF tick, so nowMs can be a few milliseconds behind the anchor.
  const ahead = { ...createProgram(0), base: 'blue', baseChangedAtMs: 1010 }
  assert.match(sampleStrip(ahead, 1, 1000, opts)[0], /^rgb\(0, 0, 0\)$/)
  assert.equal(programNeedsAnimation(ahead, 1000, opts), true)
  assert.equal(programIsSettling({ ...ahead, base: null, prevBase: 'blue' }, 1000), true)

  // Once the clock passes the anchor the fade proceeds normally instead of jumping.
  const mid = sampleStrip(ahead, 1, 1100, opts)[0]
  assert.notEqual(mid, 'rgb(0, 0, 0)')
  assert.notEqual(mid, 'rgb(47, 123, 255)')
})

test('snapshot adoption keeps the same flash id anchored and exposes ages', () => {
  const opts = makeOptions({ colorMode: 'state', motion: 'steady' })
  const snapshot = {
    version: 3,
    base: 'blue',
    pending: false,
    working: true,
    flash: { id: 7, kind: 'complete', ageMs: 250 },
    ending: null,
  }
  const first = programFromSnapshot(snapshot, 1000, null)
  assert.equal(first.flash.startedAtMs, 750)
  assert.equal(flashDurationMs('complete', opts), 520)
  const second = programFromSnapshot(snapshot, 1400, first)
  assert.equal(second.flash.startedAtMs, 750)
  const out = snapshotFromProgram(second, 1600)
  assert.equal(out.flash.id, 7)
  assert.equal(out.flash.ageMs, 850)

  const flashOnly = programFromSnapshot({ version: 3, base: null, pending: false, working: false, flash: snapshot.flash, ending: null }, 1000, null)
  assert.equal(programIsLive(flashOnly, 850, opts), true)
  assert.equal(programIsLive(flashOnly, 1600, opts), false)
  const pendingPreview = previewProgram('awaiting_human', 1000)
  assert.equal(pendingPreview.base, 'amber')
  assert.equal(pendingPreview.pending, true)
  assert.equal(pendingPreview.flash.kind, 'attention')
})

test('LightingDirector tracks base tones, completions, pending-only collapse, and error collision', async () => {
  const listeners = new Map()
  const ctx = {
    get() { return undefined },
    on(event, fn) {
      const list = listeners.get(event) || []
      list.push(fn)
      listeners.set(event, list)
      return () => {}
    },
  }
  const emit = (event, ...args) => {
    for (const fn of listeners.get(event) || []) fn(...args)
  }

  const director = new LightingDirector()
  director.attach(ctx)
  const agentA = { id: 's-a' }
  const agentB = { id: 's-b' }

  emit('agent/status', { agent: agentA, status: 'running' })
  assert.equal(director.getProgram().base, 'blue')

  let finishTool
  const toolPromise = (listeners.get('tools/execute')[0])({}, () => new Promise((resolve) => { finishTool = resolve }))
  assert.equal(director.getProgram().base, 'cyan')
  finishTool({ isError: false })
  await toolPromise
  assert.equal(director.getProgram().base, 'blue')

  emit('subagent/start', { id: 'child', parentSessionId: 's-a' })
  assert.equal(director.getProgram().base, 'purple')
  emit('subagent/end', { id: 'child' })

  emit('agent/status', { agent: agentB, status: 'running' })
  emit('agent/turn-stopping', { agent: agentA })
  assert.equal(director.getProgram().flash.kind, 'complete')
  assert.equal(director.getProgram().base, 'blue')

  let resolveApproval
  const approvalPromise = (listeners.get('approval/request')[0])(
    { agent: agentB },
    () => new Promise((resolve) => { resolveApproval = resolve }),
  )
  await new Promise(r => setTimeout(r, 5))
  assert.equal(director.getProgram().base, 'amber')
  assert.equal(director.getProgram().pending, true)
  assert.equal(director.getProgram().working, true) // A is still running
  resolveApproval('allowed-once')
  await approvalPromise
  assert.equal(director.getProgram().base, 'blue')

  emit('agent/turn-stopping', { agent: agentA })
  emit('agent/status', { agent: agentA, status: 'idle' })
  emit('agent/turn-stopping', { agent: agentB })
  emit('agent/status', { agent: agentB, status: 'idle' })
  assert.equal(director.getProgram().base, null)
  assert.equal(director.getProgram().ending.kind, 'green')

  const director2 = new LightingDirector()
  listeners.clear()
  director2.attach(ctx)
  emit('agent/status', { agent: agentA, status: 'running' })
  emit('agent/error', { agent: agentA })
  emit('agent/status', { agent: agentA, status: 'idle' })
  assert.equal(director2.getProgram().flash.kind, 'error')
  assert.equal(director2.getProgram().ending, null)

  const director3 = new LightingDirector()
  listeners.clear()
  director3.attach(ctx)
  emit('agent/status', { agent: agentA, status: 'running' })
  emit('agent/turn-stopping', { agent: agentA })
  emit('agent/status', { agent: agentA, status: 'idle' })
  assert.equal(director3.getProgram().ending.kind, 'green')
  emit('agent/error', { agent: agentA })
  assert.equal(director3.getProgram().flash.kind, 'error')
  assert.equal(director3.getProgram().ending, null)

  // Subagent completion must not flash.
  const director4 = new LightingDirector()
  listeners.clear()
  director4.attach(ctx)
  emit('agent/status', { agent: agentA, status: 'running' })
  emit('subagent/start', { id: 'child', parentSessionId: 's-a' })
  emit('agent/turn-stopping', { agent: { id: 'child' } })
  assert.equal(director4.getProgram().flash, null)

  director.dispose()
  director2.dispose()
  director3.dispose()
  director4.dispose()
})

test('a short cyan→blue tool-boundary settle prevents blue flicker between fast tools', async () => {
  const director = new LightingDirector({ baseHoldMs: 40 })
  director.runningByAgent.add('root')
  director.activeTools = 1
  director._recompute()
  assert.equal(director.getProgram().base, 'cyan')
  director.activeTools = 0
  director._recompute()
  assert.equal(director.getProgram().base, 'cyan')
  await new Promise(resolve => setTimeout(resolve, 70))
  assert.equal(director.getProgram().base, 'blue')
  director.dispose()
})

test('pending-only amber farewell is not restarted after its retain window', async () => {
  const listeners = new Map()
  const ctx = {
    get() { return undefined },
    on(event, fn) {
      const list = listeners.get(event) || []
      list.push(fn)
      listeners.set(event, list)
      return () => {}
    },
  }
  const emit = (event, ...args) => {
    for (const fn of listeners.get(event) || []) fn(...args)
  }
  const director = new LightingDirector()
  director.attach(ctx)
  const agent = { id: 'solo' }
  emit('agent/status', { agent, status: 'running' })

  let resolveApproval
  const pending = (listeners.get('approval/request')[0])(
    { agent },
    () => new Promise((resolve) => { resolveApproval = resolve }),
  )
  await new Promise(r => setTimeout(r, 5))
  assert.equal(director.getProgram().base, null)
  assert.equal(director.getProgram().ending.kind, 'amber')
  const firstEndingId = director.getProgram().ending.id

  // Simulate the retain window elapsing, then a benign recompute.
  director.getProgram().ending.startedAtMs -= 5000
  emit('agent/status', { agent: { id: 'unrelated' }, status: 'idle' })
  assert.equal(director.getProgram().ending, null)
  emit('agent/status', { agent: { id: 'unrelated' }, status: 'idle' })
  assert.equal(director.getProgram().ending, null)
  assert.ok(firstEndingId > 0)

  resolveApproval('allowed-once')
  await pending
  director.dispose()
})

test('AuraController owns hardware for a live program and releases when the ending settles', async () => {
  const registry = createDefaultDriverRegistry()
  const desc = {
    vendorId: 0x3854,
    productId: 0x0303,
    productName: 'MADE90 24-2.4G',
    usagePage: 0xff60,
    usage: 0x61,
    interfaceNumber: 2,
  }
  let activeIntervals = 0
  const port = new MockHidPort(desc)
  const controller = new AuraController({
    registry,
    discoverPorts: async () => [{
      key: 'mock:1',
      descriptor: desc,
      open: async () => {
        port.closed = false
        return port
      },
    }],
    scheduleInterval(fn, ms) {
      activeIntervals++
      const id = setInterval(fn, ms)
      id.unref?.()
      return () => {
        activeIntervals--
        clearInterval(id)
      }
    },
  })

  try {
    await controller.configure({ enabled: true, zones: ['ambient'], brightness: 80, colorMode: 'state', motion: 'steady', idleHoldMs: 0 })
    await controller.scanNow()
    assert.equal(activeIntervals, 0)
    assert.equal(controller.snapshot().detected, true)
    assert.equal(controller.snapshot().connected, false)

    controller.setProgram(makeProgram({ base: 'blue' }))
    assert.ok(activeIntervals >= 1)
    await new Promise(r => setTimeout(r, 120))
    assert.equal(controller.snapshot().connected, true)
    assert.equal(controller.snapshot().lighting.base, 'blue')

    controller.setProgram(createProgram(Date.now()))
    await new Promise(r => setTimeout(r, 140))
    assert.equal(activeIntervals, 0)
    assert.equal(controller.snapshot().connected, false)
    assert.equal(controller.snapshot().detected, true)

    controller.preview('awaiting_human', 500)
    assert.equal(controller.snapshot().activeState.kind, 'awaiting_human')
    await new Promise(r => setTimeout(r, 580))
    assert.equal(controller.snapshot().activeState.kind, 'idle')
  } finally {
    await controller.dispose()
  }
})

test('prewarm owns the device before a flash preview even without an idle hold', async () => {
  const registry = createDefaultDriverRegistry()
  const desc = {
    vendorId: 0x3854,
    productId: 0x0303,
    productName: 'MADE90 24-2.4G',
    usagePage: 0xff60,
    usage: 0x61,
    interfaceNumber: 2,
  }
  const port = new MockHidPort(desc)
  let opens = 0
  const controller = new AuraController({
    registry,
    discoverPorts: async () => [{
      key: 'mock:prewarm',
      descriptor: desc,
      open: async () => {
        opens++
        port.closed = false
        return port
      },
    }],
    scheduleInterval(fn, ms) {
      const id = setInterval(fn, ms)
      id.unref?.()
      return () => clearInterval(id)
    },
  })

  try {
    await controller.configure({ enabled: true, zones: ['ambient'], brightness: 80, colorMode: 'state', motion: 'steady', idleHoldMs: 0 })
    await controller.scanNow()
    assert.equal(controller.snapshot().connected, false)
    // The idle scan probes access once (open + close); prewarm then acquires.
    assert.equal(opens, 1)

    await controller.prewarm()
    assert.equal(controller.snapshot().connected, true)
    assert.equal(opens, 2)

    // The preview now starts with a warm handle instead of acquiring during
    // the (shorter than takeover) flash.
    controller.preview('error', 400)
    assert.equal(controller.snapshot().activeState.kind, 'error')
    assert.equal(controller.snapshot().connected, true)

    await new Promise(resolve => setTimeout(resolve, 700))
    assert.equal(controller.snapshot().connected, false)
    assert.equal(controller.snapshot().detected, true)
  } finally {
    await controller.dispose()
  }
})

test('controller clears the flash option once the alert ends so the base can breathe', async () => {
  const seen = []
  const driver = {
    id: 'probe-driver',
    displayName: 'Probe',
    verified: false,
    filters: [],
    capabilities: {
      zones: ['ambient'],
      defaultZones: ['ambient'],
      color: true,
      layout: 'area',
      motions: ['steady', 'breath'],
      flowStyles: [],
      maxFps: 60,
      keepAliveMs: null,
    },
    presentation: { defaultColorMode: 'state', defaultMotion: 'breath' },
    match: () => true,
    getLamps: () => [{ id: 0, zone: 'ambient', u: 0.5, v: 0.5 }],
    async acquire() { return {} },
    async render(_session, _buffer, options = {}) {
      seen.push({ at: Date.now(), flash: options.flash ?? null, flashId: options.flashId ?? null })
    },
    async release() {},
  }
  const desc = {
    vendorId: 0x1234,
    productId: 0x5678,
    productName: 'Probe',
    usagePage: 0xff00,
    usage: 0x01,
    interfaceNumber: 0,
  }
  const controller = new AuraController({
    registry: new DriverRegistry([driver]),
    discoverPorts: async () => [{
      key: 'mock:probe',
      descriptor: desc,
      open: async () => ({ info: desc, async close() {} }),
    }],
    scheduleInterval(fn, ms) {
      const id = setInterval(fn, ms)
      id.unref?.()
      return () => clearInterval(id)
    },
  })

  try {
    await controller.configure({ enabled: true, zones: ['ambient'], colorMode: 'state', motion: 'breath' })
    controller.preview('awaiting_human', 2000)
    await new Promise(resolve => setTimeout(resolve, 900))

    const alert = seen.find(entry => entry.flash === 'attention')
    assert.ok(alert, 'attention flash reaches the driver')
    assert.ok(alert.flashId !== null)
    // After the alert the driver must see flash=null so a firmware-effect
    // device can switch from the static alert colour back to amber breathing.
    const afterAlert = seen.filter(entry => entry.at > alert.at + 500)
    assert.ok(afterAlert.length > 0)
    assert.ok(afterAlert.every(entry => entry.flash === null && entry.flashId === null))
  } finally {
    await controller.dispose()
  }
})

test('controller forwards an active ending to the driver and retires it', async () => {
  const seen = []
  const driver = {
    id: 'ending-probe',
    displayName: 'Ending probe',
    verified: false,
    filters: [],
    capabilities: {
      zones: ['ambient'],
      defaultZones: ['ambient'],
      color: true,
      layout: 'area',
      motions: ['steady', 'breath'],
      flowStyles: [],
      maxFps: 60,
      keepAliveMs: null,
    },
    presentation: {
      defaultColorMode: 'state',
      defaultMotion: 'breath',
      endingStyles: { green: { durationMs: 400 } },
    },
    match: () => true,
    getLamps: () => [{ id: 0, zone: 'ambient', u: 0.5, v: 0.5 }],
    async acquire() { return {} },
    async render(_session, _buffer, options = {}) {
      seen.push({
        at: Date.now(),
        ending: options.ending ?? null,
        endingId: options.endingId ?? null,
      })
    },
    async release() {},
  }
  const desc = {
    vendorId: 0x1234,
    productId: 0x9abc,
    productName: 'Ending probe',
    usagePage: 0xff00,
    usage: 0x01,
    interfaceNumber: 0,
  }
  const controller = new AuraController({
    registry: new DriverRegistry([driver]),
    discoverPorts: async () => [{
      key: 'mock:ending',
      descriptor: desc,
      open: async () => ({ info: desc, async close() {} }),
    }],
    scheduleInterval(fn, ms) {
      const id = setInterval(fn, ms)
      id.unref?.()
      return () => clearInterval(id)
    },
  })

  try {
    await controller.configure({ enabled: true, zones: ['ambient'], colorMode: 'state', motion: 'breath' })
    const program = createProgram(Date.now())
    program.ending = { id: 5, kind: 'green', startedAtMs: Date.now() }
    controller.setProgram(program)
    await new Promise(resolve => setTimeout(resolve, 150))

    const live = seen.filter(entry => entry.ending === 'green')
    assert.ok(live.length > 0, 'the active ending reaches the driver')
    assert.ok(live.every(entry => entry.endingId === 5))

    // Past the 400 ms ending the driver must see ending=null so a firmware
    // effect can hand the board back instead of holding the cue colour.  The
    // black idle frame is the next changed render, so it is the transition that
    // proves the cue stopped travelling with the program.
    await new Promise(resolve => setTimeout(resolve, 500))
    assert.ok(
      seen.some(entry => entry.at > live[0].at + 300 && entry.ending === null && entry.endingId === null),
      'the retired ending reaches the driver as null',
    )
  } finally {
    await controller.dispose()
  }
})

test('controller releases a stale sink when the HID path changes after sleep', async () => {
  const desc = {
    vendorId: 0x3854,
    productId: 0x0303,
    productName: 'MADE90 24-2.4G',
    usagePage: 0xff60,
    usage: 0x61,
    interfaceNumber: 2,
  }
  const oldPort = new MockHidPort(desc)
  const newPort = new MockHidPort(desc)
  let key = 'mock:old'
  let opens = 0
  const controller = new AuraController({
    registry: createDefaultDriverRegistry(),
    discoverPorts: async () => [{
      key,
      descriptor: desc,
      open: async () => {
        opens++
        return key === 'mock:old' ? oldPort : newPort
      },
    }],
    scheduleInterval(fn, ms) {
      const id = setInterval(fn, ms)
      id.unref?.()
      return () => clearInterval(id)
    },
  })

  try {
    await controller.configure({ enabled: true, zones: ['ambient'], colorMode: 'state', motion: 'steady' })
    controller.setProgram(makeProgram({ base: 'blue' }))
    await new Promise(r => setTimeout(r, 120))
    assert.equal(opens, 1)
    assert.equal(oldPort.closed, false)

    key = 'mock:new'
    await controller.scanNow()
    assert.equal(opens, 2)
    assert.equal(oldPort.closed, true)
    assert.equal(newPort.closed, false)
    assert.equal(controller.snapshot().devices[0].key, 'mock:new')
  } finally {
    await controller.dispose()
  }
})

function makeRecordingController() {
  const frames = []
  const state = { released: false, closed: false }
  const desc = {
    vendorId: 0x1209,
    productId: 0x0001,
    productName: 'Recording strip',
    usagePage: 0xff60,
    usage: 0x61,
    interfaceNumber: 1,
  }
  const driver = {
    id: 'recording-line',
    displayName: 'Recording line',
    filters: [],
    capabilities: {
      zones: ['ambient'],
      color: true,
      layout: 'line',
      motions: ['steady'],
      maxFps: 60,
      keepAliveMs: 1000,
    },
    presentation: null,
    match: () => true,
    getLamps: () => [{ id: 0, u: 0, v: 0.5 }, { id: 1, u: 1, v: 0.5 }],
    async acquire() { return {} },
    async render(_session, buffer) { frames.push(Array.from(buffer)) },
    async release() { state.released = true },
  }
  const port = { info: desc, async close() { state.closed = true } }
  const controller = new AuraController({
    registry: new DriverRegistry([driver]),
    discoverPorts: async () => [{ key: 'mock:recording', descriptor: desc, open: async () => port }],
    scheduleInterval(fn, ms) {
      const id = setInterval(fn, ms)
      id.unref?.()
      return () => clearInterval(id)
    },
  })
  return { controller, frames, state }
}

test('idle hold keeps the HID handle warm, then releases when the window elapses', async () => {
  const { controller, state } = makeRecordingController()
  try {
    await controller.configure({
      enabled: true,
      zones: ['ambient'],
      brightness: 100,
      colorMode: 'state',
      motion: 'steady',
      idleHoldMs: 500,
    })
    controller.setProgram(makeProgram({ base: 'blue' }))
    await new Promise(r => setTimeout(r, 120))
    assert.equal(controller.snapshot().connected, true)

    controller.setProgram(createProgram(Date.now()))
    await new Promise(r => setTimeout(r, 100))
    assert.equal(controller.snapshot().connected, true, 'handle stays warm inside the idle window')

    // 500ms idle hold + up to one 200ms tick + the 3x55ms farewell.
    await new Promise(r => setTimeout(r, 1500))
    assert.equal(controller.snapshot().connected, false)
    assert.equal(state.released, true)
  } finally {
    await controller.dispose()
  }
})

test('disabling sync dims the live frame in three steps before releasing', async () => {
  const { controller, frames, state } = makeRecordingController()
  try {
    await controller.configure({
      enabled: true,
      zones: ['ambient'],
      brightness: 100,
      colorMode: 'state',
      motion: 'steady',
      idleHoldMs: 0,
    })
    controller.setProgram(makeProgram({ base: 'blue' }))
    await new Promise(r => setTimeout(r, 320))
    const peak = Math.max(...frames.at(-1))
    assert.ok(peak > 200, `expected a lit frame before release, got ${peak}`)

    await controller.configure({ enabled: false })
    assert.equal(controller.snapshot().connected, false)
    assert.equal(state.released, true)

    const tail = frames.slice(-3).map(frame => Math.max(...frame))
    assert.equal(tail[2], 0)
    assert.ok(tail[1] < tail[0], 'farewell must fade monotonically')
    assert.ok(tail[0] <= peak)
  } finally {
    await controller.dispose()
  }
})

test('clearing a preview fades the previous colour out instead of cutting to black', async () => {
  const { controller, frames } = makeRecordingController()
  try {
    await controller.configure({
      enabled: true,
      zones: ['ambient'],
      brightness: 100,
      colorMode: 'state',
      motion: 'steady',
      idleHoldMs: 0,
    })
    controller.setProgram(createProgram(Date.now()))
    controller.preview('streaming', 5000)
    await new Promise(r => setTimeout(r, 700))
    const lit = Math.max(...frames.at(-1))
    assert.ok(lit > 150, `expected a lit preview frame, got ${lit}`)

    controller.clearPreview()
    const retiring = controller._effectiveProgram(Date.now())
    assert.equal(retiring.base, null)
    assert.equal(retiring.prevBase, 'blue')
    assert.equal(programIsSettling(retiring, Date.now()), true)

    await new Promise(r => setTimeout(r, 120))
    const fading = Math.max(...frames.at(-1))
    assert.ok(fading < lit, `expected the hand-off to dim, got ${fading} vs ${lit}`)
  } finally {
    await controller.dispose()
  }
})

test('steady mode animates a base transition then downshifts to the steady cadence', async () => {
  const { controller } = makeRecordingController()
  try {
    await controller.configure({
      enabled: true,
      zones: ['ambient'],
      brightness: 100,
      colorMode: 'state',
      motion: 'steady',
      fps: 45,
      idleHoldMs: 0,
    })
    controller.setProgram({ ...makeProgram({ base: 'cyan' }), prevBase: 'blue', baseChangedAtMs: Date.now() })
    await new Promise(r => setTimeout(r, 90))
    assert.ok(controller.currentIntervalMs <= 40, `expected animation cadence, got ${controller.currentIntervalMs}`)

    await new Promise(r => setTimeout(r, 700))
    assert.equal(controller.currentIntervalMs, 200, 'steady cadence resumes after the crossfade')
  } finally {
    await controller.dispose()
  }
})

test('a failed HID handshake closes the port so the keyboard can be re-acquired', async () => {
  const desc = {
    vendorId: 0x1209,
    productId: 0x0002,
    productName: 'Flaky strip',
    usagePage: 0xff60,
    usage: 0x61,
    interfaceNumber: 1,
  }
  const state = { opens: 0, closes: 0, fail: true }
  const port = { info: desc, async close() { state.closes++ } }
  const driver = {
    id: 'flaky-line',
    displayName: 'Flaky line',
    filters: [],
    capabilities: { zones: ['ambient'], color: true, layout: 'line', motions: ['steady'], maxFps: 60, keepAliveMs: null },
    presentation: null,
    match: () => true,
    getLamps: () => [{ id: 0, u: 0, v: 0.5 }],
    async acquire() {
      // Mirrors a sleeping MADE90: the takeover times out.
      if (state.fail) throw new Error('MelGeek wireless ACK timeout for command 0x85')
      return {}
    },
    async render() {},
    async release() {},
  }
  const controller = new AuraController({
    registry: new DriverRegistry([driver]),
    discoverPorts: async () => [{
      key: 'mock:flaky',
      descriptor: desc,
      open: async () => {
        state.opens++
        return port
      },
    }],
    scheduleInterval() { return () => {} },
  })
  try {
    await controller.configure({ enabled: true, zones: ['ambient'], colorMode: 'state', motion: 'steady', idleHoldMs: 0 })
    controller.setProgram(makeProgram({ base: 'blue' }))
    await new Promise(r => setTimeout(r, 60))
    assert.ok(state.opens >= 1)
    assert.equal(state.closes, state.opens, 'every failed open must be closed again')
    assert.match(controller.snapshot().lastError, /timeout/i)
    assert.equal(controller.snapshot().connected, false)

    state.fail = false
    await controller.scanNow()
    assert.equal(controller.snapshot().connected, true)
  } finally {
    await controller.dispose()
  }
})

test('a failed HID write hands the keyboard back before closing the port', async () => {
  const desc = {
    vendorId: 0x1209,
    productId: 0x0003,
    productName: 'Flaky render strip',
    usagePage: 0xff60,
    usage: 0x61,
    interfaceNumber: 1,
  }
  const state = { opens: 0, closes: 0, releases: 0, renderError: true }
  const port = {
    info: desc,
    closed: false,
    async close() {
      if (!this.closed) {
        this.closed = true
        state.closes++
      }
    },
  }
  const driver = {
    id: 'flaky-render-line',
    displayName: 'Flaky render line',
    filters: [],
    capabilities: { zones: ['ambient'], color: true, layout: 'line', motions: ['steady'], maxFps: 60, keepAliveMs: null },
    presentation: null,
    match: () => true,
    getLamps: () => [{ id: 0, u: 0, v: 0.5 }],
    async acquire() { return {} },
    async render() {
      if (state.renderError) throw new Error('HID write failed mid-frame')
    },
    async release() {
      state.releases++
      await port.close()
    },
  }
  const controller = new AuraController({
    registry: new DriverRegistry([driver]),
    discoverPorts: async () => [{
      key: 'mock:flaky-render',
      descriptor: desc,
      open: async () => {
        state.opens++
        return port
      },
    }],
    scheduleInterval(fn, ms) {
      const id = setInterval(fn, ms)
      id.unref?.()
      return () => clearInterval(id)
    },
  })
  try {
    await controller.configure({ enabled: true, zones: ['ambient'], colorMode: 'state', motion: 'steady', idleHoldMs: 0 })
    controller.setProgram(makeProgram({ base: 'blue' }))
    await new Promise(r => setTimeout(r, 80))

    assert.equal(controller.snapshot().connected, false)
    assert.match(controller.snapshot().lastError, /HID write failed/)
    assert.equal(state.releases, 1, 'a failed write must attempt a best-effort hand-back')
    assert.equal(port.closed, true)
    assert.equal(state.closes, 1)

    state.renderError = false
    await controller.scanNow()
    assert.equal(state.opens, 2)
    assert.equal(controller.snapshot().connected, true)
  } finally {
    await controller.dispose()
  }
})

test('release waits for an in-flight HID write instead of overlapping it', async () => {
  const desc = {
    vendorId: 0x1209,
    productId: 0x0004,
    productName: 'Slow render strip',
    usagePage: 0xff60,
    usage: 0x61,
    interfaceNumber: 1,
  }
  const renderDelayMs = 120
  const events = []
  const state = { active: 0, maxActive: 0, releases: 0, releaseSawActive: false }
  const port = { info: desc, closed: false, async close() { this.closed = true } }
  const driver = {
    id: 'slow-render-line',
    displayName: 'Slow render line',
    filters: [],
    capabilities: { zones: ['ambient'], color: true, layout: 'line', motions: ['steady', 'breath'], maxFps: 60, keepAliveMs: null },
    presentation: null,
    match: () => true,
    getLamps: () => [{ id: 0, u: 0, v: 0.5 }, { id: 1, u: 1, v: 0.5 }],
    async acquire() { return {} },
    async render() {
      state.active++
      state.maxActive = Math.max(state.maxActive, state.active)
      events.push('render:start')
      await new Promise(r => setTimeout(r, renderDelayMs))
      events.push('render:end')
      state.active--
    },
    async release() {
      state.releases++
      if (state.active > 0) state.releaseSawActive = true
      events.push('release')
      await port.close()
    },
  }
  const controller = new AuraController({
    registry: new DriverRegistry([driver]),
    discoverPorts: async () => [{
      key: 'mock:slow-render',
      descriptor: desc,
      open: async () => port,
    }],
    scheduleInterval(fn, ms) {
      const id = setInterval(fn, ms)
      id.unref?.()
      return () => clearInterval(id)
    },
  })
  try {
    await controller.configure({
      enabled: true,
      zones: ['ambient'],
      brightness: 100,
      colorMode: 'state',
      motion: 'breath',
      fps: 60,
      idleHoldMs: 0,
    })
    controller.setProgram(makeProgram({ base: 'blue' }))
    for (let i = 0; i < 100 && !events.includes('render:start'); i++) {
      await new Promise(r => setTimeout(r, 5))
    }
    assert.ok(events.includes('render:start'), 'expected a render to start')

    await controller.configure({ enabled: false })

    assert.equal(state.maxActive, 1, 'release must not overlap an in-flight write')
    assert.equal(state.releaseSawActive, false, 'release must run after the write settles')
    assert.equal(state.releases, 1)
    assert.ok(events.lastIndexOf('release') > events.lastIndexOf('render:end'))
  } finally {
    await controller.dispose()
  }
})

test('permission denied is classified, keeps the device visible, and clears after the udev rule lands', async () => {
  const desc = {
    vendorId: 0x046d,
    productId: 0xc35b,
    productName: 'PRO X RAPID',
    usagePage: 0xff00,
    usage: 0x01,
    interfaceNumber: 2,
  }
  const state = { deny: true }
  const driver = {
    id: 'permission-probe',
    displayName: 'Permission probe',
    filters: [],
    capabilities: { zones: ['ambient'], color: true, layout: 'area', motions: ['steady'], maxFps: 60, keepAliveMs: null },
    presentation: null,
    match: () => true,
    getLamps: () => [{ id: 0, u: 0.5, v: 0.5 }],
    async acquire() { return {} },
    async render() {},
    async release() {},
  }
  const controller = new AuraController({
    registry: new DriverRegistry([driver]),
    discoverPorts: async () => [{
      key: 'mock:permission',
      descriptor: desc,
      open: async () => {
        if (state.deny) throw new Error("Failed to open a device with path '/dev/hidraw4': Permission denied")
        return { info: desc, async close() {} }
      },
    }],
    scheduleInterval(fn, ms) {
      const id = setInterval(fn, ms)
      id.unref?.()
      return () => clearInterval(id)
    },
  })
  try {
    await controller.configure({ enabled: true, zones: ['ambient'], colorMode: 'state', motion: 'steady', idleHoldMs: 0 })

    // Startup/idle scan probes access, so a permission failure surfaces before
    // the first takeover attempt instead of looking like a healthy idle device.
    await controller.scanNow()
    await new Promise(resolve => setTimeout(resolve, 40))
    const idleBlocked = controller.snapshot()
    assert.equal(idleBlocked.connected, false)
    assert.equal(idleBlocked.detected, true)
    assert.equal(idleBlocked.lastErrorCode, 'permission-denied')
    assert.equal(idleBlocked.permissionBlocked.length, 1)

    controller.setProgram(makeProgram({ base: 'blue' }))
    await new Promise(resolve => setTimeout(resolve, 80))

    const blocked = controller.snapshot()
    assert.equal(blocked.connected, false)
    assert.equal(blocked.detected, true)
    assert.equal(blocked.lastErrorCode, 'permission-denied')
    assert.match(blocked.lastError, /permission denied/i)
    assert.equal(blocked.permissionBlocked.length, 1)
    assert.equal(blocked.permissionBlocked[0].descriptor.vendorId, 0x046d)
    assert.equal(blocked.permissionBlocked[0].descriptor.productId, 0xc35b)
    assert.equal(blocked.permissionBlocked[0].descriptor.interfaceNumber, 2)
    // The Host turns exactly this payload into the Settings udev hint.
    assert.match(buildUdevRuleLines(blocked.permissionBlocked.map(entry => entry.descriptor))[0], /046d/)

    state.deny = false
    // Idle program: no takeover attempt, but an explicit rescan must still
    // probe the blocked node and clear the hint once access is fixed.
    controller.setProgram(createProgram(Date.now()))
    await controller.scanNow()
    await new Promise(resolve => setTimeout(resolve, 60))
    const probed = controller.snapshot()
    assert.equal(probed.connected, false)
    assert.equal(probed.lastErrorCode, null)
    assert.equal(probed.permissionBlocked.length, 0)

    // A live program then acquires as usual.
    controller.setProgram(makeProgram({ base: 'blue' }))
    await new Promise(resolve => setTimeout(resolve, 80))
    const healed = controller.snapshot()
    assert.equal(healed.connected, true)
    assert.equal(healed.lastErrorCode, null)
    assert.equal(healed.permissionBlocked.length, 0)
  } finally {
    await controller.dispose()
  }
})

function createHostMock(entryId, editor, cleanups) {
  const refs = { route: null, tool: null }
  const handlers = new Map()
  const ctx = {
    fiber: { entry: { id: entryId, options: { id: entryId } } },
    get(key) { return key === 'configEditor' ? editor : undefined },
    on(event, fn) {
      handlers.set(event, fn)
      return () => {}
    },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return () => {}
    },
    inject(deps, cb) {
      if (deps[0] === 'connection') {
        cb({
          effect: ctx.effect,
          connection: {
            fetch: {
              register(route) {
                refs.route = route
                return async () => {}
              },
            },
          },
        })
      } else if (deps[0] === 'tools') {
        cb({
          effect: ctx.effect,
          tools: {
            register(def) {
              refs.tool = def
              return () => {}
            },
          },
        })
      }
    },
  }
  return { ctx, refs, handlers }
}

function postAura(route, payload) {
  return route.fetch(new Request('http://127.0.0.1/api/dsh-aura', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  }))
}

test('Host plugin registers route + aura_control tool, normalizes mode config, and previews under the new program model', async () => {
  const cleanups = []
  let diskWrites = 0
  const mockEditor = {
    async edit(_entry, change) {
      diskWrites++
      return change({}, {})
    },
  }
  const { ctx, refs } = createHostMock('dsh-aura', mockEditor, cleanups)

  const volatileConfig = HostConfigSchema({ brightness: 65, fps: 60, colorMode: 'single', motion: 'breath', singleColor: '#123456', transportMode: 'webhid' })
  assert.equal(typeof volatileConfig.singleColor.get, 'function')
  assert.equal(volatileConfig.singleColor.get(), '#123456')

  applyHostPlugin(ctx, volatileConfig)
  assert.ok(refs.route)
  assert.equal(refs.route.path, '/api/dsh-aura')
  assert.ok(refs.tool)
  assert.equal(refs.tool.name, 'aura_control')

  const getRes = await refs.route.fetch(new Request('http://127.0.0.1/api/dsh-aura?since=0'))
  const getJson = await getRes.json()
  assert.equal(getJson.ok, true)
  assert.equal(getJson.config.brightness, 65)
  assert.equal(getJson.config.fps, 60)
  assert.equal(getJson.config.colorMode, 'single')
  assert.equal(getJson.config.motion, 'breath')
  assert.ok(getJson.lighting)
  assert.ok(Array.isArray(getJson.drivers))
  assert.ok(getJson.drivers.some(d => d.id === 'melgeek-made90'))
  assert.ok(getJson.drivers.find(d => d.id === 'melgeek-made90').capabilities.motions.includes('flow'))
  assert.equal(getJson.persist.dirty, false)
  assert.equal(getJson.persist.error, null)

  // aura_control status render must surface the Linux udev hint instead of
  // leaving the failure as a bare "Permission denied".
  const rendered = refs.tool.output.render({}, {
    ok: true,
    activeTransport: 'host',
    host: {
      devices: [],
      lastErrorCode: 'permission-denied',
      udev: { command: 'sudo tee /etc/udev/rules.d/70-dsh-aura.rules >/dev/null <<\'EOF\'' },
    },
  })
  assert.match(rendered[0].text, /permission denied: install the udev rule/)

  const cfgRes = await refs.tool.execute({ action: 'configure', colorMode: 'state', motion: 'flow', blinkScale: 1.5 })
  assert.equal(cfgRes.config.colorMode, 'state')
  assert.equal(cfgRes.config.motion, 'flow')
  assert.equal(cfgRes.config.blinkScale, 1.5)
  assert.equal(cfgRes.config.fps, 60)
  assert.equal(cfgRes.persisted, true)
  assert.equal(cfgRes.queued, false)
  assert.equal(cfgRes.persist.dirty, false)
  assert.ok(cfgRes.persist.lastSavedAt > 0)
  assert.equal(diskWrites, 1)

  const toolRes = await refs.tool.execute({ action: 'preview', effect: 'completed', durationMs: 600 })
  assert.equal(toolRes.ok, true)
  assert.equal(toolRes.lighting.flash.kind, 'complete')
  assert.equal(toolRes.state.kind, 'completed')
  assert.equal(diskWrites, 1)

  // The tool writes immediately; the HTTP path used by the settings sliders
  // keeps the debounce and reports the write as queued.
  const sliderRes = await postAura(refs.route, { action: 'configure', brightness: 52 })
  const sliderJson = await sliderRes.json()
  assert.equal(sliderJson.ok, true)
  assert.equal(sliderJson.persisted, false)
  assert.equal(sliderJson.queued, true)
  assert.equal(sliderJson.persist.dirty, true)
  assert.equal(sliderJson.config.brightness, 52)
  assert.equal(diskWrites, 1)

  await new Promise(resolve => setTimeout(resolve, 1700))
  assert.equal(diskWrites, 2)

  const afterRes = await refs.route.fetch(new Request('http://127.0.0.1/api/dsh-aura?since=0'))
  const afterJson = await afterRes.json()
  assert.equal(afterJson.persist.dirty, false)
  assert.equal(afterJson.persist.error, null)
  assert.ok(afterJson.persist.lastSavedAt > 0)

  const normalized = normalizeAuraConfig({ idleBehavior: 'dim', motion: 'nonsense', blinkScale: 9 })
  assert.equal('idleBehavior' in normalized, false)
  assert.equal(normalized.motion, 'auto')
  assert.equal(normalized.blinkScale, 2)

  const root = process.cwd()
  for (const rel of ['icon.svg', 'client.js', 'cordis.patch.yml', 'locale/zh.json', 'locale/en.json', 'docs/DETAIL.md', 'docs/DETAIL.zh.md', 'docs/preview.svg']) {
    assert.equal(fs.existsSync(path.join(root, rel)), true, `Missing required package file: ${rel}`)
  }

  for (const cleanup of cleanups) {
    await cleanup()
  }
})

test('Host persistence reports an editor rejection instead of claiming success', async () => {
  const cleanups = []
  let writes = 0
  const editor = {
    async edit(_entry, change) {
      writes++
      if (writes === 2) throw new Error('overridden by a home patch')
      return change({}, {})
    },
  }
  const { ctx, refs } = createHostMock('dsh-aura-fail', editor, cleanups)
  applyHostPlugin(ctx, HostConfigSchema({ brightness: 65, transportMode: 'webhid' }))

  const ok = await refs.tool.execute({ action: 'configure', colorMode: 'state' })
  assert.equal(ok.persisted, true)
  assert.equal(writes, 1)

  const bad = await refs.tool.execute({ action: 'configure', colorMode: 'single' })
  assert.equal(bad.ok, true)
  assert.equal(bad.persisted, false)
  assert.equal(bad.queued, false)
  assert.match(bad.persist.error, /home patch/)
  assert.equal(bad.persist.dirty, true)
  assert.equal(writes, 2)

  for (const cleanup of cleanups) await cleanup()
})

test('Host persistence finishes a queued write after the plugin is re-applied', async () => {
  const id = 'dsh-aura-recover'
  const cleanupsA = []
  const editorA = { async edit(_entry, change) { return change({}, {}) } }
  const a = createHostMock(id, editorA, cleanupsA)
  applyHostPlugin(a.ctx, HostConfigSchema({ brightness: 40, transportMode: 'webhid' }))

  const queuedRes = await postAura(a.refs.route, { action: 'configure', brightness: 42 })
  const queued = await queuedRes.json()
  assert.equal(queued.queued, true)
  assert.equal(queued.persisted, false)

  for (const cleanup of cleanupsA) await cleanup()

  const cleanupsB = []
  let recovered = null
  let currentCtx = null
  const editorB = {
    async edit(_entry, change) {
      assert.equal(currentCtx?.fiber?.state, 2)
      recovered = change({}, {})
      return recovered
    },
  }
  const b = createHostMock(id, editorB, cleanupsB)
  currentCtx = b.ctx
  b.ctx.fiber.state = 1
  applyHostPlugin(b.ctx, HostConfigSchema({ brightness: 40, transportMode: 'webhid' }))
  b.ctx.fiber.state = 2
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(recovered?.brightness, 42)

  for (const cleanup of cleanupsB) await cleanup()
})

test('Host persistence keeps an external edit that lands inside the write window', async () => {
  const cleanups = []
  let externalFps = 30
  const rawConfig = {
    brightness: { get: () => 40 },
    fps: { get: () => externalFps },
    transportMode: { get: () => 'webhid' },
  }
  let written = null
  const editor = {
    async edit(_entry, change) {
      written = change({ fps: externalFps }, {})
      return written
    },
  }
  const { ctx, refs, handlers } = createHostMock('dsh-aura-merge', editor, cleanups)
  applyHostPlugin(ctx, rawConfig)

  const queuedRes = await postAura(refs.route, { action: 'configure', brightness: 50 })
  assert.equal((await queuedRes.json()).queued, true)

  externalFps = 25
  handlers.get('loader/volatile-update')()

  const statusRes = await refs.route.fetch(new Request('http://127.0.0.1/api/dsh-aura?since=0'))
  const status = await statusRes.json()
  assert.equal(status.config.brightness, 50)
  assert.equal(status.config.fps, 25)

  await new Promise(resolve => setTimeout(resolve, 1700))
  assert.equal(written?.brightness, 50)
  assert.equal(written?.fps, 25)

  for (const cleanup of cleanups) await cleanup()
})

test('Host persistence does not lose a newer immediate edit while a write is in flight', async () => {
  const cleanups = []
  const writes = []
  let releaseFirst
  const firstGate = new Promise((resolve) => { releaseFirst = resolve })
  const editor = {
    async edit(_entry, change) {
      const next = change({}, {})
      writes.push(next.brightness)
      if (writes.length === 1) await firstGate
      return next
    },
  }
  const { ctx, refs } = createHostMock('dsh-aura-drain', editor, cleanups)
  applyHostPlugin(ctx, HostConfigSchema({ brightness: 40, transportMode: 'webhid' }))

  const first = refs.tool.execute({ action: 'configure', brightness: 50 })
  await new Promise(resolve => setTimeout(resolve, 10))
  const second = refs.tool.execute({ action: 'configure', brightness: 60 })
  await new Promise(resolve => setTimeout(resolve, 10))
  releaseFirst()
  const [firstRes, secondRes] = await Promise.all([first, second])

  assert.equal(firstRes.persisted, true)
  assert.equal(secondRes.persisted, true)
  assert.equal(writes[writes.length - 1], 60)

  const statusRes = await refs.route.fetch(new Request('http://127.0.0.1/api/dsh-aura?since=0'))
  const status = await statusRes.json()
  assert.equal(status.config.brightness, 60)
  assert.equal(status.persist.dirty, false)

  for (const cleanup of cleanups) await cleanup()
})

class MockHidppPort {
  constructor({ control = 0x03, events = 0x05, profileMode = 0x03, activeProfile = 0x01, directory = null } = {}) {
    this.control = control
    this.events = events
    this.profileMode = profileMode
    this.activeProfile = activeProfile
    this.configureCalls = []
    this.effectWrites = []
    this.writes = []
    this.inbox = []
    this.closed = false
    // G PRO X TKL RAPID user directory: 3 lighting profiles + mode status +
    // analog keys, 56 bytes, as read from hardware.
    this.directory = directory ? new Uint8Array(directory) : new Uint8Array([
      0x30, 0x5c, 0xb9, 0xbd, 0x05,
      0x01, 0x81, 0x01, 0x40, 0x6d, 0x01, 0x01, 0x44, 0x60, 0x08,
      0x02, 0x81, 0x01, 0x40, 0x6d, 0x01, 0x01, 0x44, 0x60, 0x09,
      0x03, 0x81, 0x01, 0x40, 0x6d, 0x01, 0x01, 0x44, 0x60, 0x0a,
      0x05, 0x1b, 0x05, 0x40, 0x0d, 0x17, 0x44, 0x10, 0x66, 0x0d,
      0x06, 0x1b, 0x08, 0x00, 0xce, 0xd5, 0x96, 0x19, 0xfc, 0x0e,
      0xff,
    ])
  }

  enqueue(featureIndex, functionId, swId, params) {
    const report = new Uint8Array(4 + params.length)
    report[0] = 0x11
    report[1] = 0xff
    report[2] = featureIndex
    report[3] = ((functionId & 0x0f) << 4) | (swId & 0x0f)
    report.set(params, 4)
    this.inbox.push(report)
  }

  async writeOutput(reportId, payload) {
    const p = new Uint8Array(payload)
    this.writes.push({ reportId, payload: p })
    const feature = p[1]
    const fn = p[2] >> 4
    const swId = p[2] & 0x0f
    const params = p.subarray(3)

    if (feature === 0x00 && fn === 0x00) {
      const id = (params[0] << 8) | params[1]
      const index = id === 0x8071 ? 6 : id === 0x8101 ? 12 : 0
      this.enqueue(0x00, 0x00, swId, [index, 0, id === 0x8071 ? 4 : 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
      return
    }
    if (feature === 0x06 && fn === 0x05) {
      if (params[0] === 0x00) {
        this.enqueue(0x06, 0x05, swId, [0, this.control, this.events, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
      } else {
        this.control = params[1]
        this.events = params[2]
        this.enqueue(0x06, 0x05, swId, [1, this.control, this.events, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
      }
      return
    }
    if (feature === 0x06 && fn === 0x08) {
      this.enqueue(0x06, 0x08, swId, [1, params[1] ?? 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
      return
    }
    if (feature === 0x06 && fn === 0x00) {
      if (params[0] === 0x00 && params[1] === 0xff) {
        this.enqueue(0x06, 0x00, swId, [0, 0, 0, 1, 6, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
      } else {
        const effectIndex = params[1]
        const effectId = effectIndex === 0x01 ? 0x0001 : effectIndex === 0x00 ? 0x0000 : 0x000a
        this.enqueue(0x06, 0x00, swId, [0, effectIndex, (effectId >> 8) & 0xff, effectId & 0xff, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
      }
      return
    }
    if (feature === 0x06 && fn === 0x01) {
      this.effectWrites.push(Array.from(params))
      this.enqueue(0x06, 0x01, swId, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
      return
    }
    if (feature === 0x0c && fn === 0x06) {
      if (params[0] === 0x00) {
        this.enqueue(0x0c, 0x06, swId, [this.profileMode, 0x00, this.activeProfile, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
      } else {
        this.profileMode = params[0]
        this.enqueue(0x0c, 0x06, swId, [1, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
      }
      return
    }
    if (feature === 0x0c && fn === 0x08) {
      // fn8 Load: acknowledge; the directory bytes are served by fnC below.
      this.enqueue(0x0c, 0x08, swId, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
      return
    }
    if (feature === 0x0c && fn === 0x0c) {
      const offset = (params[0] << 8) | params[1]
      const chunk = new Uint8Array(16)
      for (let i = 0; i < 16; i++) chunk[i] = this.directory[offset + i] ?? 0
      this.enqueue(0x0c, 0x0c, swId, Array.from(chunk))
      return
    }
    if (feature === 0x0c && fn === 0x09) {
      this.configureCalls.push(Array.from(params))
      this.enqueue(0x0c, 0x09, swId, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
      return
    }
    this.enqueue(feature, fn, swId, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
  }

  async readInput(timeoutMs = 0) {
    if (this.inbox.length > 0) return this.inbox.shift()
    await new Promise(resolve => setTimeout(resolve, Math.min(Math.max(timeoutMs, 1), 20)))
    return this.inbox.shift() ?? null
  }

  async close() {
    this.closed = true
  }
}

test('Logitech PRO X TKL RAPID returns to firmware mode and restores the G HUB claim', async () => {
  const descriptor = {
    vendorId: 0x046d,
    productId: 0xc35b,
    productName: 'PRO X RAPID',
    usagePage: 0xff00,
    usage: 0x01,
    interfaceNumber: 2,
  }
  const registry = createDefaultDriverRegistry()
  const driver = registry.resolveDriver(descriptor)
  assert.ok(driver)
  assert.equal(driver.id, 'logitech-hidpp')
  assert.equal(driver.capabilities.layout, 'area')
  assert.deepEqual(driver.capabilities.motions, ['steady', 'breath'])
  assert.equal(driver.capabilities.flowStyles.length, 0)
  // The same HID interface is listed once as usage 1 and once as usage 2;
  // only the vendor HID++ collection (usage 1) may match.
  assert.equal(registry.resolveDriver({ ...descriptor, usage: 2 }), undefined)

  const port = new MockHidppPort()
  const session = await driver.acquire(port, new Set(['ambient']))
  assert.ok(session)
  assert.equal(port.control, 0x03)
  assert.equal(port.events, 0x05)

  assert.equal(driver.getLamps(new Set(['ambient'])).length, 90)

  await driver.render(session, new Uint8Array([255, 255, 255]), {
    motion: 'breath',
    brightness: 100,
    scales: { breathScale: 1 },
  })
  const breathWrites = port.effectWrites.filter(e => e[1] === 2)
  assert.equal(breathWrites.length, 1)
  assert.deepEqual(
    breathWrites[0].slice(0, 13),
    [0, 2, 255, 255, 255, 0x0b, 0xb8, 1, 100, 0, 0, 0, 1],
  )

  await driver.render(session, new Uint8Array([255, 255, 255]), {
    motion: 'breath',
    brightness: 100,
    scales: { breathScale: 1 },
  })
  assert.equal(port.effectWrites.filter(e => e[1] === 2).length, 1)

  await driver.render(session, new Uint8Array([255, 255, 255]), {
    motion: 'steady',
    brightness: 100,
  })
  const steady = port.effectWrites.filter(e => e[1] === 1).pop()
  assert.deepEqual(steady.slice(0, 6), [0, 1, 255, 255, 255, 0x02])

  const completedBefore = port.effectWrites.length
  await driver.render(session, new Uint8Array([0, 255, 0]), {
    motion: 'breath',
    brightness: 100,
    scales: { breathScale: 1 },
    preview: true,
    flash: 'complete',
    flashId: 3,
  })
  assert.equal(port.effectWrites.length, completedBefore + 1)
  // A cue is a short full-field colour: it is painted as one static firmware
  // effect immediately instead of waiting for the breathing trough.
  const completed = port.effectWrites.at(-1)
  assert.deepEqual(completed.slice(0, 5), [0, 1, 0, 255, 0])

  // Re-establish a breathing effect after the static cue, then verify a preview
  // colour change still waits for the trough.
  await driver.render(session, new Uint8Array([0, 0, 255]), {
    motion: 'breath',
    brightness: 100,
    scales: { breathScale: 1 },
    preview: true,
  })
  session.breathingSetAt = Date.now() - 100
  session.breathingPeriod = 1000
  const beforeTrough = port.effectWrites.length
  await driver.render(session, new Uint8Array([0, 255, 255]), {
    motion: 'breath',
    brightness: 100,
    scales: { breathScale: 1 },
    preview: true,
  })
  assert.equal(port.effectWrites.length, beforeTrough)
  session.breathingSetAt = Date.now() - 950
  await driver.render(session, new Uint8Array([0, 255, 255]), {
    motion: 'breath',
    brightness: 100,
    scales: { breathScale: 1 },
    preview: true,
  })
  assert.equal(port.effectWrites.length, beforeTrough + 1)

  await driver.release(session)
  assert.equal(port.closed, true)

  const swWrites = port.writes.filter(w => w.payload[1] === 0x06 && (w.payload[2] >> 4) === 0x05 && w.payload[3] === 0x01)
  assert.ok(swWrites.some(w => w.payload[4] === 0 && w.payload[5] === 0))
  const restore = swWrites[swWrites.length - 1]
  assert.equal(restore.payload[4], 0x03)
  assert.equal(restore.payload[5], 0x05)

  const modeWrites = port.writes.filter(w => w.payload[1] === 0x0c && (w.payload[2] >> 4) === 0x06)
  assert.ok(modeWrites.some(w => w.payload[3] === 0x05))
  assert.ok(modeWrites.some(w => w.payload[3] === 0x03))

  // fn9 Configure reactivates the stored profile and reloads its lighting.
  assert.equal(port.configureCalls.length, 1)
  assert.deepEqual(
    port.configureCalls[0].slice(0, 11),
    [0x81, 0x01, 0x01, 0x00, 0x01, 0x00, 0x6d, 0x01, 0x01, 0x44, 0x60],
  )

  const black = port.writes.filter(w => w.payload[1] === 0x06 && (w.payload[2] >> 4) === 0x01).pop()
  assert.equal(black.payload[5], 0)
  assert.equal(black.payload[6], 0)
  assert.equal(black.payload[7], 0)
})

test('Logitech driver flushes a pending preview colour before release', async () => {
  const descriptor = {
    vendorId: 0x046d,
    productId: 0xc35b,
    productName: 'PRO X RAPID',
    usagePage: 0xff00,
    usage: 0x01,
    interfaceNumber: 2,
  }
  const driver = createDefaultDriverRegistry().resolveDriver(descriptor)
  assert.ok(driver)
  const port = new MockHidppPort()
  const session = await driver.acquire(port, new Set(['ambient']))
  assert.ok(session)

  const opts = { motion: 'breath', brightness: 100, scales: { breathScale: 1 }, preview: true }
  await driver.render(session, new Uint8Array([255, 0, 0]), opts)
  const beforePending = port.effectWrites.length

  // Force the next preview colour to be held until the trough, then release
  // before that trough: the release path must flush the pending colour first.
  session.breathingSetAt = Date.now() - 100
  session.breathingPeriod = 1000
  await driver.render(session, new Uint8Array([0, 0, 255]), opts)
  assert.equal(port.effectWrites.length, beforePending)

  await driver.release(session)
  assert.equal(port.closed, true)
  const flushed = port.effectWrites.filter(e => e[1] === 2 && e[2] === 0 && e[3] === 0 && e[4] === 255)
  assert.equal(flushed.length, 1)
  const tail = port.effectWrites.slice(-2)
  assert.deepEqual(tail[0].slice(0, 5), [0, 2, 0, 0, 255])
  assert.deepEqual(tail[1].slice(0, 3), [0, 1, 0])
})

test('Logitech driver paints the turn-end cue immediately, even far from a breathing trough', async () => {
  const descriptor = {
    vendorId: 0x046d,
    productId: 0xc35b,
    productName: 'PRO X RAPID',
    usagePage: 0xff00,
    usage: 0x01,
    interfaceNumber: 2,
  }
  const driver = createDefaultDriverRegistry().resolveDriver(descriptor)
  assert.ok(driver)
  const port = new MockHidppPort()
  const session = await driver.acquire(port, new Set(['ambient']))
  assert.ok(session)

  const lampCount = driver.getLamps(new Set(['ambient'])).length
  const solid = (r, g, b) => {
    const buffer = new Uint8Array(lampCount * 3)
    for (let i = 0; i < lampCount; i++) buffer.set([r, g, b], i * 3)
    return buffer
  }
  const opts = { motion: 'breath', brightness: 100, scales: { breathScale: 1 } }

  await driver.render(session, solid(47, 123, 255), opts)
  const baseWrites = port.effectWrites.length
  // Park the breathing phase so the next trough is ~2.5 s away: far beyond a
  // 520 ms completion flash and a 1400 ms ending.  The old code held the cue
  // until that trough and dropped it when the ending expired first, so the
  // keyboard kept breathing the previous blue and the turn end was invisible.
  session.breathingSetAt = Date.now() - 500
  session.breathingPeriod = 3000

  await driver.render(session, solid(44, 242, 140), { ...opts, ending: 'green', endingId: 7 })
  assert.equal(port.effectWrites.length, baseWrites + 1, 'the ending is painted without waiting for a trough')
  const green = port.effectWrites.at(-1)
  assert.equal(green[1], 1, 'the ending is a static firmware effect')
  assert.ok(green[3] > 200 && green[2] < 80, `expected green, got ${green.slice(2, 5)}`)

  // The same cue must not be rewritten frame after frame.
  await driver.render(session, solid(44, 242, 140), { ...opts, ending: 'green', endingId: 7 })
  assert.equal(port.effectWrites.length, baseWrites + 1)

  // A completion flash is just as short and gets the same immediate treatment.
  await driver.render(session, solid(44, 242, 140), { ...opts, flash: 'complete', flashId: 42 })
  assert.equal(port.effectWrites.length, baseWrites + 2)
  assert.equal(port.effectWrites.at(-1)[1], 1)

  // With the cue over (ending expired, base back to blue) the board must not
  // wait for another trough before showing the base colour again.
  session.breathingSetAt = Date.now()
  session.breathingPeriod = 3000
  await driver.render(session, solid(47, 123, 255), opts)
  const restored = port.effectWrites.at(-1)
  assert.equal(restored[1], 2, 'the base breathing effect is restored immediately')
  assert.ok(restored[4] > 100 && restored[2] < 80, `expected blue, got ${restored.slice(2, 5)}`)

  // Land the idle black commit the renderer sends during the idle hold, then
  // start a new turn: waking from black must not wait for the black commit's
  // breathing trough (up to 3 s), or the first prompt would light up late.
  await driver.render(session, solid(0, 0, 0), opts)
  session.pendingSince = Date.now() - 1000
  session.breathingSetAt = Date.now() - 2960
  session.breathingPeriod = 3000
  await driver.render(session, solid(0, 0, 0), opts)
  const blackWrites = port.effectWrites.length
  assert.deepEqual(port.effectWrites.at(-1).slice(0, 5), [0, 2, 0, 0, 0])
  session.breathingSetAt = Date.now()
  session.breathingPeriod = 3000
  await driver.render(session, solid(47, 123, 255), opts)
  assert.equal(port.effectWrites.length, blackWrites + 1, 'waking from black paints the base immediately')
})

test('Logitech driver returns to onboard firmware mode when no vendor claim exists', async () => {
  const descriptor = {
    vendorId: 0x046d,
    productId: 0xc35b,
    productName: 'PRO X RAPID',
    usagePage: 0xff00,
    usage: 0x01,
    interfaceNumber: 2,
  }
  const driver = createDefaultDriverRegistry().resolveDriver(descriptor)
  const port = new MockHidppPort({ control: 0, events: 0 })
  const session = await driver.acquire(port, new Set(['ambient']))
  assert.equal(port.control, 0x03)
  await driver.release(session)

  const swWrites = port.writes.filter(w => w.payload[1] === 0x06 && (w.payload[2] >> 4) === 0x05 && w.payload[3] === 0x01)
  assert.ok(swWrites.some(w => w.payload[4] === 0 && w.payload[5] === 0))
  const modeWrites = port.writes.filter(w => w.payload[1] === 0x0c && (w.payload[2] >> 4) === 0x06)
  assert.ok(modeWrites.some(w => w.payload[3] === 0x03))
  assert.equal(port.configureCalls.length, 1)
})

test('Logitech driver skips takeover when the host lighting layer is active', async () => {
  const descriptor = {
    vendorId: 0x046d,
    productId: 0xc35b,
    productName: 'PRO X RAPID',
    usagePage: 0xff00,
    usage: 0x01,
    interfaceNumber: 2,
  }
  const driver = createDefaultDriverRegistry().resolveDriver(descriptor)
  const port = new MockHidppPort({ profileMode: 0 })
  const result = await driver.acquire(port, new Set(['ambient']))
  assert.equal(result.skipped, true)
  assert.equal(result.reason, 'host-layer-active')

  const claimWrites = port.writes.filter(w => w.payload[1] === 0x06 && (w.payload[2] >> 4) === 0x05 && w.payload[3] === 0x01)
  assert.equal(claimWrites.length, 0)
  const hostModeWrites = port.writes.filter(w => w.payload[1] === 0x0c && (w.payload[2] >> 4) === 0x06 && w.payload[3] !== 0)
  assert.equal(hostModeWrites.length, 0)
  assert.equal(port.configureCalls.length, 0)
})

test('Logitech driver skips a corrupt onboard profile directory', async () => {
  const descriptor = {
    vendorId: 0x046d,
    productId: 0xc35b,
    productName: 'PRO X RAPID',
    usagePage: 0xff00,
    usage: 0x01,
    interfaceNumber: 2,
  }
  const driver = createDefaultDriverRegistry().resolveDriver(descriptor)
  const port = new MockHidppPort()
  port.directory[0] ^= 0xff
  const result = await driver.acquire(port, new Set(['ambient']))
  assert.equal(result.skipped, true)
  assert.equal(result.reason, 'profile-unreadable')

  const claimWrites = port.writes.filter(w => w.payload[1] === 0x06 && (w.payload[2] >> 4) === 0x05 && w.payload[3] === 0x01)
  assert.equal(claimWrites.length, 0)
})

test('Logitech driver adapts to a shorter user directory', async () => {
  const descriptor = {
    vendorId: 0x046d,
    productId: 0xc35b,
    productName: 'PRO X RAPID',
    usagePage: 0xff00,
    usage: 0x01,
    interfaceNumber: 2,
  }
  const driver = createDefaultDriverRegistry().resolveDriver(descriptor)
  const base = new MockHidppPort().directory
  const dir = new Uint8Array(46)
  dir.set(base.subarray(0, 45))
  dir[4] = 4
  dir[45] = 0xff
  const crc = nodeCrc32(dir.subarray(4)) >>> 0
  dir[0] = (crc >>> 24) & 0xff
  dir[1] = (crc >>> 16) & 0xff
  dir[2] = (crc >>> 8) & 0xff
  dir[3] = crc & 0xff

  const port = new MockHidppPort({ directory: dir })
  const session = await driver.acquire(port, new Set(['ambient']))
  assert.ok(session)
  assert.equal(session.vendorProfile.id, 1)
  await driver.release(session)
  assert.equal(port.configureCalls.length, 1)
})

test('Logitech driver maps an active profile location to its logical id', async () => {
  const descriptor = {
    vendorId: 0x046d,
    productId: 0xc35b,
    productName: 'PRO X RAPID',
    usagePage: 0xff00,
    usage: 0x01,
    interfaceNumber: 2,
  }
  const driver = createDefaultDriverRegistry().resolveDriver(descriptor)
  const port = new MockHidppPort({ activeProfile: 8 })
  const session = await driver.acquire(port, new Set(['ambient']))
  assert.ok(session)
  assert.equal(session.vendorProfile.id, 1)
  await driver.release(session)
  assert.deepEqual(
    port.configureCalls[0].slice(0, 7),
    [0x81, 0x01, 0x01, 0x00, 0x01, 0x00, 0x6d],
  )
})

test('AuraController keeps a persistent host-layer hint', async () => {
  const descriptor = {
    vendorId: 0x046d,
    productId: 0xc35b,
    productName: 'PRO X RAPID',
    usagePage: 0xff00,
    usage: 0x01,
    interfaceNumber: 2,
  }
  const port = new MockHidppPort()
  const skipDriver = {
    id: 'skip-driver',
    displayName: 'Skip Driver',
    verified: false,
    filters: [],
    capabilities: {
      zones: ['ambient'],
      defaultZones: ['ambient'],
      color: true,
      layout: 'point',
      motions: ['steady'],
      flowStyles: [],
      maxFps: 10,
      keepAliveMs: null,
    },
    match: () => true,
    getLamps: () => [{ id: 0, zone: 'ambient', u: 0.5, v: 0.5 }],
    async acquire() { return { skipped: true, reason: 'host-layer-active' } },
    async render() {},
    async release() {},
  }
  const controller = new AuraController({
    registry: new DriverRegistry([skipDriver]),
    discoverPorts: async () => [{
      key: 'mock:skip',
      descriptor,
      open: async () => {
        port.closed = false
        return port
      },
    }],
    scheduleInterval(fn, ms) {
      const id = setInterval(fn, ms)
      id.unref?.()
      return () => clearInterval(id)
    },
  })

  try {
    await controller.configure({ enabled: true, zones: ['ambient'], brightness: 80, colorMode: 'state', motion: 'steady', idleHoldMs: 0 })
    controller.setProgram(makeProgram({ base: 'blue' }))
    await new Promise(resolve => setTimeout(resolve, 140))
    const snap = controller.snapshot()
    assert.equal(snap.connected, false)
    assert.equal(snap.detected, true)
    assert.equal(snap.vendorYielded, true)
    assert.equal(snap.vendorYield.reason, 'host-layer-active')
    assert.equal(snap.vendorYield.displayName, 'Skip Driver')
    assert.equal(port.closed, true)
  } finally {
    await controller.dispose()
  }
})

class FakeHidHandle {
  constructor() {
    this.writes = []
    this.features = []
    this.queue = []
    this.closed = false
  }

  pushReport(bytes) {
    this.queue.push(Buffer.from(bytes))
  }

  async write(buf) {
    this.writes.push(Buffer.from(buf))
    return buf.length
  }

  async sendFeatureReport(buf) {
    this.features.push(Buffer.from(buf))
    return buf.length
  }

  async read(timeoutMs = 0) {
    if (this.queue.length > 0) return this.queue.shift()
    await new Promise(resolve => setTimeout(resolve, Math.min(Math.max(timeoutMs, 1), 10)))
    return this.queue.shift()
  }

  async close() {
    this.closed = true
  }
}

function logitechCollections() {
  return [
    { vendorId: 0x046d, productId: 0xc35b, product: 'PRO X RAPID', path: 'win-short', serialNumber: 'EB9BBF27', usagePage: 0xff00, usage: 0x01, interface: 2 },
    { vendorId: 0x046d, productId: 0xc35b, product: 'PRO X RAPID', path: 'win-long', serialNumber: 'EB9BBF27', usagePage: 0xff00, usage: 0x02, interface: 2 },
    { vendorId: 0x046d, productId: 0xc35b, product: 'PRO X RAPID', path: 'win-kbd', serialNumber: 'EB9BBF27', usagePage: 0x0001, usage: 0x06, interface: 0 },
  ]
}

test('node-hid port planning groups the Windows HID++ short/long collections', () => {
  const plans = planNodeHidPorts([
    ...logitechCollections(),
    { vendorId: 0x3854, productId: 0x0303, product: 'MADE90', path: 'made90', usagePage: 0xff60, usage: 0x61, interface: 0 },
  ])
  assert.equal(plans.length, 3)

  const keyboard = plans.find(plan => plan.descriptor.vendorId === 0x046d)
  assert.ok(keyboard)
  // The short collection is the driver-facing descriptor, so registry matching
  // is unchanged; both collections ride on the same port.
  assert.equal(keyboard.key, 'node-hid:win-short')
  assert.equal(keyboard.descriptor.usagePage, 0xff00)
  assert.equal(keyboard.descriptor.usage, 0x01)
  assert.deepEqual(keyboard.collections, [
    { path: 'win-short', usage: 0x01 },
    { path: 'win-long', usage: 0x02 },
  ])
  assert.equal(createDefaultDriverRegistry().resolveDriver(keyboard.descriptor).id, 'logitech-hidpp')

  const made90 = plans.find(plan => plan.descriptor.vendorId === 0x3854)
  assert.deepEqual(made90.collections, [{ path: 'made90', usage: 0x61 }])

  // macOS/Linux list the vendor interface once; one handle still serves both
  // report ids, exactly like before.
  const macos = planNodeHidPorts([{ ...logitechCollections()[0], path: 'mac-short' }])
  assert.equal(macos.length, 1)
  assert.deepEqual(macos[0].collections, [{ path: 'mac-short', usage: 0x01 }])
  const linux = planNodeHidPorts([
    { vendorId: 0x046d, productId: 0xc35b, product: 'PRO X RAPID', path: '/dev/hidraw2', usagePage: 0, usage: 0, interface: 2 },
  ])
  assert.equal(linux.length, 1)
  assert.equal(linux[0].key, 'node-hid:/dev/hidraw2')
  assert.equal(linux[0].descriptor.interfaceNumber, 2)
})

test('node-hid port planning keeps serial-less identical keyboards apart', () => {
  const guid = '{4d1e55b2-f16f-11cf-88cb-001111000030}'
  const collection = (instance, col, usage) => ({
    vendorId: 0x046d,
    productId: 0xc35b,
    product: 'PRO X RAPID',
    path: `HID#VID_046D&PID_C35B&MI_02&Col${col}#${instance}#${guid}`,
    serialNumber: '',
    usagePage: 0xff00,
    usage,
    interface: 2,
  })
  const plans = planNodeHidPorts([
    collection('7&26a13fe&0&0000', '01', 0x01),
    collection('7&26a13fe&0&0001', '02', 0x02),
    collection('8&11aa22bb&0&0000', '01', 0x01),
    collection('8&11aa22bb&0&0001', '02', 0x02),
  ])
  assert.equal(plans.length, 2)
  assert.notEqual(plans[0].key, plans[1].key)
  for (const plan of plans) {
    assert.equal(plan.descriptor.usage, 0x01)
    assert.equal(plan.collections.length, 2)
  }
})

test('node-hid port routes short/long writes and merges replies from both collections', async () => {
  const short = new FakeHidHandle()
  const long = new FakeHidHandle()
  const descriptor = {
    vendorId: 0x046d,
    productId: 0xc35b,
    productName: 'PRO X RAPID',
    usagePage: 0xff00,
    usage: 0x01,
    interfaceNumber: 2,
  }
  const port = new NodeHidPort([
    { handle: short, usage: 0x01, path: 'win-short' },
    { handle: long, usage: 0x02, path: 'win-long' },
  ], descriptor)

  await port.writeOutput(0x10, new Uint8Array([0xff, 0x00, 0x00, 0x80, 0x71, 0x00]))
  assert.equal(short.writes.length, 1)
  assert.equal(long.writes.length, 0)
  assert.equal(short.writes[0][0], 0x10)
  assert.equal(short.writes[0].length, 7)

  await port.writeOutput(0x11, new Uint8Array(19))
  assert.equal(long.writes.length, 1)
  assert.equal(long.writes[0][0], 0x11)
  assert.equal(long.writes[0].length, 20)

  // Windows answers a short request on the long collection; a single-handle
  // read on the short collection would miss it.
  long.pushReport([0x11, 0xff, 0x00, 0x01, 0x06, 0x00, 0x04, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
  const report = await port.readInput(200)
  assert.ok(report)
  assert.deepEqual(Array.from(report.slice(0, 5)), [0x11, 0xff, 0x00, 0x01, 0x06])

  await port.close()
  assert.equal(short.closed, true)
  assert.equal(long.closed, true)

  // A single-collection port keeps writing every report id to its only handle.
  const single = new FakeHidHandle()
  const macPort = new NodeHidPort([{ handle: single, usage: 0x01, path: 'mac' }], descriptor)
  await macPort.writeOutput(0x11, new Uint8Array(19))
  assert.equal(single.writes.length, 1)
  await macPort.close()

  // A read failure (unplug, sleep/wake) surfaces instead of looking like a
  // silent "no reply" timeout.
  const broken = new FakeHidHandle()
  broken.read = async () => { throw new Error('device unplugged') }
  const brokenPort = new NodeHidPort([{ handle: broken, usage: 0x01, path: 'gone' }], descriptor)
  await assert.rejects(() => brokenPort.readInput(200), /device unplugged/)
  await brokenPort.close()
})

function fakeWebHidDevice(collections) {
  const listeners = new Set()
  return {
    vendorId: 0x046d,
    productId: 0xc35b,
    productName: 'PRO X RAPID',
    collections,
    opened: false,
    reports: [],
    async open() { this.opened = true },
    async close() { this.opened = false },
    async sendReport(reportId, payload) {
      this.reports.push({ reportId, payload: new Uint8Array(payload) })
    },
    async sendFeatureReport() {},
    addEventListener(type, listener) { if (type === 'inputreport') listeners.add(listener) },
    removeEventListener(type, listener) { if (type === 'inputreport') listeners.delete(listener) },
    emitInput(bytes) {
      for (const listener of listeners) listener({ data: new Uint8Array(bytes) })
    },
  }
}

test('WebHID port groups the Windows long-report device and routes by collection', async () => {
  const shortDevice = fakeWebHidDevice([{ usagePage: 0xff00, usage: 0x01 }])
  const longDevice = fakeWebHidDevice([{ usagePage: 0xff00, usage: 0x02 }])
  const otherDevice = fakeWebHidDevice([{ usagePage: 0x0001, usage: 0x06 }])
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', { value: { isSecureContext: true }, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'navigator', {
    value: { hid: { getDevices: async () => [otherDevice, shortDevice, longDevice] } },
    configurable: true,
    writable: true,
  })
  try {
    const ports = await discoverWebHidPorts(createDefaultDriverRegistry())
    assert.equal(ports.length, 1)
    assert.equal(ports[0].descriptor.usagePage, 0xff00)
    assert.equal(ports[0].descriptor.usage, 0x01)

    const port = await ports[0].open()
    assert.equal(shortDevice.opened, true)
    assert.equal(longDevice.opened, true)
    assert.equal(otherDevice.opened, false)

    await port.writeOutput(0x10, new Uint8Array([0xff, 0x00, 0x00, 0x80, 0x71, 0x00]))
    await port.writeOutput(0x11, new Uint8Array(19))
    assert.equal(shortDevice.reports.length, 1)
    assert.equal(shortDevice.reports[0].reportId, 0x10)
    assert.equal(longDevice.reports.length, 1)
    assert.equal(longDevice.reports[0].reportId, 0x11)

    longDevice.emitInput([0x11, 0xff, 0x00, 0x01, 0x06])
    const report = await port.readInput(100)
    assert.deepEqual(Array.from(report), [0x11, 0xff, 0x00, 0x01, 0x06])

    await port.close()
    assert.equal(shortDevice.opened, false)
    assert.equal(longDevice.opened, false)
  } finally {
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator)
    else delete globalThis.navigator
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
    else delete globalThis.window
  }
})

test('WebHID port routes both report ids to one device that owns both collections', async () => {
  const device = fakeWebHidDevice([
    { usagePage: 0xff00, usage: 0x01 },
    { usagePage: 0xff00, usage: 0x02 },
  ])
  const info = {
    vendorId: 0x046d,
    productId: 0xc35b,
    productName: 'PRO X RAPID',
    usagePage: 0xff00,
    usage: 0x01,
    interfaceNumber: -1,
  }
  const port = new WebHidPort(device, info)
  await device.open()

  // macOS-style single HIDDevice: both collections live on one device, so both
  // report ids must go there.
  await port.writeOutput(0x10, new Uint8Array([0xff, 0x00, 0x00, 0x80, 0x71, 0x00]))
  await port.writeOutput(0x11, new Uint8Array(19))
  assert.deepEqual(device.reports.map(report => report.reportId), [0x10, 0x11])

  device.emitInput([0x11, 0xff, 0x00, 0x01])
  const report = await port.readInput(100)
  assert.deepEqual(Array.from(report), [0x11, 0xff, 0x00, 0x01])

  await port.close()
  assert.equal(device.opened, false)
})

test('Logitech driver paints error/attention flashes immediately despite breathing', async () => {
  const descriptor = {
    vendorId: 0x046d,
    productId: 0xc35b,
    productName: 'PRO X RAPID',
    usagePage: 0xff00,
    usage: 0x01,
    interfaceNumber: 2,
  }
  const driver = createDefaultDriverRegistry().resolveDriver(descriptor)
  assert.ok(driver)
  const port = new MockHidppPort()
  const session = await driver.acquire(port, new Set(['ambient']))
  assert.ok(session)

  await driver.render(session, new Uint8Array([0, 0, 255]), {
    motion: 'breath',
    brightness: 100,
    scales: { breathScale: 1 },
  })
  const beforeFlash = port.effectWrites.length

  // A real error flash lasts ~520ms; waiting for the 250ms stability debounce
  // and a breathing trough would swallow it entirely.
  const flashOptions = {
    motion: 'breath',
    brightness: 100,
    scales: { breathScale: 1 },
    flash: 'error',
    flashId: 42,
  }
  await driver.render(session, new Uint8Array([255, 0, 0]), flashOptions)
  assert.equal(port.effectWrites.length, beforeFlash + 1)
  const flash = port.effectWrites[beforeFlash]
  assert.equal(flash[1], 1)
  assert.deepEqual(flash.slice(2, 6), [255, 0, 0, 0x02])

  // Every frame of the same flash reuses the painted colour.
  await driver.render(session, new Uint8Array([180, 0, 0]), flashOptions)
  assert.equal(port.effectWrites.length, beforeFlash + 1)

  // When the flash ends the breathing base comes straight back.
  await driver.render(session, new Uint8Array([0, 0, 255]), {
    motion: 'breath',
    brightness: 100,
    scales: { breathScale: 1 },
  })
  assert.equal(port.effectWrites.length, beforeFlash + 2)
  assert.equal(port.effectWrites[beforeFlash + 1][1], 2)

  // A second, distinct alert (attention) paints again.
  await driver.render(session, new Uint8Array([255, 180, 0]), {
    motion: 'breath',
    brightness: 100,
    scales: { breathScale: 1 },
    flash: 'attention',
    flashId: 43,
  })
  const attention = port.effectWrites[port.effectWrites.length - 1]
  assert.equal(attention[1], 1)
  assert.equal(attention[5], 0x02)

  await driver.release(session)
})

test('Logitech driver keeps a colour stable while the PWM level wobbles its bucket', async () => {
  const descriptor = {
    vendorId: 0x046d,
    productId: 0xc35b,
    productName: 'PRO X RAPID',
    usagePage: 0xff00,
    usage: 0x01,
    interfaceNumber: 2,
  }
  const driver = createDefaultDriverRegistry().resolveDriver(descriptor)
  const port = new MockHidppPort()
  const session = await driver.acquire(port, new Set(['ambient']))
  const opts = { motion: 'breath', brightness: 75, scales: { breathScale: 1 } }

  await driver.render(session, new Uint8Array([47, 123, 255]), opts)
  assert.equal(port.effectWrites.length, 2)

  // Purple normalises to (173, 88, 255).  A one-byte PWM rounding shift moves
  // the green ratio to 87, which crosses the 16-step quantisation boundary
  // (bucket 96 -> 80).  Over the real breathing sweep this flips every frame,
  // so the old exact-key debounce never completed and the keyboard stayed blue.
  await driver.render(session, new Uint8Array([168, 85, 247]), opts)
  assert.equal(port.effectWrites.length, 2)
  assert.equal(session.pendingKey, 'breath:176,96,255:3000:75')

  // Pretend the colour has been stable for longer than the debounce and is at
  // the trough; the next jittered frame must commit instead of restarting.
  session.pendingSince = Date.now() - 400
  session.breathingSetAt = Date.now() - session.breathingPeriod + 20
  await driver.render(session, new Uint8Array([168, 84, 247]), opts)
  assert.equal(port.effectWrites.length, 3)
  assert.deepEqual(port.effectWrites[2].slice(2, 5), [176, 80, 255])

  // A later wobble back into the other bucket is the same effect, so it must
  // not rewrite 0x8071 (that would restart the firmware breathing every cycle).
  await driver.render(session, new Uint8Array([168, 85, 247]), opts)
  assert.equal(port.effectWrites.length, 3)
  assert.equal(session.lastEffect, 'breath:176,96,255:3000:75')
  assert.equal(session.pendingKey, null)

  // A genuinely different state colour still resets the stability window.
  await driver.render(session, new Uint8Array([44, 242, 140]), opts)
  assert.equal(port.effectWrites.length, 3)
  assert.equal(session.pendingKey, 'breath:48,255,144:3000:75')
  assert.equal(session.pendingShape, 'breath:3000:75')

  await driver.release(session)
})

test('WebHID program snapshots carry the Host preview flag to the driver', async () => {
  const descriptor = {
    vendorId: 0x046d,
    productId: 0xc35b,
    productName: 'PRO X RAPID',
    usagePage: 0xff00,
    usage: 0x01,
    interfaceNumber: 2,
  }
  const registry = createDefaultDriverRegistry()
  const run = async (preview) => {
    const port = new MockHidppPort()
    const controller = new AuraController({
      registry,
      discoverPorts: async () => [{ key: 'fake', descriptor, async open() { return port } }],
      scheduleInterval: (fn, ms) => { const t = setInterval(fn, ms); return () => clearInterval(t) },
    })
    try {
      await controller.configure({ enabled: true, zones: ['ambient'], brightness: 75, fps: 45, colorMode: 'auto', motion: 'auto' })
      controller.setProgramFromSnapshot({ version: 3, base: 'purple', preview })
      await new Promise(resolve => setTimeout(resolve, 300))
      const breath = port.effectWrites.find(entry => entry[1] === 2)
      assert.ok(breath, 'expected a breathing effect write')
      return (breath[5] << 8) | breath[6]
    } finally {
      await controller.dispose()
    }
  }

  // A WebHID controller only sees the Host's effective program; the preview
  // flag makes the firmware driver use the short preview period and skip the
  // colour-stability debounce, exactly like the local node-hid channel.
  assert.equal(await run(true), 1500)
  assert.equal(await run(false), 3000)
})

test('AuraController exposes the preview flag on the lighting snapshot', async () => {
  const controller = new AuraController({
    registry: createDefaultDriverRegistry(),
    discoverPorts: async () => [],
    scheduleInterval: (fn, ms) => { const t = setInterval(fn, ms); return () => clearInterval(t) },
  })
  try {
    await controller.configure({ enabled: true })
    controller.setProgram({ ...createProgram(Date.now()), base: 'blue', baseChangedAtMs: Date.now(), working: true })
    assert.equal(controller.snapshot().lighting.preview, false)
    controller.preview('orchestrating', 5000)
    const during = controller.snapshot().lighting
    assert.equal(during.base, 'purple')
    assert.equal(during.preview, true)
    assert.equal(programFromSnapshot(during, Date.now()).preview, true)
    controller.clearPreview()
    assert.equal(controller.snapshot().lighting.preview, false)
    assert.equal(programFromSnapshot(controller.snapshot().lighting, Date.now()).preview, false)
  } finally {
    await controller.dispose()
  }
})

test('BLE port reuses MelGeek MG frames and selects unacknowledged writes for colour chunks', async () => {
  const writes = []
  const forgotten = []
  const fakeBridge = {
    async write(bytes, options) {
      writes.push({ hex: Buffer.from(bytes).toString('hex'), ...options })
    },
    forgetPort(port) {
      forgotten.push(port)
    },
  }
  const port = new BlePort(fakeBridge, { id: 'ble-test', name: 'MADE90 PW-BT1' })
  assert.equal(port.info.transport, 'ble')
  assert.equal(port.info.vendorId, 0x3854)
  assert.equal(port.info.productName, 'MADE90 PW-BT1')

  const control = encodeMelgeekPacket(0x85, new Uint8Array([1]), false)
  const color = encodeMelgeekColorChunks(97, new Uint8Array(17 * 3), false)[0]
  await port.writeOutput(0, control)
  await port.writeOutput(0, color)
  assert.equal(writes[0].withoutResponse, false)
  assert.equal(writes[1].withoutResponse, true)
  assert.equal(writes[0].hex, Buffer.from(control).toString('hex'))
  assert.equal(writes[1].hex, Buffer.from(color).toString('hex'))
  await assert.rejects(() => port.writeOutput(1, control), /report id/)

  await port.close()
  assert.equal(port.closed, true)
  assert.equal(forgotten[0], port)
})

test('BLE bridge client maps a powered BLE keyboard status to a transport-tagged candidate', async () => {
  const client = new BleBridgeClient({ bridgePath: '/nonexistent' })
  Object.defineProperty(client, 'available', { configurable: true, value: true })
  client.start = async () => {}
  client.child = {
    stdin: {
      writable: true,
      write(line) {
        const request = JSON.parse(line)
        setImmediate(() => client._onMessage({
          id: request.id,
          ok: true,
          state: 'poweredOn',
          ready: false,
          device: { id: 'ble-test-id', name: 'MADE90 PW-BT1' },
        }))
      },
    },
  }
  const ports = await client.discoverPorts()
  assert.equal(ports.length, 1)
  assert.equal(ports[0].key, 'ble:ble-test-id')
  assert.equal(ports[0].descriptor.transport, 'ble')
  assert.equal(ports[0].descriptor.productName, 'MADE90 PW-BT1')
  assert.equal(ports[0].descriptor.usagePage, 0xff60)
  await client.dispose()
})

test('MADE90 driver recognises the 0x303a MADE90 interface and sends non-wireless Raw HID frames', async () => {
  const registry = createDefaultDriverRegistry()
  const desc = {
    vendorId: 0x303a,
    productId: 0x8360,
    productName: 'MADE90 PW-2.4G',
    usagePage: 0xff60,
    usage: 0x61,
    interfaceNumber: 2,
  }
  const driver = registry.resolveDriver(desc)
  assert.equal(driver?.id, 'melgeek-made90')
  const port = new MockHidPort(desc)
  const session = await driver.acquire(port, new Set(['ambient']))
  assert.equal(session.lamps.length, 201)
  assert.equal(session.wireless, false)
  assert.equal(port.writes[0].payload[1], 0x85)
  assert.equal(port.writes[0].payload[4], 0)
  await driver.release(session)
})

let passed = 0
for (const s of suites) {
  try {
    await s.fn()
    passed++
    console.log(`  ✓ ${s.name}`)
  } catch (err) {
    console.error(`  ✗ ${s.name}`)
    console.error(err)
    process.exitCode = 1
    break
  }
}
if (!process.exitCode) {
  console.log(`\nAll ${passed}/${suites.length} test suites passed.`)
}
