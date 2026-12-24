/**
 * dsh-aura Host plugin entry.
 * Aggregates DSH session/agent states into a LightingDirector program, drives local
 * Raw HID peripherals via `node-hid` when available, exposes an owner-authenticated
 * `/api/dsh-aura` sync endpoint for Settings UI and remote SSH WebHID passthrough,
 * and registers the `aura_control` tool.
 */
import Schema from '@deepseek-ai/schemastery'
import {
  AuraController,
  COLOR_MODES,
  LIGHTING_REVISION,
  MOTIONS,
  buildLinuxUdevHint,
  createDefaultDriverRegistry,
  parseHexColor,
} from './src/core/index.js'
import { discoverNodeHidPorts, isNodeHidAvailable } from './src/host/node-hid-port.js'
import { BleBridgeClient } from './src/host/ble-port.js'
import { LightingDirector } from './src/host/state-aggregator.js'

export const name = 'dsh-aura'

/**
 * All user-facing tuning fields are declared `.volatile()` so edits persisted
 * to `cordis.patch.yml` (and Chokidar's 2-second write-stability reconciliation)
 * commit in place via `loader/volatile-update` without remounting the plugin or
 * dropping active HID handles.
 */
export const Config = Schema.object({
  enabled: Schema.boolean().default(true).volatile(),
  transportMode: Schema.union(['auto', 'host', 'webhid']).default('auto').volatile(),
  driverId: Schema.string().default('auto').volatile(),
  zones: Schema.array(
    Schema.union(['ambient', 'key']),
  ).default(['ambient']).volatile(),
  brightness: Schema.number().min(0).max(100).default(75).volatile(),
  fps: Schema.number().min(15).max(60).default(45).volatile(),
  idleHoldMs: Schema.number().min(0).max(15000).default(3000).volatile(),
  colorMode: Schema.union(['auto', 'single', 'state']).default('auto').volatile(),
  motion: Schema.union(['auto', 'steady', 'breath', 'flow']).default('auto').volatile(),
  singleColor: Schema.string().default('').volatile(),
  blinkScale: Schema.number().min(0.5).max(2).default(1).volatile(),
  breathScale: Schema.number().min(0.5).max(2).default(1).volatile(),
  flowScale: Schema.number().min(0.5).max(2).default(1).volatile(),
  flashScale: Schema.number().min(0.5).max(2).default(1).volatile(),
})

const API_ROUTE_PATH = '/api/dsh-aura'
const LONG_POLL_HEARTBEAT_MS = 22000
const TOOL_BOUNDARY_SETTLE_MS = 1200
const PERSIST_DEBOUNCE_MS = 1500
const PERSIST_MAX_DEFER_MS = 15000

const VALID_TRANSPORTS = new Set(['auto', 'host', 'webhid'])
const VALID_COLOR_MODES = new Set(COLOR_MODES)
const VALID_MOTIONS = new Set(MOTIONS)
const VALID_ZONES = new Set(['ambient', 'key'])
const VALID_PREVIEW_KINDS = new Set([
  'streaming',
  'executing_tool',
  'orchestrating',
  'awaiting_human',
  'completed',
  'error',
])

const CONFIG_KEYS = [
  'enabled',
  'transportMode',
  'driverId',
  'zones',
  'brightness',
  'fps',
  'idleHoldMs',
  'colorMode',
  'motion',
  'singleColor',
  'blinkScale',
  'breathScale',
  'flowScale',
  'flashScale',
]

/** Discrete controls persist before the call returns; continuous sliders keep the debounce. */
const IMMEDIATE_CONFIG_KEYS = new Set([
  'enabled',
  'transportMode',
  'driverId',
  'zones',
  'colorMode',
  'motion',
])

const PERSIST_RETRY_DELAYS_MS = [1000, 2000, 4000]

/** Latest unsaved patch per entry, kept across dispose so a re-apply can finish it. */
const pendingPersistByEntry = new Map()

function unwrapVolatile(val) {
  return val && typeof val === 'object' && typeof val.get === 'function' ? val.get() : val
}

function valuesEqual(a, b) {
  return a === b || JSON.stringify(a) === JSON.stringify(b)
}

function clampScale(value) {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : 1
  return Math.max(0.5, Math.min(2, Math.round(n * 100) / 100))
}

export function normalizeAuraConfig(raw = {}) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const enabledVal = unwrapVolatile(input.enabled)
  const transportVal = unwrapVolatile(input.transportMode)
  const driverVal = unwrapVolatile(input.driverId)
  const zonesVal = unwrapVolatile(input.zones)
  const brightnessVal = unwrapVolatile(input.brightness)
  const fpsVal = unwrapVolatile(input.fps)
  const idleHoldVal = unwrapVolatile(input.idleHoldMs)
  const colorModeVal = unwrapVolatile(input.colorMode)
  const motionVal = unwrapVolatile(input.motion)
  const singleColorVal = unwrapVolatile(input.singleColor)
  const blinkScaleVal = unwrapVolatile(input.blinkScale)
  const breathScaleVal = unwrapVolatile(input.breathScale)
  const flowScaleVal = unwrapVolatile(input.flowScale)
  const flashScaleVal = unwrapVolatile(input.flashScale)

  const enabled = typeof enabledVal === 'boolean' ? enabledVal : true
  const transportMode = VALID_TRANSPORTS.has(transportVal) ? transportVal : 'auto'
  const driverId = typeof driverVal === 'string' && driverVal.trim() ? driverVal.trim() : 'auto'
  const rawZones = Array.isArray(zonesVal) ? zonesVal.filter(z => VALID_ZONES.has(z)) : []
  const zones = rawZones.length > 0 ? Array.from(new Set(rawZones)) : ['ambient']
  const rawBrightness = typeof brightnessVal === 'number' && Number.isFinite(brightnessVal) ? brightnessVal : 75
  const brightness = Math.max(0, Math.min(100, Math.round(rawBrightness)))
  const rawFps = typeof fpsVal === 'number' && Number.isFinite(fpsVal) ? fpsVal : 45
  const fps = Math.max(15, Math.min(60, Math.round(rawFps)))
  const rawIdleHold = typeof idleHoldVal === 'number' && Number.isFinite(idleHoldVal) ? idleHoldVal : 3000
  const idleHoldMs = Math.max(0, Math.min(15000, Math.round(rawIdleHold)))
  const colorMode = VALID_COLOR_MODES.has(colorModeVal) ? colorModeVal : 'auto'
  const motion = VALID_MOTIONS.has(motionVal) ? motionVal : 'auto'
  const singleColor = typeof singleColorVal === 'string' && parseHexColor(singleColorVal)
    ? singleColorVal.trim()
    : ''

  return {
    enabled,
    transportMode,
    driverId,
    zones,
    brightness,
    fps,
    idleHoldMs,
    colorMode,
    motion,
    singleColor,
    blinkScale: clampScale(blinkScaleVal),
    breathScale: clampScale(breathScaleVal),
    flowScale: clampScale(flowScaleVal),
    flashScale: clampScale(flashScaleVal),
  }
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

export function apply(ctx, rawConfig) {
  let config = normalizeAuraConfig(rawConfig)
  const registry = createDefaultDriverRegistry()
  const bleBridge = new BleBridgeClient()

  let revision = 1
  let nodeHidReady = false
  /** @type {Set<() => void>} */
  const waiters = new Set()

  const bumpRevision = () => {
    revision++
    for (const wake of waiters) wake()
    waiters.clear()
  }

  // Keep cyan through a tool burst: 1200ms > 520ms crossfade and typical tool-to-tool gaps.
  const director = new LightingDirector({ baseHoldMs: TOOL_BOUNDARY_SETTLE_MS })
  const discoverHostPorts = async () => {
    const hidPorts = await discoverNodeHidPorts()
    let blePorts = []
    try {
      blePorts = await bleBridge.discoverPorts()
    } catch (error) {
      bleBridge.lastError = error instanceof Error ? error.message : String(error)
    }
    if (blePorts.length === 0) return hidPorts
    // The 2.4 GHz receiver's vendor HID interface stays enumerated even while
    // the keyboard itself is in Bluetooth mode; writing to it only ends in an
    // ACK timeout.  When the live BLE GATT connection is available, drop that
    // stale Raw HID candidate and use Bluetooth.
    const withoutStaleMade90Hid = hidPorts.filter(port => !(
      port.descriptor.usagePage === 0xff60 &&
      port.descriptor.usage === 0x61 &&
      (port.descriptor.vendorId === 0x3854 ||
        /MADE90/i.test(port.descriptor.productName || ''))
    ))
    return [...withoutStaleMade90Hid, ...blePorts]
  }
  const hostController = new AuraController({
    registry,
    discoverPorts: discoverHostPorts,
    onStatusChange: bumpRevision,
  })

  const syncControllerConfig = async () => {
    const allowHost = config.enabled && config.transportMode !== 'webhid'
    await hostController.configure({
      enabled: allowHost,
      driverId: config.driverId,
      zones: config.zones,
      brightness: config.brightness,
      fps: config.fps,
      idleHoldMs: config.idleHoldMs,
      colorMode: config.colorMode,
      motion: config.motion,
      singleColor: config.singleColor,
      blinkScale: config.blinkScale,
      breathScale: config.breathScale,
      flowScale: config.flowScale,
      flashScale: config.flashScale,
    })
    if (allowHost) {
      await hostController.scanNow()
    }
  }

  const unsubProgram = director.onProgramChange((program) => {
    hostController.setProgram(program)
  })
  hostController.setProgram(director.getProgram())

  void isNodeHidAvailable().then((ok) => {
    nodeHidReady = ok
    bumpRevision()
    return syncControllerConfig()
  })

  function buildStatusSnapshot() {
    const hostSnap = hostController.snapshot()
    const udev = buildLinuxUdevHint(hostSnap, process.platform)
    let activeTransport = 'idle'
    if (config.enabled) {
      if (config.transportMode === 'webhid') {
        activeTransport = 'webhid'
      } else if (hostSnap.connected || hostSnap.detected) {
        activeTransport = 'host'
      } else if (config.transportMode === 'auto') {
        activeTransport = 'webhid-standby'
      }
    }
    return {
      revision,
      renderer: LIGHTING_REVISION,
      config,
      state: hostSnap.activeState,
      lighting: hostSnap.lighting,
      activeTransport,
      nodeHidReady,
      ble: {
        available: bleBridge.available,
        state: bleBridge.lastStatus?.state ?? null,
        device: bleBridge.lastStatus?.device ?? null,
        lastError: bleBridge.lastError,
      },
      host: udev ? { ...hostSnap, udev } : hostSnap,
      persist: persistStatus(),
      drivers: registry.list().map(d => ({
        id: d.id,
        displayName: d.displayName,
        verified: d.verified,
        capabilities: {
          ...d.capabilities,
          zones: Array.from(d.capabilities.zones || []),
          motions: Array.from(d.capabilities.motions || []),
          flowStyles: Array.from(d.capabilities.flowStyles || []),
        },
      })),
    }
  }

  const dirtyKeys = new Set()
  let dirtySinceMs = 0
  let persistTimer = null
  let persisting = false
  let persistError = null
  let lastPersistedAt = 0
  let persistRetry = 0
  let persistTask = null

  // Finish a write that was queued before the previous instance was disposed
  // (disable/enable, profile reload, plugin update) so its setting is not lost.
  const entryId = ctx.fiber?.entry?.options?.id ?? ctx.fiber?.entry?.id
  const recoveredPatch = entryId ? pendingPersistByEntry.get(entryId) : undefined
  if (recoveredPatch) {
    config = normalizeAuraConfig({ ...config, ...recoveredPatch })
    for (const key of Object.keys(recoveredPatch)) {
      if (key in config) dirtyKeys.add(key)
    }
  }
  if (dirtyKeys.size > 0) {
    dirtySinceMs = Date.now()
    // configEditor rejects writes while the fiber is still loading (state 1),
    // so wait one macrotask for activation to finish before retrying the write.
    persistTimer = setTimeout(() => {
      persistTimer = null
      void flushPersistToDisk({ drain: true })
    }, 0)
    if (typeof persistTimer === 'object' && typeof persistTimer.unref === 'function') {
      persistTimer.unref()
    }
  }

  function clearPersistTimer() {
    if (persistTimer) {
      clearTimeout(persistTimer)
      persistTimer = null
    }
  }

  function persistStatus() {
    return {
      dirty: dirtyKeys.size > 0,
      saving: persisting,
      error: persistError,
      lastSavedAt: lastPersistedAt || null,
      canPersist: Boolean(ctx.fiber?.entry && ctx.get('configEditor')),
    }
  }

  function rememberPending(id) {
    if (!id) return
    if (dirtyKeys.size === 0) {
      pendingPersistByEntry.delete(id)
      return
    }
    const pending = {}
    for (const key of dirtyKeys) pending[key] = config[key]
    pendingPersistByEntry.set(id, pending)
  }

  async function performPersist() {
    if (dirtyKeys.size === 0) return true
    const entry = ctx.fiber?.entry
    const editor = ctx.get('configEditor')
    if (!entry || !editor) {
      persistError = 'Configuration cannot be saved in this profile'
      return false
    }
    const patch = {}
    for (const key of dirtyKeys) patch[key] = config[key]
    const id = entry?.options?.id ?? entry?.id
    let retryDelay = null
    let failed = false
    clearPersistTimer()
    persisting = true
    try {
      await editor.edit(entry, current => {
        const next = { ...current, ...patch }
        delete next.idleBehavior
        return next
      })
      for (const key of Object.keys(patch)) {
        // Keep a key dirty when a newer local edit landed while this write was
        // in flight; the caller's value must not be reported as persisted.
        if (valuesEqual(config[key], patch[key])) dirtyKeys.delete(key)
      }
      if (dirtyKeys.size === 0) dirtySinceMs = 0
      rememberPending(id)
      persistError = null
      persistRetry = 0
      lastPersistedAt = Date.now()
      bumpRevision()
      return true
    } catch (error) {
      failed = true
      persistError = error instanceof Error ? error.message : String(error)
      rememberPending(id)
      bumpRevision()
      if (persistRetry < PERSIST_RETRY_DELAYS_MS.length) {
        retryDelay = PERSIST_RETRY_DELAYS_MS[persistRetry++]
      }
      return false
    } finally {
      persisting = false
      if (retryDelay !== null) {
        schedulePersist(retryDelay)
      } else if (!failed && dirtyKeys.size > 0) {
        // A newer patch arrived while this write was in flight.
        schedulePersist(PERSIST_DEBOUNCE_MS)
      }
    }
  }

  async function flushPersistToDisk({ drain = false, attempts = 0 } = {}) {
    if (persistTask) {
      const result = await persistTask
      if (!drain || !result || dirtyKeys.size === 0 || attempts >= 4) {
        return result && dirtyKeys.size === 0
      }
      return flushPersistToDisk({ drain: true, attempts: attempts + 1 })
    }
    if (dirtyKeys.size === 0) return true
    persistTask = performPersist()
      .catch((error) => {
        persistError = error instanceof Error ? error.message : String(error)
        bumpRevision()
        return false
      })
      .finally(() => {
        persistTask = null
      })
    const result = await persistTask
    if (!drain || !result || dirtyKeys.size === 0 || attempts >= 4) {
      return result && dirtyKeys.size === 0
    }
    return flushPersistToDisk({ drain: true, attempts: attempts + 1 })
  }

  function schedulePersist(delayMs = PERSIST_DEBOUNCE_MS) {
    clearPersistTimer()
    if (dirtyKeys.size === 0) return
    persistTimer = setTimeout(() => {
      persistTimer = null
      if (dirtyKeys.size === 0) return
      const deferrable = hostController.shouldOwnHardware() &&
        dirtySinceMs > 0 &&
        (Date.now() - dirtySinceMs < PERSIST_MAX_DEFER_MS)
      if (deferrable) {
        schedulePersist(1200)
        return
      }
      void flushPersistToDisk()
    }, delayMs)
    if (typeof persistTimer === 'object' && typeof persistTimer.unref === 'function') {
      persistTimer.unref()
    }
  }

  async function saveConfigPatch(patch, { immediate = false } = {}) {
    const previous = config
    const merged = normalizeAuraConfig({ ...config, ...patch })
    const entry = ctx.fiber?.entry
    const editor = ctx.get('configEditor')
    const canPersist = Boolean(entry && editor)
    const changedKeys = Object.keys(patch).filter(
      key => key in merged && !valuesEqual(merged[key], previous[key]),
    )
    config = merged
    if (canPersist && changedKeys.length > 0) {
      const wasDirty = dirtyKeys.size > 0
      for (const key of changedKeys) dirtyKeys.add(key)
      if (!wasDirty) dirtySinceMs = Date.now()
      persistRetry = 0
      rememberPending(entry?.options?.id ?? entry?.id)
    }
    const noChange = changedKeys.length === 0
    const writeNow = !noChange && canPersist &&
      (immediate || changedKeys.some(key => IMMEDIATE_CONFIG_KEYS.has(key)))
    if (writeNow) {
      // Persist before the (possibly slow) HID configure/scan so a setting is
      // durable even when the device is asleep or the caller disappears.
      const persisted = await flushPersistToDisk({ drain: true })
      await syncControllerConfig()
      bumpRevision()
      return { persisted, queued: false, changed: true, status: buildStatusSnapshot() }
    }
    if (!noChange && canPersist) {
      schedulePersist(PERSIST_DEBOUNCE_MS)
    }
    await syncControllerConfig()
    bumpRevision()
    if (noChange) {
      return {
        persisted: canPersist && dirtyKeys.size === 0 && persistError === null,
        queued: dirtyKeys.size > 0,
        changed: false,
        status: buildStatusSnapshot(),
      }
    }
    if (!canPersist) {
      persistError = 'Configuration cannot be saved in this profile'
      return { persisted: false, queued: false, changed: true, status: buildStatusSnapshot() }
    }
    return { persisted: false, queued: true, changed: true, status: buildStatusSnapshot() }
  }

  async function runControlAction(args, { immediatePersist = false } = {}) {
    const action = args.action || 'status'
    if (action === 'status') {
      return { ok: true, ...buildStatusSnapshot() }
    }
    if (action === 'rescan') {
      await hostController.scanNow()
      return { ok: true, ...buildStatusSnapshot() }
    }
    if (action === 'preview') {
      const kind = VALID_PREVIEW_KINDS.has(args.effect) ? args.effect : 'completed'
      const durationMs = typeof args.durationMs === 'number' ? args.durationMs : 3500
      if (config.enabled && config.transportMode !== 'webhid') {
        // Warm the HID handle before the flash starts: opening a cold keyboard
        // takes longer than the flash itself.
        await hostController.prewarm()
      }
      hostController.preview(kind, durationMs)
      if (dirtyKeys.size > 0) {
        schedulePersist(Math.max(PERSIST_DEBOUNCE_MS, durationMs + 700))
      }
      if (config.enabled && config.transportMode !== 'webhid') {
        await hostController.scanNow()
      }
      bumpRevision()
      return { ok: true, ...buildStatusSnapshot() }
    }
    if (action === 'clear_preview') {
      hostController.clearPreview()
      bumpRevision()
      return { ok: true, ...buildStatusSnapshot() }
    }
    if (action === 'configure') {
      const patch = {}
      if (typeof args.enabled === 'boolean') patch.enabled = args.enabled
      if (typeof args.transportMode === 'string') patch.transportMode = args.transportMode
      if (typeof args.driverId === 'string') patch.driverId = args.driverId
      if (Array.isArray(args.zones)) patch.zones = args.zones
      if (typeof args.brightness === 'number') patch.brightness = args.brightness
      if (typeof args.fps === 'number') patch.fps = args.fps
      if (typeof args.idleHoldMs === 'number') patch.idleHoldMs = args.idleHoldMs
      if (typeof args.colorMode === 'string') patch.colorMode = args.colorMode
      if (typeof args.motion === 'string') patch.motion = args.motion
      if (typeof args.singleColor === 'string') patch.singleColor = args.singleColor
      if (typeof args.blinkScale === 'number') patch.blinkScale = args.blinkScale
      if (typeof args.breathScale === 'number') patch.breathScale = args.breathScale
      if (typeof args.flowScale === 'number') patch.flowScale = args.flowScale
      if (typeof args.flashScale === 'number') patch.flashScale = args.flashScale
      const res = await saveConfigPatch(patch, { immediate: immediatePersist })
      return {
        ok: true,
        persisted: res.persisted,
        queued: res.queued,
        changed: res.changed,
        ...res.status,
      }
    }
    throw new Error(`Unsupported aura action: ${String(action)}`)
  }

  // Lifecycle registrations
  ctx.effect(() => {
    const detachAggregator = director.attach(ctx)
    const offVolatile = ctx.on('loader/volatile-update', () => {
      const next = normalizeAuraConfig(rawConfig)
      if (dirtyKeys.size === 0) {
        if (!valuesEqual(next, config)) {
          config = next
          void syncControllerConfig().then(bumpRevision)
        }
        return
      }
      // A write is queued or in flight. Adopt external edits for every key this
      // instance is not about to overwrite, so a second writer does not lose its
      // changes just because the plugin is inside its persistence window.
      let changed = false
      for (const key of CONFIG_KEYS) {
        if (dirtyKeys.has(key)) continue
        if (!valuesEqual(next[key], config[key])) {
          config[key] = next[key]
          changed = true
        }
      }
      if (changed) {
        void syncControllerConfig().then(bumpRevision)
      }
    })
    return async () => {
      // A dispose-time flush cannot be relied on: configEditor rejects writes
      // once the fiber leaves the active state. pendingPersistByEntry lets the
      // next apply() finish the latest patch instead.
      clearPersistTimer()
      offVolatile()
      unsubProgram()
      detachAggregator()
      for (const wake of waiters) wake()
      waiters.clear()
      await hostController.dispose()
      await bleBridge.dispose()
    }
  }, 'dsh-aura: host runtime')

  // Owner-authenticated Fetch endpoint (works across Web HTTP, SSH port-forwarding, and Desktop IPC)
  ctx.inject(['connection'], (connCtx) => {
    connCtx.effect(() => connCtx.connection.fetch.register({
      path: API_ROUTE_PATH,
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      async fetch(request) {
        if (request.method === 'GET') {
          const url = new URL(request.url)
          const since = Number(url.searchParams.get('since') || '0')
          if (since > 0 && since === revision && !request.signal.aborted) {
            await new Promise((resolve) => {
              const timer = setTimeout(done, LONG_POLL_HEARTBEAT_MS)
              function done() {
                clearTimeout(timer)
                waiters.delete(done)
                request.signal.removeEventListener('abort', done)
                resolve()
              }
              waiters.add(done)
              request.signal.addEventListener('abort', done, { once: true })
            })
          }
          return jsonResponse({ ok: true, ...buildStatusSnapshot() })
        }

        let body
        try {
          body = await request.json()
        } catch {
          return jsonResponse({ ok: false, error: 'Invalid JSON request body' }, 400)
        }
        try {
          const payload = body && typeof body === 'object' ? body : {}
          const result = await runControlAction(payload, {
            immediatePersist: payload.immediate === true,
          })
          return jsonResponse(result)
        } catch (err) {
          return jsonResponse({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          }, 400)
        }
      },
    }), 'dsh-aura: connection route')
  })

  // Shared operation exposed as an Agent Tool (`user-actions.md`: one operation, two callers)
  ctx.inject(['tools'], (toolCtx) => {
    toolCtx.effect(() => toolCtx.tools.register({
      name: 'aura_control',
      description: 'Inspect or adjust dsh-aura peripheral ambient lighting settings, rescan local HID/BLE devices, or trigger a temporary status light preview.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: {
            type: 'string',
            enum: ['status', 'configure', 'preview', 'clear_preview', 'rescan'],
            description: 'Operation to perform: status reads connected devices and settings; configure updates settings; preview plays an effect temporarily; clear_preview resumes live state; rescan probes local HID devices and the macOS Bluetooth bridge.',
          },
          enabled: {
            type: 'boolean',
            description: 'For configure: enable or pause ambient lighting sync.',
          },
          driverId: {
            type: 'string',
            description: 'For configure: driver id, or "auto" for the first matching driver.',
          },
          transportMode: {
            type: 'string',
            enum: ['auto', 'host', 'webhid'],
            description: 'For configure: auto (Host node-hid first, browser WebHID fallback), host only, or browser webhid only.',
          },
          colorMode: {
            type: 'string',
            enum: ['auto', 'single', 'state'],
            description: 'For configure: single = one colour for all states; state = per-state semantic colours; auto = device default.',
          },
          motion: {
            type: 'string',
            enum: ['auto', 'steady', 'breath', 'flow'],
            description: 'For configure: steady (optional base blink), breath, flow (spatial lightbar; multi-LED only), or auto.',
          },
          singleColor: {
            type: 'string',
            description: 'For configure: #RRGGBB colour used by single mode; empty string uses the device default.',
          },
          zones: {
            type: 'array',
            items: { type: 'string', enum: ['ambient', 'key'] },
            description: 'For configure: lighting zones to drive, e.g. ["ambient"] for top lightbox only or ["ambient", "key"] for full keyboard.',
          },
          brightness: {
            type: 'number',
            description: 'For configure: master brightness percentage from 0 to 100.',
          },
          fps: {
            type: 'number',
            description: 'For configure: breath/flow/event animation frame rate in Hz (15 to 60, default 45).',
          },
          idleHoldMs: {
            type: 'number',
            description: 'For configure: keep the HID handle warm this many ms after activity ends before handing back to onboard lighting (0 disables, default 3000).',
          },
          blinkScale: {
            type: 'number',
            description: 'For configure: base blink frequency scale from 0.5 to 2.0.',
          },
          breathScale: {
            type: 'number',
            description: 'For configure: breathing frequency scale from 0.5 to 2.0.',
          },
          flowScale: {
            type: 'number',
            description: 'For configure: flow speed scale from 0.5 to 2.0.',
          },
          flashScale: {
            type: 'number',
            description: 'For configure: event flash duration scale from 0.5 to 2.0.',
          },
          effect: {
            type: 'string',
            enum: ['streaming', 'executing_tool', 'orchestrating', 'awaiting_human', 'completed', 'error'],
            description: 'For preview: semantic lighting effect to play under the current colour mode and motion.',
          },
          durationMs: {
            type: 'number',
            description: 'For preview: preview duration in milliseconds (500 to 15000, default 3500).',
          },
        },
        required: ['action'],
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            ok: { type: 'boolean' },
            activeTransport: { type: 'string' },
            persisted: { type: 'boolean' },
            queued: { type: 'boolean' },
          },
          required: ['ok', 'activeTransport'],
        },
        render(_args, value) {
          const v = /** @type {any} */ (value)
          const devices = Array.isArray(v.host?.devices) ? v.host.devices : []
          const devSummary = devices.length > 0
            ? devices.map(d => `${d.displayName} (${d.lampCount} LEDs${d.transport === 'ble' ? ', BLE' : ''}, ${d.colorMode || 'auto'}/${d.motion || 'auto'})`).join(', ')
            : 'none on host'
          const flash = v.lighting?.flash?.kind || 'none'
          const persist = v.persist
          const persistText = persist?.error
            ? `persist=error(${String(persist.error).replace(/\s+/g, ' ')})`
            : persist?.saving
              ? 'persist=saving'
              : persist?.dirty
                ? 'persist=queued'
                : persist?.lastSavedAt
                  ? 'persist=saved'
                  : 'persist=idle'
          const first = devices[0]
          const diag = first
            ? ` | dev0 frames=${first.frames ?? 0} range=${first.peakRange ? `[${first.peakRange.join('..')}]/${Math.round((first.peakWindowMs || 0) / 1000)}s` : '?'} breath=${first.breath ? `${first.breath.hz}Hz/${first.breath.amplitude}` : 'n/a'} age=${first.lastWriteAgeMs ?? '?'}ms interval=${v.host?.renderIntervalMs ?? '?'}ms`
            : ''
          const errText = v.host?.lastError ? ` | err=${v.host.lastError}` : ''
          const udev = v.host?.udev
          const udevText = udev
            ? ' | permission denied: install the udev rule once (Settings → Ambient aura shows the exact command, or run "npm run udev -- --install"), then rescan'
            : ''
          const vend = v.host?.vendorYield
          const yieldText = vend
            ? ` | skipped: ${vend.displayName || 'device'} (${vend.reason === 'host-layer-active' ? 'host lighting layer active' : vend.reason})`
            : ''
          return [{
            type: 'text',
            text: `Aura [${v.activeTransport}] renderer=${v.renderer || 'unknown'} base=${v.lighting?.base ?? 'off'} flash=${flash} brightness=${v.config?.brightness ?? 0}% fps=${v.config?.fps ?? 45} mode=${v.config?.colorMode || 'auto'}/${v.config?.motion || 'auto'} zones=${(v.config?.zones || []).join('+')} ${persistText} | host devices: ${devSummary}${yieldText}${udevText}${diag}${errText}`,
          }]
        },
      },
      isConcurrencySafe(args) {
        return args && typeof args === 'object' && /** @type {any} */ (args).action === 'status'
      },
      async execute(args) {
        const input = args && typeof args === 'object' ? /** @type {any} */ (args) : { action: 'status' }
        return runControlAction(input, { immediatePersist: true })
      },
    }), 'dsh-aura: aura_control tool')
  })
}
