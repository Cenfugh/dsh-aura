/**
 * Device-agnostic lighting program renderer (0.2.0).
 *
 *   colorMode: 'single' | 'state'
 *   motion:    'steady' | 'breath' | 'flow'
 *
 * `state` renders per-state semantic colours (and colour alerts).
 * `single` renders one colour (or luminance on monochrome hardware) and uses
 * luminance gaps for alerts. The semantic layer (tone / flash / ending) is
 * produced by the Host director; this module only turns a program into pixels.
 */

export const COLOR_MODES = Object.freeze(['single', 'state'])
export const MOTIONS = Object.freeze(['steady', 'breath', 'flow'])
export const BASE_STATES = Object.freeze(['streaming', 'tooling', 'orchestrating', 'pending'])
export const PROGRAM_VERSION = 3
export const LIGHTING_REVISION = '0.2.4-wake-v19'

export const TONES = Object.freeze({
  blue: Object.freeze({ hex: '#2F7BFF', rgb: Object.freeze([47, 123, 255]) }),
  cyan: Object.freeze({ hex: '#12BFA9', rgb: Object.freeze([18, 191, 169]) }),
  purple: Object.freeze({ hex: '#A855F7', rgb: Object.freeze([168, 85, 247]) }),
  amber: Object.freeze({ hex: '#FFA012', rgb: Object.freeze([255, 160, 18]) }),
  green: Object.freeze({ hex: '#2CF28C', rgb: Object.freeze([44, 242, 140]) }),
  red: Object.freeze({ hex: '#FF1620', rgb: Object.freeze([255, 22, 32]) }),
})

export const BASE_TO_KIND = Object.freeze({
  blue: 'streaming',
  cyan: 'executing_tool',
  purple: 'orchestrating',
  amber: 'awaiting_human',
})

/** Tone -> per-state style key (stateStyles / singleStyles). */
export const TONE_TO_STATE = Object.freeze({
  blue: 'streaming',
  cyan: 'tooling',
  purple: 'orchestrating',
  amber: 'pending',
})

const DEFAULT_SINGLE_COLOR = '#FFD9A0'
export const BASE_CROSSFADE_MS = 520
const STEADY_FPS = 5
const FLASH_MAX_MS = 4300
const ENDING_MAX_MS = 4300

export const PRESENTATION_DEFAULTS = Object.freeze({
  defaultColorMode: 'state',
  defaultMotion: 'flow',
  defaultSingleColor: DEFAULT_SINGLE_COLOR,
  stateStyles: Object.freeze({
    streaming: Object.freeze({
      color: '#2F7BFF',
      blink: Object.freeze({ enabled: false, hz: 0.5 }),
      breath: Object.freeze({ hz: 0.12, amplitude: 0.15 }),
      flow: Object.freeze({ style: 'wave', speed: 0.4, amplitude: 0.8, direction: 'right' }),
    }),
    tooling: Object.freeze({
      color: '#12BFA9',
      blink: Object.freeze({ enabled: false, hz: 0.5 }),
      breath: Object.freeze({ hz: 0.15, amplitude: 0.15 }),
      flow: Object.freeze({ style: 'sweep', speed: 0.5, amplitude: 0.85, direction: 'right' }),
    }),
    orchestrating: Object.freeze({
      color: '#A855F7',
      blink: Object.freeze({ enabled: false, hz: 0.5 }),
      breath: Object.freeze({ hz: 0.18, amplitude: 0.15 }),
      flow: Object.freeze({ style: 'comet', speed: 0.35, amplitude: 0.88, direction: 'right' }),
    }),
    pending: Object.freeze({
      color: '#FFA012',
      blink: Object.freeze({ enabled: false, hz: 0.5 }),
      breath: Object.freeze({ hz: 0.25, amplitude: 0.2 }),
      flow: Object.freeze({ style: 'converge', speed: 0.3, amplitude: 0.8, direction: 'in' }),
    }),
  }),
  singleStyles: Object.freeze({
    streaming: Object.freeze({ blink: Object.freeze({ enabled: false, hz: 0.5 }) }),
    tooling: Object.freeze({ blink: Object.freeze({ enabled: true, hz: 1.5 }) }),
    orchestrating: Object.freeze({ blink: Object.freeze({ enabled: true, hz: 1.0 }) }),
    pending: Object.freeze({ blink: Object.freeze({ enabled: true, hz: 0.5 }) }),
  }),
  flashStyles: Object.freeze({
    complete: Object.freeze({ color: '#2CF28C', durationMs: 520 }),
    attention: Object.freeze({ color: '#FFA012', durationMs: 120 }),
    error: Object.freeze({ color: '#FF1620', durationMs: 220 }),
  }),
  endingStyles: Object.freeze({
    green: Object.freeze({ color: '#2CF28C', durationMs: 1400 }),
    amber: Object.freeze({ color: '#FFA012', durationMs: 1600 }),
  }),
})

function clamp01(x) {
  return x <= 0 ? 0 : x >= 1 ? 1 : x
}

function clampByte(x) {
  const n = Math.round(x)
  return n <= 0 ? 0 : n >= 255 ? 255 : n
}

function clampRange(value, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return min
  return Math.min(max, Math.max(min, n))
}

function smoothstep01(t) {
  const p = clamp01(t)
  return p * p * (3 - 2 * p)
}

function mix(a, b, t) {
  return a + (b - a) * t
}

function mixRgb(a, b, t) {
  return [mix(a[0], b[0], t), mix(a[1], b[1], t), mix(a[2], b[2], t)]
}

function scaleRgb(rgb, level) {
  return [rgb[0] * level, rgb[1] * level, rgb[2] * level]
}

function cloneStyle(style) {
  return {
    color: style.color,
    blink: { ...style.blink },
    breath: { ...style.breath },
    flow: { ...style.flow },
  }
}

function mergeObject(defaults, overrides) {
  const out = {}
  const keys = new Set([...Object.keys(defaults || {}), ...Object.keys(overrides || {})])
  for (const key of keys) {
    const d = defaults ? defaults[key] : undefined
    const o = overrides ? overrides[key] : undefined
    if (d && o && typeof d === 'object' && typeof o === 'object' && !Array.isArray(d) && !Array.isArray(o)) {
      out[key] = { ...d, ...o }
    } else {
      out[key] = o !== undefined ? o : d
    }
  }
  return out
}

/**
 * Merge a device profile's presentation over the built-in defaults.
 * @param {object} [input]
 */
export function mergePresentation(input = {}) {
  const src = input && typeof input === 'object' ? input : {}
  const stateStyles = {}
  for (const key of BASE_STATES) {
    stateStyles[key] = cloneStyle(mergeObject(PRESENTATION_DEFAULTS.stateStyles[key], src.stateStyles?.[key]))
  }
  const singleStyles = {}
  for (const key of BASE_STATES) {
    singleStyles[key] = mergeObject(PRESENTATION_DEFAULTS.singleStyles[key], src.singleStyles?.[key])
  }
  return {
    __merged: true,
    defaultColorMode: src.defaultColorMode === 'single' || src.defaultColorMode === 'state'
      ? src.defaultColorMode
      : PRESENTATION_DEFAULTS.defaultColorMode,
    defaultMotion: MOTIONS.includes(src.defaultMotion) ? src.defaultMotion : PRESENTATION_DEFAULTS.defaultMotion,
    defaultSingleColor: typeof src.defaultSingleColor === 'string' && parseHexColor(src.defaultSingleColor)
      ? src.defaultSingleColor
      : DEFAULT_SINGLE_COLOR,
    stateStyles,
    singleStyles,
    flashStyles: mergeObject(PRESENTATION_DEFAULTS.flashStyles, src.flashStyles),
    endingStyles: mergeObject(PRESENTATION_DEFAULTS.endingStyles, src.endingStyles),
  }
}

export function parseHexColor(value) {
  if (Array.isArray(value) && value.length >= 3) {
    return [clampByte(value[0]), clampByte(value[1]), clampByte(value[2])]
  }
  if (typeof value !== 'string') return null
  const hex = value.trim().replace(/^#/, '')
  if (/^[0-9a-f]{3}$/i.test(hex)) {
    return [0, 1, 2].map(i => parseInt(hex[i] + hex[i], 16))
  }
  if (/^[0-9a-f]{6}$/i.test(hex)) {
    return [0, 2, 4].map(i => parseInt(hex.slice(i, i + 2), 16))
  }
  return null
}

function singleRgbFor(options) {
  const rgb = parseHexColor(options.singleColor) || parseHexColor(DEFAULT_SINGLE_COLOR)
  return options.deviceColor === false ? [255, 255, 255] : rgb
}

/**
 * Resolve user config + device capabilities + device presentation defaults.
 * @param {object} args
 * @param {{ color?: boolean, motions?: readonly string[], flowStyles?: readonly string[], layout?: string }} [args.capabilities]
 * @param {object} [args.presentation]
 * @param {object} [args.config]
 */
export function resolvePresentation({ capabilities = {}, presentation = null, config = {} } = {}) {
  const pres = presentation && presentation.__merged ? presentation : mergePresentation(presentation || {})
  const deviceColor = capabilities.color !== false
  const supportedMotions = MOTIONS.filter(motion => {
    const list = Array.isArray(capabilities.motions) ? capabilities.motions : MOTIONS
    if (!list.includes(motion)) return false
    if (motion === 'flow' && capabilities.layout === 'point') return false
    return true
  })
  const motions = supportedMotions.length > 0 ? supportedMotions : ['steady']

  let fallback = null
  let colorMode = config.colorMode
  if (colorMode !== 'single' && colorMode !== 'state') {
    colorMode = pres.defaultColorMode
  }
  if (colorMode === 'state' && !deviceColor) {
    colorMode = 'single'
    fallback = 'state requires color; using single'
  }
  if (colorMode !== 'single' && colorMode !== 'state') {
    colorMode = deviceColor ? 'state' : 'single'
  }

  let motion = config.motion
  if (!MOTIONS.includes(motion) || motion === 'auto') {
    motion = pres.defaultMotion
  }
  if (!motions.includes(motion)) {
    const next = motions.includes('breath') ? 'breath' : 'steady'
    fallback = `motion "${motion}" unsupported; using ${next}`
    motion = next
  }

  const singleColor = typeof config.singleColor === 'string' && parseHexColor(config.singleColor)
    ? config.singleColor
    : pres.defaultSingleColor

  const scales = {
    blinkScale: clampRange(config.blinkScale ?? 1, 0.5, 2),
    breathScale: clampRange(config.breathScale ?? 1, 0.5, 2),
    flowScale: clampRange(config.flowScale ?? 1, 0.5, 2),
    flashScale: clampRange(config.flashScale ?? 1, 0.5, 2),
  }

  return {
    colorMode,
    motion,
    singleColor,
    presentation: pres,
    scales,
    deviceColor,
    fallback,
  }
}

/**
 * Create an empty program. Timestamps are absolute `Date.now()`-style ms.
 */
export function createProgram(nowMs = 0) {
  return {
    base: null,
    prevBase: null,
    baseChangedAtMs: nowMs,
    flash: null,
    ending: null,
    pending: false,
    working: false,
  }
}

export function programFromSnapshot(snapshot, nowMs, previous = null) {
  const prev = previous || createProgram(nowMs)
  const base = snapshot && ['blue', 'cyan', 'purple', 'amber'].includes(snapshot.base)
    ? snapshot.base
    : null
  const baseChanged = base !== prev.base
  const flash = snapshot?.flash
    ? (prev.flash && prev.flash.id === snapshot.flash.id && prev.flash.kind === snapshot.flash.kind
        ? prev.flash
        : {
            id: snapshot.flash.id,
            kind: snapshot.flash.kind,
            startedAtMs: nowMs - Math.max(0, Number(snapshot.flash.ageMs) || 0),
          })
    : null
  const ending = snapshot?.ending
    ? (prev.ending && prev.ending.id === snapshot.ending.id && prev.ending.kind === snapshot.ending.kind
        ? prev.ending
        : {
            id: snapshot.ending.id,
            kind: snapshot.ending.kind,
            startedAtMs: nowMs - Math.max(0, Number(snapshot.ending.ageMs) || 0),
          })
    : null
  return {
    base,
    prevBase: baseChanged ? prev.base : prev.prevBase,
    baseChangedAtMs: baseChanged ? nowMs : prev.baseChangedAtMs,
    flash,
    ending,
    pending: Boolean(snapshot?.pending),
    working: Boolean(snapshot?.working),
    // The Host's Settings/agent preview is an overlay on top of the live state,
    // but a WebHID browser controller only ever sees this snapshot.  Carrying
    // the flag lets its drivers know the colour is a short-lived test play
    // (firmware-effect devices then skip their colour debounce).
    preview: Boolean(snapshot?.preview),
  }
}

/**
 * True while the base layer is mid-transition: either between two tones, or
 * rising out of "nothing". The host keeps the render loop at animation fps for
 * the duration so a 520ms crossfade does not collapse into 5 fps steps.
 */
export function baseTransitionActive(program, nowMs) {
  if (!program) return false
  if (!program.base && !program.prevBase) return false
  // A freshly anchored timestamp can be a hair in the future for callers whose
  // clock sample lags (React renders with the last rAF tick). That is the start
  // of the transition, not "already settled".
  const age = Math.max(0, nowMs - program.baseChangedAtMs)
  return age < BASE_CROSSFADE_MS
}

/**
 * True while an idle program is still fading its last base out. The controller
 * keeps the HID handle until this settles so the fade-out actually reaches the
 * LEDs instead of being cut by an immediate release.
 */
export function programIsSettling(program, nowMs) {
  if (!program || program.base || !program.prevBase) return false
  const age = Math.max(0, nowMs - program.baseChangedAtMs)
  return age < BASE_CROSSFADE_MS
}

function activeFlash(program, nowMs, options) {
  if (!program?.flash) return null
  const total = flashDurationMs(program.flash.kind, options)
  const age = Math.max(0, nowMs - program.flash.startedAtMs)
  if (age >= total) return null
  return { flash: program.flash, age, total }
}

function activeEnding(program, nowMs, options) {
  if (!program?.ending) return null
  const total = endingDurationMs(program.ending.kind, options)
  const age = Math.max(0, nowMs - program.ending.startedAtMs)
  if (age >= total) return null
  return { ending: program.ending, age, total, progress: clamp01(age / total) }
}

function normalizeRenderOptions(options = {}) {
  const presentation = options.presentation && options.presentation.__merged
    ? options.presentation
    : mergePresentation(options.presentation || {})
  return {
    __normalized: true,
    brightness: clampRange(options.brightness ?? 75, 0, 100),
    deviceColor: options.deviceColor !== false,
    colorMode: options.colorMode === 'single' ? 'single' : 'state',
    motion: MOTIONS.includes(options.motion) ? options.motion : 'steady',
    singleColor: typeof options.singleColor === 'string'
      ? options.singleColor
      : presentation.defaultSingleColor,
    presentation,
    scales: {
      blinkScale: clampRange(options.scales?.blinkScale ?? 1, 0.5, 2),
      breathScale: clampRange(options.scales?.breathScale ?? 1, 0.5, 2),
      flowScale: clampRange(options.scales?.flowScale ?? 1, 0.5, 2),
      flashScale: clampRange(options.scales?.flashScale ?? 1, 0.5, 2),
    },
    lampCount: options.lampCount,
    flowPhase: Number.isFinite(options.flowPhase) ? options.flowPhase : undefined,
    // Cold-start takeover envelope: scales only the base layer so an alert fired
    // right after the HID handle was acquired never gets dimmed.
    takeoverGain: Number.isFinite(options.takeoverGain) ? clamp01(options.takeoverGain) : 1,
    // Disable the "rise from black" fade when we just took over a device that was
    // showing its own onboard lighting (the takeover ramp handles that case).
    idleFade: options.idleFade !== false,
  }
}


const PREVIEW_BASE = Object.freeze({
  streaming: 'blue',
  executing_tool: 'cyan',
  orchestrating: 'purple',
  awaiting_human: 'amber',
})

/**
 * Build a temporary one-off program for the settings preview / aura_control preview.
 */
export function previewProgram(kind, nowMs = Date.now()) {
  const program = createProgram(nowMs)
  if (PREVIEW_BASE[kind]) {
    program.base = PREVIEW_BASE[kind]
    program.baseChangedAtMs = nowMs
    program.pending = kind === 'awaiting_human'
    program.working = true
    if (kind === 'awaiting_human') {
      // Simulate the real arrival: a short double flash, then the steady amber flow.
      program.flash = { id: nowMs, kind: 'attention', startedAtMs: nowMs }
    }
    return program
  }
  if (kind === 'error') {
    program.flash = { id: nowMs, kind: 'error', startedAtMs: nowMs }
    return program
  }
  program.flash = { id: nowMs, kind: 'complete', startedAtMs: nowMs }
  program.ending = { id: nowMs, kind: 'green', startedAtMs: nowMs }
  return program
}

export function flashDurationMs(kind, options) {
  options = options && options.__normalized ? options : normalizeRenderOptions(options)
  const scale = options.scales?.flashScale ?? 1
  if (options.colorMode === 'single') {
    if (kind === 'complete') return 420 * scale
    if (kind === 'attention' || kind === 'error') return (2 * 80 + 60) * scale
    return 100 * scale
  }
  const style = options.presentation.flashStyles[kind]
  const duration = clampRange(style?.durationMs ?? 160, 80, 600)
  if (kind === 'attention') return (2 * duration + 90) * scale
  return duration * scale
}

export function endingDurationMs(kind, options) {
  options = options && options.__normalized ? options : normalizeRenderOptions(options)
  const style = options.presentation.endingStyles[kind]
  return clampRange(style?.durationMs ?? (kind === 'amber' ? 1600 : 1400), 400, 4000)
}

function flashLevelAt(kind, age, options, baseLit) {
  const scale = options.scales?.flashScale ?? 1
  if (options.colorMode === 'single') {
    if (kind === 'complete') {
      const duration = 420 * scale
      const t = clamp01(age / duration)
      const shape = Math.pow(Math.sin(Math.PI * t), 1.3)
      return baseLit ? 1 - 0.8 * shape : 0.2 + 0.8 * shape
    }
    const gap = (onMs, offMs) => {
      const pulse = onMs * scale
      const gapMs = offMs * scale
      const first = pulse
      const second = pulse + gapMs
      const third = second + pulse
      if (age < first) return baseLit ? 0 : 1
      if (age < second) return baseLit ? 1 : 0
      if (age < third) return baseLit ? 0 : 1
      return baseLit ? 1 : 0
    }
    return gap(80, 60)
  }
  const style = options.presentation.flashStyles[kind]
  const duration = clampRange(style?.durationMs ?? 520, 80, 900) * scale
  if (kind === 'complete') {
    const t = clamp01(age / duration)
    return Math.pow(Math.sin(Math.PI * t), 1.3) * 0.55
  }
  if (kind === 'attention') {
    const gapMs = 90 * scale
    const totalMs = 2 * duration + gapMs
    if (age < duration) return 1
    if (age < duration + gapMs) return 0.15
    if (age < totalMs) return 1
    return 0
  }
  const onMs = kind === 'error' ? duration * 0.727 : duration * 0.625
  if (age < onMs) return 1
  return clamp01(1 - (age - onMs) / Math.max(1, duration - onMs))
}

function flashColor(options, kind) {
  if (options.colorMode === 'single') return singleRgbFor(options)
  const style = options.presentation.flashStyles[kind]
  return parseHexColor(style?.color) || TONES.red.rgb
}

function baseStyleForTone(tone, options) {
  if (!tone) return null
  const key = TONE_TO_STATE[tone]
  if (!key) return null
  const style = options.presentation.stateStyles[key]
  if (!style) return null
  const color = options.colorMode === 'single'
    ? singleRgbFor(options)
    : (parseHexColor(style.color) || TONES.blue.rgb)
  return { style, color }
}

function blinkConfigForTone(tone, options) {
  if (!tone) return null
  const key = TONE_TO_STATE[tone]
  if (!key) return null
  const stateStyle = options.presentation.stateStyles[key]
  const singleStyle = options.presentation.singleStyles[key]
  if (options.colorMode === 'single' && options.motion === 'steady') {
    return singleStyle?.blink || null
  }
  return stateStyle?.blink || null
}

function flowSpeedForTone(tone, options) {
  if (!tone || options.motion !== 'flow') return 0
  const key = TONE_TO_STATE[tone]
  const style = options.presentation.stateStyles[key]
  const speed = style?.flow?.speed ?? 0.4
  return Math.max(0.01, speed * (options.scales?.flowScale ?? 1)) * Math.PI * 2
}

/**
 * Accumulate the flow phase by elapsed time instead of multiplying absolute time by
 * speed. This keeps the pattern continuous when flowScale (or the state's flow speed)
 * changes, matching the earlier streaming-phase fix.
 */
export function advanceFlowClock(program, options, nowMs, clock = { phase: 0, lastMs: 0 }) {
  const opts = options && options.__normalized ? options : normalizeRenderOptions(options)
  if (!clock || typeof clock !== 'object') clock = { phase: 0, lastMs: 0 }
  if (!clock.lastMs) {
    clock.lastMs = nowMs
    return clock.phase
  }
  const dt = Math.min(0.1, Math.max(0, (nowMs - clock.lastMs) / 1000))
  clock.phase += flowSpeedForTone(program?.base ?? null, opts) * dt
  clock.lastMs = nowMs
  return clock.phase
}

function baseLevelForTone(tone, u, v, nowSec, options) {
  const front = baseStyleForTone(tone, options)
  if (!front) return null
  const { style } = front
  let level = 1
  if (options.motion === 'breath') {
    const hz = Math.max(0.01, (style.breath?.hz || 0.12) * (options.scales?.breathScale ?? 1))
    const amp = clamp01(style.breath?.amplitude ?? 0.15)
    level = 1 - amp + amp * (0.5 + 0.5 * Math.sin(nowSec * hz * Math.PI * 2))
  } else if (options.motion === 'flow') {
    const flow = style.flow || {}
    const amp = clamp01(flow.amplitude ?? 0.18)
    const direction = flow.direction || 'right'
    const dir = direction === 'left' || direction === 'out' ? -1 : 1
    const phase = Number.isFinite(options.flowPhase)
      ? options.flowPhase
      : nowSec * Math.max(0.01, (flow.speed || 0.4) * (options.scales?.flowScale ?? 1)) * Math.PI * 2
    let value = 0
    switch (flow.style) {
      case 'sweep': {
        const center = 0.5 + 0.45 * Math.sin(phase * dir)
        value = Math.exp(-Math.pow((u - center) / 0.18, 2))
        break
      }
      case 'comet': {
        let comet = 0
        for (let i = 0; i < 2; i++) {
          const pos = ((phase * dir / (Math.PI * 2) + i / 2) % 1 + 1) % 1
          const d = Math.min(Math.abs(u - pos), 1 - Math.abs(u - pos))
          comet = Math.max(comet, Math.exp(-Math.pow(d / 0.06, 2)))
        }
        value = comet
        break
      }
      case 'converge': {
        // Two-sided inward flow: crests start at the edges and travel toward u = 0.5.
        const edgeDist = Math.abs(u - 0.5) * 2
        const inward = 0.5 + 0.5 * Math.cos(edgeDist * Math.PI * 2 + phase * dir)
        const centerGlow = Math.exp(-Math.pow(edgeDist / 0.2, 2))
        value = clamp01(Math.pow(inward, 1.25) * 0.82 + centerGlow * 0.18)
        break
      }
      case 'wave':
      default: {
        value = Math.pow(0.5 + 0.5 * Math.sin(u * Math.PI * 2 - phase * dir), 1.5)
        break
      }
    }
    const rowGain = options.lampCount <= 1 ? 1 : 1 - Math.abs(v - 0.5) * 0.12
    level = (1 - amp + amp * clamp01(value)) * rowGain
  }

  const blink = blinkConfigForTone(tone, options)
  if (blink && blink.enabled) {
    const hz = Math.max(0.05, (blink.hz || 0.5) * (options.scales?.blinkScale ?? 1))
    const phase = (nowSec * hz) % 1
    if (phase >= 0.5) level *= options.colorMode === 'single' ? 0 : 0.45
  }
  return { color: front.color, level: clamp01(level) }
}

function sampleBase(program, u, v, nowMs, options) {
  const nowSec = nowMs / 1000
  const current = baseLevelForTone(program.base, u, v, nowSec, options)
  // Clamp a slightly-future anchor to the transition start. Without this, one
  // frame renders at full brightness before the fade-in begins (visible as a
  // flash in the Settings strip, where the click time can lead the rAF clock).
  const age = Math.max(0, nowMs - program.baseChangedAtMs)
  const transitioning = age < BASE_CROSSFADE_MS
  if (!program.prevBase) {
    // "From nothing": ramp the first base up from black. Skipped on a cold
    // takeover (options.idleFade === false) where the device was still showing
    // its own onboard lighting and a dip to black would look worse than a cut.
    if (!current || !transitioning || options.idleFade === false) return current
    return { color: current.color, level: current.level * smoothstep01(age / BASE_CROSSFADE_MS) }
  }
  if (!transitioning) return current
  const prev = baseLevelForTone(program.prevBase, u, v, nowSec, options)
  const t = smoothstep01(age / BASE_CROSSFADE_MS)
  if (!prev && !current) return null
  if (!prev) return { color: current.color, level: current.level * t }
  if (!current) return { color: prev.color, level: prev.level * (1 - t) }
  return {
    color: mixRgb(prev.color, current.color, t),
    level: mix(prev.level, current.level, t),
  }
}

function endingLevelAt(progress, u, options) {
  // Soft attack so the green/amber hand-off never starts with a hard full-field flash.
  const fadeIn = smoothstep01(progress / 0.18)
  if (!(options.lampCount > 1)) return (1 - progress) * fadeIn
  const x = Math.abs((Number.isFinite(u) ? u : 0.5) - 0.5) * 2
  const front = 1 - progress
  const edge = 0.12
  const edgeGain = clamp01((front + edge - x) / edge)
  return edgeGain * (1 - progress) * fadeIn
}

function endingColor(options, kind) {
  if (options.colorMode === 'single') return singleRgbFor(options)
  const style = options.presentation.endingStyles[kind]
  return parseHexColor(style?.color) || TONES.green.rgb
}

function samplePixel(program, u, v, nowMs, options) {
  if (!program) return [0, 0, 0]
  const gain = clamp01((options.brightness ?? 75) / 100)
  const nowSec = nowMs / 1000

  const flashInfo = activeFlash(program, nowMs, options)
  if (flashInfo) {
    const base = baseLevelForTone(program.base, u, v, nowSec, options)
    const baseLit = Boolean(base && base.level > 0.05)
    const level = flashLevelAt(flashInfo.flash.kind, flashInfo.age, options, baseLit)
    const color = flashColor(options, flashInfo.flash.kind)
    return scaleRgb(color, level * gain)
  }

  const endingInfo = activeEnding(program, nowMs, options)
  if (endingInfo) {
    const level = endingLevelAt(endingInfo.progress, u, options)
    return scaleRgb(endingColor(options, endingInfo.ending.kind), level * gain)
  }

  const base = sampleBase(program, u, v, nowMs, options)
  if (!base) return [0, 0, 0]
  return scaleRgb(base.color, base.level * gain * (options.takeoverGain ?? 1))
}

function writePixel(outBuffer, offset, rgb) {
  const r = clampByte(rgb[0])
  const g = clampByte(rgb[1])
  const b = clampByte(rgb[2])
  const changed = outBuffer[offset] !== r || outBuffer[offset + 1] !== g || outBuffer[offset + 2] !== b
  if (changed) {
    outBuffer[offset] = r
    outBuffer[offset + 1] = g
    outBuffer[offset + 2] = b
  }
  return changed
}

/**
 * Render a program into an RGB24 buffer (`lamps.length * 3` bytes).
 * Returns true when at least one byte changed.
 */
export function renderProgram(program, lamps, nowMs, options, outBuffer) {
  const opts = normalizeRenderOptions({
    ...(options || {}),
    lampCount: options?.lampCount ?? lamps.length,
  })
  if (!outBuffer || outBuffer.length < lamps.length * 3) {
    throw new RangeError('renderProgram output buffer is too small')
  }
  if (!program) {
    let changed = false
    for (let i = 0; i < lamps.length * 3; i++) {
      if (outBuffer[i] !== 0) {
        outBuffer[i] = 0
        changed = true
      }
    }
    return changed
  }
  let changed = false
  for (let i = 0; i < lamps.length; i++) {
    const lamp = lamps[i]
    const rgb = samplePixel(program, lamp.u, lamp.v, nowMs, opts)
    if (writePixel(outBuffer, i * 3, rgb)) changed = true
  }
  return changed
}

/**
 * Sample a 1D preview strip as CSS `rgb(...)` strings using the exact renderer.
 *
 * The renderer emits linear PWM levels (the bytes an LED driver receives). Screens
 * are sRGB-encoded, so the same byte looks much darker on a monitor than on the
 * LED. Pass `{ encode: 'srgb' }` to gamma-encode the strip so it matches how the
 * hardware actually looks instead of under-reporting dim states.
 */
export function sampleStrip(program, count, nowMs, options) {
  const colors = new Array(count)
  const opts = normalizeRenderOptions({
    ...(options || {}),
    lampCount: Math.max(1, options?.lampCount ?? count),
  })
  const encodeSrgb = options?.encode === 'srgb'
  for (let i = 0; i < count; i++) {
    const u = count > 1 ? i / (count - 1) : 0.5
    const rgb = samplePixel(program, u, 0.5, nowMs, opts)
    colors[i] = encodeSrgb
      ? `rgb(${srgbByte(rgb[0])}, ${srgbByte(rgb[1])}, ${srgbByte(rgb[2])})`
      : `rgb(${clampByte(rgb[0])}, ${clampByte(rgb[1])}, ${clampByte(rgb[2])})`
  }
  return colors
}

/**
 * Linear PWM level -> sRGB display byte (same perceived luminance on screen).
 * Exported so every preview surface (Settings strip, simulator canvas, ANSI)
 * uses one transfer function.
 */
export const SRGB_GAMMA = 2.2
export function srgbByte(value) {
  return Math.round(255 * Math.pow(clamp01(value / 255), 1 / SRGB_GAMMA))
}

export function programIsLive(program, nowMs, options) {
  if (!program) return false
  options = options && options.__normalized ? options : normalizeRenderOptions(options)
  if (program.base) return true
  if (activeFlash(program, nowMs, options)) return true
  if (activeEnding(program, nowMs, options)) return true
  return false
}

export function programNeedsAnimation(program, nowMs, options) {
  if (!program) return false
  options = options && options.__normalized ? options : normalizeRenderOptions(options)
  if (activeFlash(program, nowMs, options)) return true
  if (activeEnding(program, nowMs, options)) return true
  if (baseTransitionActive(program, nowMs)) return true
  if (program.base && (options.motion === 'breath' || options.motion === 'flow')) return true
  return false
}

export function snapshotFromProgram(program, nowMs) {
  const flash = program?.flash
    ? {
        id: program.flash.id,
        kind: program.flash.kind,
        ageMs: Math.max(0, nowMs - program.flash.startedAtMs),
      }
    : null
  const ending = program?.ending
    ? {
        id: program.ending.id,
        kind: program.ending.kind,
        ageMs: Math.max(0, nowMs - program.ending.startedAtMs),
      }
    : null
  return {
    version: PROGRAM_VERSION,
    base: program?.base || null,
    pending: Boolean(program?.pending),
    working: Boolean(program?.working),
    flash: flash && flash.ageMs <= FLASH_MAX_MS ? flash : null,
    ending: ending && ending.ageMs <= ENDING_MAX_MS ? ending : null,
  }
}

export function semanticKindFromProgram(program, nowMs = Date.now(), options = {}) {
  if (!program) return 'idle'
  const opts = options && options.__normalized ? options : normalizeRenderOptions(options)
  const flash = activeFlash(program, nowMs, opts)
  if (flash) {
    if (flash.flash.kind === 'complete') return 'completed'
    if (flash.flash.kind === 'attention') return 'awaiting_human'
    if (flash.flash.kind === 'error') return 'error'
  }
  if (!program.base) return 'idle'
  return BASE_TO_KIND[program.base] || 'idle'
}

export function steadyFps() {
  return STEADY_FPS
}
