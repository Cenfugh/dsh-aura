#!/usr/bin/env node
/**
 * Offline lighting simulator / preview console for dsh-aura 0.2.0.
 *
 * The visual report is no longer split by physical device. It exposes three
 * generic lamp types (`strip` / `rgb` / `mono`) and a live settings deck:
 * colour mode, motion, brightness, single colour, rhythm scales and strip
 * length. The browser renders every frame with the exact same
 * `renderProgram()` implementation the Host controller uses.
 *
 * The Node side also replays the real `AuraController` + built-in drivers
 * against an in-memory Raw HID port, so takeover / zone-mask handshakes,
 * chunking, CRC ACKs, forced full-frame fallback and the clean 0x85 release are
 * exercised without a keyboard attached.
 *
 * Usage:
 *   node scripts/simulate.mjs                  # HTML + summary + transport replay
 *   node scripts/simulate.mjs --check          # fail on invariant violations
 *   node scripts/simulate.mjs --ansi           # print ANSI lifecycle strips
 *   node scripts/simulate.mjs --list
 *   node scripts/simulate.mjs --scenario lifecycle,alerts
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { buildSync } from 'esbuild'

import {
  AuraController,
  advanceFlowClock,
  createDefaultDriverRegistry,
  createProgram,
  crc16CcittFalse,
  previewProgram,
  renderProgram,
  resolvePresentation,
  srgbByte,
} from '../src/core/index.js'
import { LightingDirector } from '../src/host/state-aggregator.js'
import { renderSimulationHtml } from './simulate-html.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PROFILE_PATH = path.join(ROOT, 'src/core/drivers/profiles/melgeek-made90.json')
const MADE90_PROFILE = JSON.parse(fs.readFileSync(PROFILE_PATH, 'utf8'))
const MADE90_AMBIENT = MADE90_PROFILE.lamps.filter(lamp => lamp.zone === 'ambient')

const DEFAULT_SETTINGS = Object.freeze({
  device: 'generic',
  type: 'strip',
  stripCount: 120,
  colorMode: 'state',
  motion: 'flow',
  brightness: 80,
  singleColor: '#FFD9A0',
  blinkScale: 1,
  breathScale: 1,
  flowScale: 1,
  flashScale: 1,
})

const LAMP_TYPES = Object.freeze({
  strip: Object.freeze({
    id: 'strip',
    label: '灯条',
    description: '可寻址 RGB 灯条，支持空间流动（wave / sweep / comet / converge）',
    pixel: 'strip',
    capabilities: Object.freeze({
      color: true,
      layout: 'line',
      motions: Object.freeze(['steady', 'breath', 'flow']),
      flowStyles: Object.freeze(['wave', 'sweep', 'comet', 'converge']),
      maxFps: 60,
    }),
    counts: Object.freeze([24, 60, 120, 201]),
    defaultCount: 120,
  }),
  rgb: Object.freeze({
    id: 'rgb',
    label: 'RGB 灯珠',
    description: '单颗 RGB 灯珠：只表达颜色与亮度，不支持空间流动',
    pixel: 'point',
    capabilities: Object.freeze({
      color: true,
      layout: 'point',
      motions: Object.freeze(['steady', 'breath']),
      flowStyles: Object.freeze([]),
      maxFps: 60,
    }),
    counts: Object.freeze([1]),
    defaultCount: 1,
  }),
  mono: Object.freeze({
    id: 'mono',
    label: '单色灯珠',
    description: '单颗单色灯珠：只用亮度表达状态与警报，颜色被忽略',
    pixel: 'point',
    capabilities: Object.freeze({
      color: false,
      layout: 'point',
      motions: Object.freeze(['steady', 'breath']),
      flowStyles: Object.freeze([]),
      maxFps: 60,
    }),
    counts: Object.freeze([1]),
    defaultCount: 1,
  }),
})

const TYPE_IDS = Object.freeze(Object.keys(LAMP_TYPES))

// Report order: generic QMK/VIA first, then specific models (e.g. MADE90).
const DEVICE_PRESETS = Object.freeze([
  Object.freeze({
    id: 'generic',
    label: '通用灯珠类型',
    description: '按上方灯珠类型渲染',
    category: 'generic',
    type: null,
    lamps: null,
    capabilities: null,
    presentation: null,
  }),
  Object.freeze({
    id: 'qmk-via-generic',
    label: 'QMK / VIA 键盘',
    description: '单颗全局 RGB 灯珠',
    category: 'generic',
    type: 'rgb',
    lamps: Object.freeze([{ u: 0.5, v: 0.5 }]),
    capabilities: Object.freeze({
      color: true,
      layout: 'point',
      motions: Object.freeze(['steady', 'breath']),
      flowStyles: Object.freeze([]),
      maxFps: 12,
    }),
    presentation: Object.freeze({
      defaultColorMode: 'state',
      defaultMotion: 'steady',
      defaultSingleColor: '#FFD9A0',
    }),
  }),
  Object.freeze({
    id: 'melgeek-made90',
    label: 'MelGeek MADE90',
    description: '201 颗顶部氛围光幕（3 排）',
    category: 'model',
    type: 'strip',
    lamps: MADE90_AMBIENT.map(lamp => ({ u: lamp.u, v: lamp.v })),
    capabilities: Object.freeze({
      color: true,
      layout: 'area',
      motions: Object.freeze(['steady', 'breath', 'flow']),
      flowStyles: Object.freeze(['wave', 'sweep', 'comet', 'converge']),
      maxFps: 60,
    }),
    presentation: MADE90_PROFILE.presentation,
  }),
])

const DEVICE_IDS = Object.freeze(DEVICE_PRESETS.map(preset => preset.id))

function clamp(value, min, max) {
  const number = Number(value)
  if (!Number.isFinite(number)) return min
  return Math.min(max, Math.max(min, number))
}

function normalizeSettings(input = {}) {
  const device = DEVICE_IDS.includes(input.device) ? input.device : 'generic'
  const preset = DEVICE_PRESETS.find(item => item.id === device)
  let type = LAMP_TYPES[input.type] ? input.type : DEFAULT_SETTINGS.type
  if (device !== 'generic') type = preset.type
  const typeDef = LAMP_TYPES[type]
  const requestedCount = Number(input.stripCount)
  let stripCount = type === 'strip'
    ? (typeDef.counts.includes(requestedCount) ? requestedCount : typeDef.defaultCount)
    : (requestedCount >= 2 ? requestedCount : DEFAULT_SETTINGS.stripCount)
  if (device !== 'generic' && preset.type === 'strip') stripCount = preset.lamps.length
  let colorMode = input.colorMode === 'single' ? 'single' : 'state'
  let motion = ['steady', 'breath', 'flow'].includes(input.motion) ? input.motion : 'steady'
  if (type === 'mono') colorMode = 'single'
  if (type !== 'strip' && motion === 'flow') motion = 'breath'
  return {
    device,
    type,
    stripCount,
    colorMode,
    motion,
    brightness: clamp(input.brightness ?? DEFAULT_SETTINGS.brightness, 0, 100),
    singleColor: typeof input.singleColor === 'string' && /^#[0-9a-f]{6}$/i.test(input.singleColor)
      ? input.singleColor
      : DEFAULT_SETTINGS.singleColor,
    blinkScale: clamp(input.blinkScale ?? 1, 0.5, 2),
    breathScale: clamp(input.breathScale ?? 1, 0.5, 2),
    flowScale: clamp(input.flowScale ?? 1, 0.5, 2),
    flashScale: clamp(input.flashScale ?? 1, 0.5, 2),
  }
}

function lampsFor(type, count) {
  if (type !== 'strip') {
    return [{ id: 0, zone: 'ambient', u: 0.5, v: 0.5 }]
  }
  const total = clamp(count, 2, 512)
  return Array.from({ length: total }, (_value, index) => ({
    id: index,
    zone: 'ambient',
    u: total > 1 ? index / (total - 1) : 0.5,
    v: 0.5,
  }))
}

function resolveFor(settings) {
  const preset = DEVICE_PRESETS.find(item => item.id === settings.device) || DEVICE_PRESETS[0]
  const generic = preset.id === 'generic'
  const typeDef = LAMP_TYPES[generic ? settings.type : preset.type]
  const lamps = generic ? lampsFor(settings.type, settings.stripCount) : preset.lamps
  const resolved = resolvePresentation({
    capabilities: generic ? typeDef.capabilities : preset.capabilities,
    presentation: generic ? null : preset.presentation,
    config: settings,
  })
  return {
    typeDef,
    device: preset,
    lamps,
    resolved,
    options: {
      ...resolved,
      brightness: settings.brightness,
      lampCount: lamps.length,
    },
  }
}

// ---------------------------------------------------------------------------
// Scenario catalogue (no physical-device dimension)
// ---------------------------------------------------------------------------

function lifecycleCues() {
  return [
    { at: 0, label: '空闲', base: null },
    { at: 600, label: '流式输出', base: 'blue', working: true },
    { at: 3000, label: '执行工具', base: 'cyan', working: true },
    { at: 4800, label: '编排子代理', base: 'purple', working: true },
    { at: 6600, label: '等待确认', base: 'amber', pending: true, working: true, flash: 'attention' },
    { at: 8400, label: '完成', base: null, flash: 'complete', ending: 'green' },
    { at: 10400, label: '已释放', base: null },
  ]
}

function statesCues() {
  return [
    { at: 0, label: '流式输出', base: 'blue', working: true },
    { at: 1200, label: '执行工具', base: 'cyan', working: true },
    { at: 3000, label: '编排子代理', base: 'purple', working: true },
    { at: 4800, label: '等待确认', base: 'amber', pending: true, working: true, flash: 'attention' },
    { at: 6400, label: '完成', base: null, flash: 'complete', ending: 'green' },
    { at: 8200, label: '已释放', base: null },
  ]
}

function buildPrograms(cues) {
  let previous = null
  return cues.map((cue, index) => {
    let program
    if (cue.program) {
      program = cue.program
    } else {
      const base = cue.base ?? null
      const baseChanged = base !== (previous?.base ?? null)
      program = {
        ...createProgram(cue.at),
        base,
        prevBase: baseChanged ? (previous?.base ?? null) : (previous?.prevBase ?? null),
        baseChangedAtMs: baseChanged ? cue.at : (previous?.baseChangedAtMs ?? cue.at),
        pending: Boolean(cue.pending),
        working: Boolean(cue.working),
        flash: cue.flash ? { id: index + 1, kind: cue.flash, startedAtMs: cue.at } : null,
        ending: cue.ending ? { id: index + 1, kind: cue.ending, startedAtMs: cue.at } : null,
      }
    }
    previous = program
    return { at: cue.at, label: cue.label, program }
  })
}

/**
 * Drive the real Host LightingDirector with the events production sees and
 * capture its programs. Date.now is pinned to a deterministic synthetic clock
 * while the synchronous handler chain runs; it is restored before any I/O.
 */
async function captureDirectorCues() {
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

  const realNow = Date.now
  let now = 0
  Date.now = () => now
  const director = new LightingDirector()
  try {
    director.attach(ctx)
    const captures = []
    const capture = label => captures.push({
      at: now,
      label,
      program: structuredClone(director.getProgram()),
    })

    capture('空闲')
    now = 600
    emit('agent/status', { agent: { id: 'director-a' }, status: 'running' })
    emit('agent/status', { agent: { id: 'director-b' }, status: 'running' })
    capture('流式输出')

    now = 3000
    let finishTool
    const toolPromise = listeners.get('tools/execute')[0](
      {},
      () => new Promise(resolve => { finishTool = resolve }),
    )
    capture('执行工具')

    now = 4800
    finishTool()
    await toolPromise
    emit('subagent/start', { id: 'director-child', parentSessionId: 'director-a' })
    capture('编排子代理')

    now = 6600
    let resolveApproval
    const approvalPromise = listeners.get('approval/request')[0](
      { agent: { id: 'director-a' } },
      () => new Promise(resolve => { resolveApproval = resolve }),
    )
    capture('等待确认')

    now = 8400
    resolveApproval('allowed-once')
    await approvalPromise
    emit('subagent/end', { id: 'director-child' })
    emit('agent/turn-stopping', { agent: { id: 'director-a' } })
    emit('agent/status', { agent: { id: 'director-a' }, status: 'idle' })
    emit('agent/turn-stopping', { agent: { id: 'director-b' } })
    emit('agent/status', { agent: { id: 'director-b' }, status: 'idle' })
    capture('完成')

    now = 10400
    director._recompute()
    capture('已释放')

    return captures
  } finally {
    Date.now = realNow
    director.dispose()
  }
}

function alertVariant(id, label, first, second, posterMs = 900) {
  const cues = [{ at: 0, label, ...first }]
  if (second) cues.push({ at: 600, label: second.label, ...second })
  return {
    id,
    label,
    durationMs: 2200,
    posterMs,
    programs: buildPrograms(cues),
  }
}

function previewVariant(kind, label, posterMs) {
  return {
    id: `preview-${kind}`,
    label,
    durationMs: kind === 'completed' || kind === 'awaiting_human' ? 3000 : 1800,
    posterMs,
    programs: buildPrograms([{ at: 0, label, program: previewProgram(kind, 0) }]),
  }
}

function buildScenarios(directorCues) {
  return [
    {
      id: 'lifecycle',
      title: '完整生命周期',
      description: '空闲 → 流式 → 工具 → 编排 → 等待 → 完成 → 释放',
      variants: [{
        id: 'timeline',
        label: '完整时间线',
        durationMs: 10800,
        posterMs: 1800,
        programs: buildPrograms(lifecycleCues()),
      }],
    },
    {
      id: 'director',
      title: 'Host Director 真值',
      description: '真实 LightingDirector 程序采集',
      variants: [{
        id: 'truth',
        label: 'Director 真值',
        durationMs: 10800,
        posterMs: 1800,
        programs: directorCues.map(capture => ({
          at: capture.at,
          label: capture.label,
          program: capture.program,
        })),
      }],
    },
    {
      id: 'states',
      title: '四种基础状态',
      description: '四种基础状态与完成收尾',
      variants: [{
        id: 'cycle',
        label: '状态循环',
        durationMs: 8400,
        posterMs: 2000,
        programs: buildPrograms(statesCues()),
      }],
    },
    {
      id: 'alerts',
      title: '警报与结束包络',
      description: '完成 / 等待 / 错误 / 结束',
      variants: [
        alertVariant('complete', '完成闪光 → 绿色收拢', { base: 'blue', working: true, flash: 'complete' }, {
          label: '绿色结束',
          base: null,
          ending: 'green',
        }, 1000),
        alertVariant('attention', '等待确认 · 琥珀双闪', {
          base: 'amber',
          pending: true,
          working: true,
          flash: 'attention',
        }, { label: '保持琥珀', base: 'amber', pending: true, working: true }, 260),
        alertVariant('error', '错误 · 红色单闪', { base: 'blue', working: true, flash: 'error' }, {
          label: '释放回空闲',
          base: null,
        }, 100),
        {
          id: 'ending-green',
          label: '绿色结束 · 向内收拢',
          durationMs: 2200,
          posterMs: 500,
          programs: buildPrograms([{ at: 0, label: '绿色结束', base: null, ending: 'green' }]),
        },
        {
          id: 'ending-amber',
          label: '琥珀结束 · 待确认告别',
          durationMs: 2400,
          posterMs: 500,
          programs: buildPrograms([{ at: 0, label: '琥珀结束', base: null, ending: 'amber' }]),
        },
      ],
    },
    {
      id: 'preview',
      title: '六种效果预览',
      description: '六个 preview 程序',
      variants: [
        previewVariant('streaming', '预览 · 流式输出', 800),
        previewVariant('executing_tool', '预览 · 执行工具', 800),
        previewVariant('orchestrating', '预览 · 编排子代理', 800),
        previewVariant('awaiting_human', '预览 · 等待确认', 250),
        previewVariant('completed', '预览 · 完成', 700),
        previewVariant('error', '预览 · 错误', 100),
      ],
    },
  ]
}

// ---------------------------------------------------------------------------
// Frame helpers (used by --check and --ansi; the HTML renders live)
// ---------------------------------------------------------------------------

function programAt(programs, timeMs) {
  let current = programs[0]
  for (const entry of programs) {
    if (entry.at <= timeMs) current = entry
    else break
  }
  return current?.program ?? null
}

function cueAt(programs, timeMs) {
  let current = programs[0]
  for (const entry of programs) {
    if (entry.at <= timeMs) current = entry
    else break
  }
  return current
}

function renderFrames(programs, options, lamps, durationMs, fps = 20) {
  const step = 1000 / fps
  const frameCount = Math.max(1, Math.floor(durationMs / step) + 1)
  const frames = []
  const clock = { phase: 0, lastMs: -1 }
  for (let index = 0; index < frameCount; index++) {
    const timeMs = Math.min(durationMs, index * step)
    const program = programAt(programs, timeMs)
    const flowPhase = advanceFlowClock(program, options, timeMs, clock)
    const buffer = new Uint8Array(lamps.length * 3)
    renderProgram(program, lamps, timeMs, { ...options, flowPhase }, buffer)
    frames.push(buffer)
  }
  return { frames, frameCount }
}

function maxLuminance(frames) {
  let max = 0
  for (const frame of frames) {
    for (let index = 0; index < frame.length; index += 3) {
      const value = Math.max(frame[index], frame[index + 1], frame[index + 2])
      if (value > max) max = value
    }
  }
  return max
}

// ---------------------------------------------------------------------------
// Raw HID replay
// ---------------------------------------------------------------------------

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
    const packet = new Uint8Array(64)
    packet[0] = 0x0f
    packet[1] = command & 0x7f
    packet[2] = body.length
    packet[3] = 0
    packet[4] = 1
    packet[5] = 0
    packet[6] = crc & 0xff
    packet[7] = (crc >>> 8) & 0xff
    packet.set(body, 8)
    this.inbox.push(packet)
  }

  async writeOutput(reportId, payload) {
    this.writes.push({ reportId, payload: Uint8Array.from(payload) })
    const command = payload[1]
    const wireless = payload[4] === 0x01
    if (!wireless) return

    if (command === 0x85 || command === 0x83) {
      this.enqueueAck(command)
    } else if (command === 0x86 && payload[8] === 1) {
      const startId = payload[11] | (payload[12] << 8)
      if (this.rejectNonZeroStartOnce && startId > 0) {
        this.rejectNonZeroStartOnce = false
        this.enqueueAck(0x86, [1, 0, 0, 0])
      } else {
        this.enqueueAck(0x86, [0, 0, 0, 0])
      }
    }
  }

  async sendFeature(reportId, payload) {
    this.features.push({ reportId, payload: Uint8Array.from(payload) })
  }

  async readInput() {
    return this.inbox.shift() ?? null
  }

  async close() {
    this.closed = true
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs = 1600, stepMs = 20) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await sleep(stepMs)
  }
  return false
}

const WIRE_CASES = [
  {
    id: 'made90-wireless',
    label: 'MADE90 2.4G 接收器',
    descriptor: {
      vendorId: 0x3854,
      productId: 0x0303,
      productName: 'MADE90 24-2.4G',
      usagePage: 0xff60,
      usage: 0x61,
      interfaceNumber: 2,
    },
    expect: 'made90',
    expectWireless: true,
    expectLamps: 201,
  },
  {
    id: 'made90-fallback',
    label: 'MADE90 非零起始被拒 → 整帧回退',
    descriptor: {
      vendorId: 0x3854,
      productId: 0x0303,
      productName: 'MADE90 24-2.4G',
      usagePage: 0xff60,
      usage: 0x61,
      interfaceNumber: 2,
    },
    rejectNonZeroStartOnce: true,
    expect: 'made90',
    expectWireless: true,
    expectLamps: 201,
    expectFallback: true,
  },
  {
    id: 'made90-wired',
    label: 'MADE90 USB 有线',
    descriptor: {
      vendorId: 0x3854,
      productId: 0x1234,
      productName: 'MADE90',
      usagePage: 0xff60,
      usage: 0x61,
      interfaceNumber: 2,
    },
    expect: 'made90',
    expectWireless: false,
    expectLamps: 201,
  },
  {
    id: 'qmk-via',
    label: 'QMK / VIA 通用键盘',
    descriptor: {
      vendorId: 0x3434,
      productId: 0x0120,
      productName: 'Keychron Q1',
      usagePage: 0xff60,
      usage: 0x61,
      interfaceNumber: 1,
    },
    expect: 'qmk',
    expectWireless: null,
    expectLamps: 1,
  },
]

async function runWireCase(spec) {
  const port = new MockHidPort(spec.descriptor, {
    rejectNonZeroStartOnce: Boolean(spec.rejectNonZeroStartOnce),
  })
  let opens = 0
  let active = null
  let idle = null
  let failure = null

  const controller = new AuraController({
    registry: createDefaultDriverRegistry(),
    discoverPorts: async () => [{
      key: spec.id,
      descriptor: spec.descriptor,
      open: async () => {
        opens++
        port.closed = false
        return port
      },
    }],
    scheduleInterval(fn, ms) {
      const timer = setInterval(fn, ms)
      if (typeof timer === 'object' && typeof timer.unref === 'function') timer.unref()
      return () => clearInterval(timer)
    },
  })

  try {
    await controller.configure({
      enabled: true,
      driverId: 'auto',
      zones: ['ambient'],
      brightness: 80,
      colorMode: 'state',
      motion: 'steady',
      fps: 45,
      // This replay asserts the HID hand-off protocol, not the warm-idle UX, so
      // release immediately instead of holding the handle after the idle program.
      idleHoldMs: 0,
    })
    const startedAt = Date.now()
    controller.setProgram({
      ...createProgram(startedAt),
      base: 'blue',
      working: true,
      baseChangedAtMs: startedAt,
    })
    await waitFor(() => controller.snapshot().connected, 1800)
    active = controller.snapshot()

    controller.setProgram(createProgram(Date.now()))
    await waitFor(() => !controller.snapshot().connected, 1800)
    idle = controller.snapshot()
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error)
  } finally {
    try {
      await controller.dispose()
    } catch { /* already released */ }
  }

  const packets = port.writes.map(write => ({
    command: write.payload[1],
    wireless: write.payload[4] === 0x01,
    final: write.payload[8],
    startId: write.payload[11] | (write.payload[12] << 8),
    value: write.payload[8],
  }))
  const colorPackets = packets.filter(packet => packet.command === 0x86)
  const takeoverPackets = packets.filter(packet => packet.command === 0x85)
  const releasePacket = takeoverPackets.at(-1)
  // VIA's custom-set report starts with 0x07 at byte 0 (MelGeek starts 0x0F at byte 0).
  const qmkPackets = port.writes.filter(write => write.payload[0] === 0x07)
  const startIds = [...new Set(colorPackets.map(packet => packet.startId))]

  // Split MelGeek writes into per-render groups at each `isFinal` chunk, so a
  // forced full-frame fallback (12 partial chunks then 18 full-frame chunks)
  // does not get misread as one giant frame.
  const colorFrames = []
  let currentFrame = []
  for (const packet of colorPackets) {
    currentFrame.push(packet)
    if (packet.final === 1) {
      colorFrames.push(currentFrame)
      currentFrame = []
    }
  }
  if (currentFrame.length > 0) colorFrames.push(currentFrame)
  const fullFrameChunks = colorFrames
    .filter(frame => frame[0]?.startId === 0)
    .reduce((sum, frame) => sum + frame.length, 0)
  const partialChunks = colorFrames
    .filter(frame => frame[0]?.startId !== 0)
    .reduce((sum, frame) => sum + frame.length, 0)

  const released = Boolean(releasePacket && releasePacket.value === 0)
  const problems = []

  if (failure) problems.push(failure)
  if (!active) problems.push('no active snapshot')
  else {
    if (!active.connected) problems.push('controller never connected')
    if (active.lastError) problems.push(`runtime error: ${active.lastError}`)
    if (active.devices?.[0]?.lampCount !== spec.expectLamps) {
      problems.push(`lampCount ${active.devices?.[0]?.lampCount} != ${spec.expectLamps}`)
    }
  }
  if (idle?.connected) problems.push('controller still connected after idle program')
  if (!port.closed) problems.push('HID port was not closed')
  if (opens === 0) problems.push('port was never opened')

  if (spec.expect === 'made90') {
    if (colorPackets.length === 0) problems.push('no 0x86 RGB packets')
    if (!released) problems.push('missing clean 0x85 takeover-off release')
    if (releasePacket && releasePacket.wireless !== spec.expectWireless) {
      problems.push(`release wireless flag ${releasePacket.wireless} != ${spec.expectWireless}`)
    }
    if (spec.expectFallback) {
      if (fullFrameChunks < 18) problems.push(`fallback full-frame chunks ${fullFrameChunks} < 18`)
      if (partialChunks < 12) problems.push(`expected rejected partial chunks, got ${partialChunks}`)
      if (!startIds.includes(0)) problems.push('missing full-frame startId 0')
    } else {
      if (!startIds.includes(97)) problems.push('missing ambient startId 97')
      if (fullFrameChunks > 0) problems.push(`unexpected full-frame chunks ${fullFrameChunks}`)
      if (partialChunks % 12 !== 0) problems.push(`partial chunk count ${partialChunks} not divisible by 12`)
    }
  } else if (spec.expect === 'qmk') {
    if (colorPackets.length > 0) problems.push('QMK driver emitted MelGeek 0x86 packets')
    if (qmkPackets.length === 0) problems.push('QMK driver emitted no VIA custom-set packets')
  }

  return {
    id: spec.id,
    label: spec.label,
    driverId: active?.devices?.[0]?.driverId ?? null,
    lampCount: active?.devices?.[0]?.lampCount ?? null,
    opens,
    activeConnected: Boolean(active?.connected),
    idleConnected: Boolean(idle?.connected),
    colorChunks: colorPackets.length,
    fullFrameChunks,
    partialChunks,
    startIds,
    qmkPackets: qmkPackets.length,
    released,
    closed: port.closed,
    lastError: active?.lastError ?? null,
    problems,
    ok: problems.length === 0,
  }
}

async function runWireSuite() {
  const results = []
  for (const spec of WIRE_CASES) {
    results.push(await runWireCase(spec))
  }
  return results
}

// ---------------------------------------------------------------------------
// Invariant checks
// ---------------------------------------------------------------------------

function runChecks(scenarios, wire) {
  const lines = []
  const add = (ok, message) => lines.push({ ok: Boolean(ok), message })
  const lifecycle = scenarios.find(scenario => scenario.id === 'lifecycle').variants[0]
  const states = scenarios.find(scenario => scenario.id === 'states').variants[0]

  for (const typeId of TYPE_IDS) {
    const settings = normalizeSettings({ ...DEFAULT_SETTINGS, type: typeId })
    const { resolved, lamps, options } = resolveFor(settings)
    const rendered = renderFrames(lifecycle.programs, options, lamps, lifecycle.durationMs, 20)
    const integrity = rendered.frames.every(frame => frame.length === lamps.length * 3)
    add(integrity, `${LAMP_TYPES[typeId].label}：${rendered.frameCount} 帧缓冲完整性`)
    add(maxLuminance(rendered.frames) > 0, `${LAMP_TYPES[typeId].label}：包含可见光输出`)

    if (typeId === 'strip') {
      add(resolved.colorMode === 'state' && resolved.motion === 'flow', '灯条：默认解析为 状态色 + 流动')
    } else if (typeId === 'rgb') {
      const raw = resolvePresentation({
        capabilities: LAMP_TYPES.rgb.capabilities,
        presentation: null,
        config: { ...DEFAULT_SETTINGS, type: 'rgb', motion: 'flow' },
      })
      add(raw.motion === 'breath' && /flow/.test(raw.fallback || ''), `RGB 灯珠：flow 回退为 breath（${raw.fallback}）`)
    } else {
      const raw = resolvePresentation({
        capabilities: LAMP_TYPES.mono.capabilities,
        presentation: null,
        config: { ...DEFAULT_SETTINGS, type: 'mono', colorMode: 'state', motion: 'steady' },
      })
      add(
        raw.colorMode === 'single' && raw.deviceColor === false && /state/.test(raw.fallback || ''),
        `单色灯珠：state 回退为 single（${raw.fallback}）`,
      )
    }
  }

  const lowSettings = normalizeSettings({ ...DEFAULT_SETTINGS, type: 'strip', brightness: 20 })
  const highSettings = normalizeSettings({ ...DEFAULT_SETTINGS, type: 'strip', brightness: 100 })
  const low = resolveFor(lowSettings)
  const high = resolveFor(highSettings)
  const lowFrames = renderFrames(states.programs, low.options, low.lamps, states.durationMs, 12).frames
  const highFrames = renderFrames(states.programs, high.options, high.lamps, states.durationMs, 12).frames
  add(
    maxLuminance(lowFrames) <= 70 && maxLuminance(highFrames) >= 200,
    `亮度缩放：20% 峰值 ${maxLuminance(lowFrames)} < 100% 峰值 ${maxLuminance(highFrames)}`,
  )

  const redSettings = normalizeSettings({
    ...DEFAULT_SETTINGS,
    type: 'strip',
    colorMode: 'single',
    motion: 'steady',
    singleColor: '#FF3B30',
  })
  const red = resolveFor(redSettings)
  const redFrames = renderFrames(states.programs, red.options, red.lamps, states.durationMs, 12).frames
  const redFrame = redFrames.find(frame => maxLuminance([frame]) > 0) || redFrames[0]
  let redLit = 0
  let redBad = 0
  for (let index = 0; index < redFrame.length; index += 3) {
    const r = redFrame[index]
    const g = redFrame[index + 1]
    const b = redFrame[index + 2]
    if (r > 0 || g > 0 || b > 0) {
      redLit++
      if (!(r > g && r > b)) redBad++
    }
  }
  add(redLit > 0 && redBad === 0, `单色 #FF3B30：${redLit} 个点亮像素均为红主导的单色`)

  const monoSettings = normalizeSettings({ ...DEFAULT_SETTINGS, type: 'mono' })
  const mono = resolveFor(monoSettings)
  const monoFrames = renderFrames(states.programs, mono.options, mono.lamps, states.durationMs, 12).frames
  const monoFrame = monoFrames.find(frame => maxLuminance([frame]) > 0) || monoFrames[0]
  let monoLit = 0
  let monoBad = 0
  for (let index = 0; index < monoFrame.length; index += 3) {
    const r = monoFrame[index]
    const g = monoFrame[index + 1]
    const b = monoFrame[index + 2]
    if (r > 0 || g > 0 || b > 0) {
      monoLit++
      if (r !== g || g !== b) monoBad++
    }
  }
  add(monoLit > 0 && monoBad === 0, `单色灯珠：${monoLit} 个点亮像素为等值 RGB（纯亮度）`)

  const made90Preset = DEVICE_PRESETS.find(preset => preset.id === 'melgeek-made90')
  const qmkPreset = DEVICE_PRESETS.find(preset => preset.id === 'qmk-via-generic')
  add(
    made90Preset.lamps.length === 201 && qmkPreset.lamps.length === 1,
    `设备预设：MADE90 ${made90Preset.lamps.length} 颗 / QMK ${qmkPreset.lamps.length} 颗`,
  )

  const director = scenarios.find(scenario => scenario.id === 'director').variants[0]
  const sequence = director.programs.map(entry => entry.program.base ?? 'null').join(' → ')
  add(sequence === 'null → blue → cyan → purple → amber → null → null', `Director 程序基色序列：${sequence}`)
  const pending = director.programs.find(entry => entry.at === 6600)?.program
  add(
    Boolean(pending?.base === 'amber' && pending.pending && pending.working && pending.flash?.kind === 'attention'),
    'Director 等待确认：amber + pending + working + attention flash',
  )
  const complete = director.programs.find(entry => entry.at === 8400)?.program
  add(
    Boolean(complete?.flash?.kind === 'complete' && complete?.ending?.kind === 'green'),
    'Director 完成：complete flash + green ending',
  )

  const preview = scenarios.find(scenario => scenario.id === 'preview')
  add(preview.variants.length === 6, `效果预览：${preview.variants.length}/6 个 preview 程序`)

  if (wire.length > 0) {
    add(wire.every(item => item.ok), `Raw HID 回放：${wire.filter(item => item.ok).length}/${wire.length} 通过`)
    for (const item of wire) {
      if (!item.ok) add(false, `${item.id}: ${item.problems.join('; ')}`)
    }
  } else {
    add(true, 'Raw HID 回放已跳过（--no-wire）')
  }

  return {
    ok: lines.every(line => line.ok),
    lines,
  }
}

// ---------------------------------------------------------------------------
// CLI / output
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const options = {
    out: path.join(ROOT, '.simulation'),
    scenarios: null,
    html: true,
    terminal: true,
    wire: true,
    check: false,
    ansi: Boolean(process.stdout.isTTY),
    list: false,
  }

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === '--out') {
      options.out = path.resolve(process.cwd(), argv[++index])
    } else if (arg === '--scenario') {
      const list = String(argv[++index] || '').split(',').map(value => value.trim()).filter(Boolean)
      options.scenarios = (options.scenarios || []).concat(list)
    } else if (arg === '--check') {
      options.check = true
    } else if (arg === '--ansi') {
      options.ansi = true
    } else if (arg === '--no-ansi') {
      options.ansi = false
    } else if (arg === '--no-html') {
      options.html = false
    } else if (arg === '--no-terminal') {
      options.terminal = false
    } else if (arg === '--no-wire') {
      options.wire = false
    } else if (arg === '--list') {
      options.list = true
    } else if (arg === '--help' || arg === '-h') {
      printUsage()
      process.exit(0)
    } else {
      console.error(`Unknown argument: ${arg}`)
      printUsage()
      process.exit(2)
    }
  }
  return options
}

function printUsage() {
  console.log(`Usage: node scripts/simulate.mjs [options]

  --scenario <ids>     Comma-separated scenario ids (default: all)
  --out <dir>          Output directory (default: .simulation/)
  --check              Exit non-zero when an invariant fails
  --ansi               Print ANSI truecolour lifecycle strips
  --no-ansi            Never print colour strips
  --no-html            Skip the HTML report
  --no-terminal        Skip the terminal summary
  --no-wire            Skip the Raw HID transport replay
  --list               List scenarios and exit
  -h, --help           Show this help

Scenarios: lifecycle, director, states, alerts, preview`)
}

function formatTime(ms) {
  return `${(ms / 1000).toFixed(2)}s`
}

// Renderer bytes are linear PWM levels; terminals are sRGB too, so encode them
// the same way as the HTML/canvas previews to keep dim states honest.
function ansiStrip(frame, indices, width = 40) {
  let output = ''
  for (let column = 0; column < width; column++) {
    const position = indices.length === 1
      ? 0
      : Math.round((column / (width - 1)) * (indices.length - 1))
    const offset = indices[position] * 3
    output += `\x1b[48;2;${srgbByte(frame[offset])};${srgbByte(frame[offset + 1])};${srgbByte(frame[offset + 2])}m  \x1b[0m`
  }
  return output
}

function printTerminal(scenarios, report, options) {
  if (!options.terminal) return
  console.log('')
  console.log('═'.repeat(78))
  console.log('dsh-aura lighting simulation')
  console.log('═'.repeat(78))
  console.log('lamp types  ' + TYPE_IDS.map(id => LAMP_TYPES[id].label).join(' / '))
  console.log('devices     ' + DEVICE_PRESETS.filter(preset => preset.id !== 'generic').map(preset => preset.label).join(' / '))
  console.log('scenarios   ' + scenarios.map(scenario => scenario.id).join(', '))

  if (!options.ansi) return

  const lifecycle = scenarios.find(scenario => scenario.id === 'lifecycle').variants[0]
  for (const typeId of TYPE_IDS) {
    const settings = normalizeSettings({ ...DEFAULT_SETTINGS, type: typeId })
    const { resolved, lamps, options: renderOptions } = resolveFor(settings)
    const rendered = renderFrames(lifecycle.programs, renderOptions, lamps, lifecycle.durationMs, 20)
    const indices = lamps.length === 1 ? [0] : lamps.map((_lamp, index) => index)
    console.log(
      `\n${LAMP_TYPES[typeId].label}  ${resolved.colorMode} · ${resolved.motion} · `
      + `${lamps.length} 颗 · ${settings.brightness}%`,
    )
    for (const fraction of [0.25, 0.55, 0.8]) {
      const timeMs = lifecycle.durationMs * fraction
      const frameIndex = Math.min(rendered.frames.length - 1, Math.floor((timeMs / 1000) * 20))
      const cue = cueAt(lifecycle.programs, timeMs)
      console.log(
        `  ${formatTime(timeMs).padStart(7)} ${String(cue?.label || '').padEnd(10)} `
        + ansiStrip(rendered.frames[frameIndex], indices),
      )
    }
  }
}

function buildLightingBundle() {
  const result = buildSync({
    entryPoints: [path.join(ROOT, 'src/core/lighting.js')],
    bundle: true,
    format: 'iife',
    globalName: 'AuraLighting',
    platform: 'browser',
    target: 'es2022',
    write: false,
    minify: true,
    legalComments: 'none',
  })
  return result.outputFiles[0].text
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const directorCues = await captureDirectorCues()
  const allScenarios = buildScenarios(directorCues)

  if (options.list) {
    for (const scenario of allScenarios) {
      const variants = scenario.variants.map(variant => variant.id).join(', ')
      console.log(`${scenario.id.padEnd(12)} ${String(scenario.variants.length).padStart(2)} variants  ${scenario.title}`)
      console.log(`${''.padEnd(12)} ${variants}`)
    }
    return
  }

  const selectedIds = options.scenarios
  let scenarios = allScenarios
  if (selectedIds && selectedIds.length > 0) {
    const known = new Set(allScenarios.map(scenario => scenario.id))
    const unknown = selectedIds.filter(id => !known.has(id))
    if (unknown.length > 0) {
      console.error(`Unknown scenario(s): ${unknown.join(', ')}`)
      console.error(`Known: ${[...known].join(', ')}`)
      process.exitCode = 2
      return
    }
    scenarios = allScenarios.filter(scenario => selectedIds.includes(scenario.id))
  }

  const wire = options.wire ? await runWireSuite() : []
  const checks = runChecks(allScenarios, wire)
  const totals = {
    scenarios: scenarios.length,
    variants: scenarios.reduce((sum, scenario) => sum + scenario.variants.length, 0),
    seconds: scenarios.reduce(
      (sum, scenario) => sum + scenario.variants.reduce((inner, variant) => inner + variant.durationMs / 1000, 0),
      0,
    ),
    lampTypes: TYPE_IDS.length,
  }

  const report = {
    generatedAt: new Date().toISOString(),
    defaults: { ...DEFAULT_SETTINGS },
    lampTypes: TYPE_IDS.map(id => ({
      id,
      label: LAMP_TYPES[id].label,
      description: LAMP_TYPES[id].description,
      pixel: LAMP_TYPES[id].pixel,
      capabilities: LAMP_TYPES[id].capabilities,
      counts: LAMP_TYPES[id].counts,
      defaultCount: LAMP_TYPES[id].defaultCount,
    })),
    devicePresets: DEVICE_PRESETS.map(preset => ({
      id: preset.id,
      label: preset.label,
      description: preset.description,
      category: preset.category,
      type: preset.type,
      lamps: preset.lamps ? preset.lamps.map(lamp => ({ u: lamp.u, v: lamp.v })) : null,
      capabilities: preset.capabilities,
      presentation: preset.presentation,
    })),
    totals,
    scenarios,
    wire,
    checks,
  }

  fs.mkdirSync(options.out, { recursive: true })
  const jsonPath = path.join(options.out, 'report.json')
  fs.writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`)

  let htmlSize = 0
  let htmlPath = ''
  if (options.html) {
    const lightingBundle = buildLightingBundle()
    const html = renderSimulationHtml(report, lightingBundle)
    htmlPath = path.join(options.out, 'report.html')
    fs.writeFileSync(htmlPath, html)
    htmlSize = Buffer.byteLength(html)
  }

  printTerminal(scenarios, report, options)

  console.log('')
  console.log(`${'-'.repeat(78)}`)
  console.log(
    `summary  ${totals.scenarios} scenarios / ${totals.variants} variants / `
    + `${totals.seconds.toFixed(1)}s timelines / ${totals.lampTypes} lamp types`,
  )
  if (options.html) {
    console.log(`html     ${path.relative(process.cwd(), htmlPath) || htmlPath} (${(htmlSize / 1024).toFixed(1)} KiB)`)
  }
  console.log(`json     ${path.relative(process.cwd(), jsonPath) || jsonPath}`)
  for (const item of wire) {
    console.log(
      `wire     ${item.ok ? '✓' : '✗'} ${item.id.padEnd(18)} `
      + `${item.driverId || '—'} ${item.lampCount ?? '—'}L `
      + `0x86=${item.colorChunks} starts=[${item.startIds.join(',')}] `
      + `release=${item.released ? 'yes' : 'no'} closed=${item.closed ? 'yes' : 'no'}`,
    )
  }
  for (const line of checks.lines) {
    const marker = line.ok ? '✓' : '✗'
    if (line.ok && !options.check) continue
    console.log(`check    ${marker} ${line.message}`)
  }
  console.log(`checks   ${checks.ok ? 'all passed' : 'FAILED'}`)
  console.log(`${'-'.repeat(78)}`)

  if (options.check && !checks.ok) {
    process.exitCode = 1
  }
}

main().catch((error) => {
  console.error('Simulation failed:', error)
  process.exitCode = 1
})
