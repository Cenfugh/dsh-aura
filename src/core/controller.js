/**
 * AuraController: owns Raw HID sinks, renders a LightingProgram per device
 * (colorMode x motion), and schedules steady vs animated frame rates.
 */
import { isPermissionDeniedError } from './hid-access.js'
import {
  BASE_CROSSFADE_MS,
  TONE_TO_STATE,
  createProgram,
  endingDurationMs,
  flashDurationMs,
  programFromSnapshot,
  snapshotFromProgram,
  resolvePresentation,
  renderProgram,
  programIsLive,
  programIsSettling,
  advanceFlowClock,
  programNeedsAnimation,
  previewProgram,
  semanticKindFromProgram,
  steadyFps,
} from './lighting.js'

const RESCAN_COOLDOWN_MS = 2500
/** When the vendor app owns the host lighting layer, back off instead of
 *  reopening/reading the device on every tick. */
const VENDOR_YIELD_COOLDOWN_MS = 10000
const PREVIEW_MIN_MS = 500
const PREVIEW_MAX_MS = 15000
/** Keep the HID handle warm for a beat after the last activity so the next
 *  turn hand-offs straight from the fade-out instead of re-acquiring. */
const DEFAULT_IDLE_HOLD_MS = 3000
/** Cold takeover soft-start: ramp the base layer up over this window. */
const TAKEOVER_RAMP_MS = 220
const TAKEOVER_FLOOR = 0.45
/** Release farewell: three decaying frames before handing the keys back. */
const RELEASE_FADE_GAINS = Object.freeze([2 / 3, 1 / 3, 0])
const RELEASE_FADE_STEP_MS = 55
/** Upper bound for waiting on one in-flight HID write before a release. The
 *  MelGeek wireless ACK path can legitimately take ~550ms, so 1.5s leaves room
 *  for a slow receiver without letting a stuck write hang teardown forever. */
const WRITE_SETTLE_TIMEOUT_MS = 1500

function smoothstep01(t) {
  const p = t <= 0 ? 0 : t >= 1 ? 1 : t
  return p * p * (3 - 2 * p)
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * Resolve `true` when `promise` settles (either way), or `false` after
 * `timeoutMs`. Every release path uses this before fading/closing so it never
 * writes to, or closes, a port underneath an in-flight HID write.
 */
function settleWithin(promise, timeoutMs) {
  let timer
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs)
    if (typeof timer === 'object' && typeof timer.unref === 'function') timer.unref()
  })
  return Promise.race([
    Promise.resolve(promise).then(() => true, () => true),
    timeout,
  ]).finally(() => clearTimeout(timer))
}

function peakOf(bytes) {
  let peak = 0
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] > peak) peak = bytes[i]
  }
  return peak
}

function deviceIdentity(descriptor) {
  if (!descriptor) return ''
  return [
    descriptor.vendorId ?? 0,
    descriptor.productId ?? 0,
    descriptor.interfaceNumber ?? -1,
    descriptor.usagePage ?? 0,
    descriptor.usage ?? 0,
  ].join(':')
}

function isBusyHidError(raw) {
  return /exclusive access|device already open|IOHIDDevice|hid_open_path/i.test(raw)
}

function describeHidError(err, descriptor) {
  const raw = err instanceof Error ? err.message : String(err)
  if (isBusyHidError(raw) || /write returned 0|HID port is closed|not responding/i.test(raw)) {
    const name = descriptor?.productName || 'The lighting device'
    return `${name} is busy or not responding (possibly asleep). Press a key to wake it, close other lighting apps, then rescan.`
  }
  return raw
}

function formatUsbId(descriptor) {
  const vendor = (descriptor?.vendorId ?? 0).toString(16).padStart(4, '0')
  const product = (descriptor?.productId ?? 0).toString(16).padStart(4, '0')
  return `${vendor}:${product}`
}

function describePermissionFailure(displayName, descriptor) {
  return `${displayName} (${formatUsbId(descriptor)}) is present but this user `
    + 'cannot open its HID node (permission denied). Rescan after granting access.'
}

/** Snapshot-friendly record of a supported device that could not be opened. */
function blockedDeviceEntry({ candidate, driver }) {
  const descriptor = candidate.descriptor
  return {
    key: candidate.key,
    displayName: driver.displayName,
    descriptor: {
      vendorId: descriptor.vendorId,
      productId: descriptor.productId,
      interfaceNumber: descriptor.interfaceNumber,
      usagePage: descriptor.usagePage,
      usage: descriptor.usage,
      productName: descriptor.productName,
    },
  }
}

export class AuraController {
  /**
   * @param {object} options
   * @param {import('./drivers/registry.js').DriverRegistry} options.registry
   * @param {() => Promise<Array<{ key: string, descriptor: any, open: () => Promise<any> }>>} options.discoverPorts
   * @param {(fn: () => void, intervalMs: number) => () => void} [options.scheduleInterval]
   * @param {() => void} [options.onStatusChange]
   */
  constructor({ registry, discoverPorts, scheduleInterval, onStatusChange }) {
    this.registry = registry
    this.discoverPorts = discoverPorts
    this.scheduleInterval = scheduleInterval || ((fn, ms) => {
      const timer = setInterval(fn, ms)
      if (typeof timer === 'object' && typeof timer.unref === 'function') timer.unref()
      return () => clearInterval(timer)
    })
    this.onStatusChange = onStatusChange

    /** @type {Map<string, any>} */
    this.sinks = new Map()
    /** @type {Array<any>} */
    this.detectedDevices = []
    this.program = createProgram(Date.now())
    this.previewProgram = null
    this.previewUntilMs = 0
    this.previewRetireProgram = null
    this.previewRetireUntilMs = 0
    this._previewTimer = null

    this.config = {
      enabled: true,
      driverId: 'auto',
      zones: ['ambient'],
      brightness: 75,
      fps: 45,
      idleHoldMs: DEFAULT_IDLE_HOLD_MS,
      colorMode: 'auto',
      motion: 'auto',
      singleColor: '',
      blinkScale: 1,
      breathScale: 1,
      flowScale: 1,
      flashScale: 1,
    }

    this.stopTimer = null
    this.currentIntervalMs = 0
    this.lastScanAt = 0
    this.lastLiveAtMs = 0
    /** Keeps a freshly acquired device owned until an imminent preview starts. */
    this.prewarmUntilMs = 0
    this.vendorYieldUntilMs = 0
    this.vendorYield = null
    this.releaseTask = null
    this.scanPromise = null
    this.disposed = false
    this.lastError = null
    this.lastErrorDetail = null
    /** Machine-readable failure class: 'permission-denied' | 'hid-error' | null. */
    this.lastErrorCode = null
    /** Supported devices whose hidraw node could not be opened (udev hint input). */
    this.permissionBlocked = []
  }

  _optionsForSink(sink) {
    const resolved = resolvePresentation({
      capabilities: sink.driver.capabilities || {},
      presentation: sink.driver.presentation,
      config: this.config,
    })
    return {
      ...resolved,
      brightness: this.config.brightness,
      lampCount: sink.lamps.length,
    }
  }

  _primaryOptions() {
    if (this.sinks.size > 0) {
      return this._optionsForSink(this.sinks.values().next().value)
    }
    const resolved = resolvePresentation({
      capabilities: { color: true, layout: 'area' },
      presentation: null,
      config: this.config,
    })
    return { ...resolved, brightness: this.config.brightness, lampCount: 201 }
  }

  /** True while the controller's own preview overlay is still playing. */
  _previewActive(nowMs) {
    return Boolean(this.previewProgram && nowMs < this.previewUntilMs)
  }

  _effectiveProgram(nowMs = Date.now()) {
    // A preview that was just stopped/expired keeps one more short program that
    // crossfades from the preview colour back to the live state (or to black),
    // so the hardware fades exactly like the Settings strip does.
    if (this.previewRetireProgram) {
      if (nowMs < this.previewRetireUntilMs) return this.previewRetireProgram
      this.previewRetireProgram = null
      this.previewRetireUntilMs = 0
    }
    if (this._previewActive(nowMs)) {
      const options = this._primaryOptions()
      if (programIsLive(this.previewProgram, nowMs, options)) {
        return this.previewProgram
      }
    }
    if (this.previewProgram) {
      this.previewProgram = null
      this.previewUntilMs = 0
    }
    return this.program
  }

  /**
   * Turn a live preview into a one-off transition program: `prevBase` = the
   * preview colour, `base` = whatever the live program currently is (null => fade
   * to black). Without this the overlay is dropped on the next frame and the LEDs
   * cut out instead of following the strip's 520ms fade.
   */
  _beginPreviewRetire(nowMs = Date.now()) {
    const preview = this.previewProgram
    this.previewProgram = null
    this.previewUntilMs = 0
    if (!preview) return
    const fromBase = preview.base || preview.prevBase || null
    if (!fromBase) return
    const live = this.program || createProgram(nowMs)
    const liveBase = live.base || null
    if (liveBase === fromBase && !live.flash && !live.ending) return
    this.previewRetireProgram = {
      ...live,
      prevBase: fromBase,
      baseChangedAtMs: nowMs,
    }
    this.previewRetireUntilMs = nowMs + BASE_CROSSFADE_MS
  }

  snapshot() {
    const now = Date.now()
    const program = this._effectiveProgram(now)
    const options = this._primaryOptions()
    const previewActive = this._previewActive(now)
    const activeDevices = Array.from(this.sinks.values(), sink => {
      const resolved = this._optionsForSink(sink)
      const toneKey = program?.base ? TONE_TO_STATE[program.base] : null
      const breath = toneKey ? resolved.presentation?.stateStyles?.[toneKey]?.breath : null
      return {
        key: sink.key,
        driverId: sink.driver.id,
        displayName: sink.driver.displayName,
        productName: sink.port.info.productName,
        vendorId: sink.port.info.vendorId,
        productId: sink.port.info.productId,
        transport: sink.port.info.transport || 'hid',
        lampCount: sink.lamps.length,
        colorMode: resolved.colorMode,
        motion: resolved.motion,
        singleColor: resolved.singleColor,
        fallback: resolved.fallback,
        deviceColor: resolved.deviceColor,
        frames: sink.frames || 0,
        peaks: (sink.recentPeaks || []).slice(-8),
        peakRange: [sink.peakWindowMin ?? 0, sink.peakWindowMax ?? 0],
        peakWindowMs: sink.peakWindowStartMs ? now - sink.peakWindowStartMs : 0,
        breath: breath ? { hz: breath.hz, amplitude: breath.amplitude } : null,
        lastWriteAgeMs: sink.lastWriteAt ? now - sink.lastWriteAt : null,
      }
    })
    const devices = activeDevices.length > 0 ? activeDevices : this.detectedDevices
    return {
      connected: this.sinks.size > 0,
      detected: devices.length > 0,
      vendorYield: this.vendorYield,
      vendorYielded: Boolean(this.vendorYield),
      devices,
      renderIntervalMs: this.currentIntervalMs,
      lighting: {
        ...snapshotFromProgram(program, now),
        // A remote browser controller has no preview overlay of its own: it
        // replays the Host's effective program, so the flag must travel with it.
        preview: previewActive,
      },
      activeState: {
        kind: semanticKindFromProgram(program, now, options),
        base: program?.base ?? null,
        flash: program?.flash?.kind ?? null,
        ending: program?.ending?.kind ?? null,
      },
      lastError: this.lastError,
      lastErrorDetail: this.lastErrorDetail,
      lastErrorCode: this.lastErrorCode,
      permissionBlocked: this.permissionBlocked,
    }
  }

  async configure(patch) {
    const prevZones = this.config.zones.join(',')
    const prevDriver = this.config.driverId
    const wasEnabled = this.config.enabled
    this.config = { ...this.config, ...patch }

    if (!this.config.enabled) {
      this._suspendLoop()
      this.lastLiveAtMs = 0
      this.detectedDevices = []
      this.previewProgram = null
      this.previewUntilMs = 0
      this.previewRetireProgram = null
      this.previewRetireUntilMs = 0
      this.vendorYield = null
      this.vendorYieldUntilMs = 0
      this.prewarmUntilMs = 0
      this._clearPermissionFailure()
      await this.releaseAll()
      this._notify()
      return
    }

    if (wasEnabled && (prevZones !== this.config.zones.join(',') || prevDriver !== this.config.driverId)) {
      await this.releaseAll()
    }

    this.vendorYieldUntilMs = 0
    this._reconcileLoop()
    this._notify()
  }

  setProgram(program) {
    this.program = program || createProgram(Date.now())
    this._reconcileLoop()
    this._notify()
  }

  setProgramFromSnapshot(snapshot) {
    this.program = programFromSnapshot(snapshot, Date.now(), this.program)
    this._reconcileLoop()
    this._notify()
  }

  /**
   * Acquire the device ahead of an imminent preview.  A cold takeover takes a
   * few hundred milliseconds, which is longer than an alert flash, so without
   * this the flash could be over before the first frame reaches the wire.
   */
  async prewarm(holdMs = 5000) {
    if (this.disposed || !this.config.enabled) return
    if (this.sinks.size > 0) return
    this.prewarmUntilMs = Math.max(this.prewarmUntilMs, Date.now() + Math.max(1000, holdMs))
    try {
      await this.scanNow()
      // A scan that was already in flight when prewarm started may have
      // evaluated shouldOwnHardware() before the hold existed; retry once now
      // that it is visible.  A failing device (asleep / vendor-owned) stays out
      // of the retry.
      if (this.sinks.size === 0
        && this.detectedDevices.length > 0
        && this.lastError === null
        && !this.vendorYield) {
        await this.scanNow()
      }
    } catch { /* the preview still starts; the render loop retries the scan */ }
  }

  preview(kind, durationMs = 3500) {
    const clampedMs = Math.max(PREVIEW_MIN_MS, Math.min(PREVIEW_MAX_MS, Number(durationMs) || 3500))
    const now = Date.now()
    this.vendorYieldUntilMs = 0
    if (this._previewTimer) clearTimeout(this._previewTimer)
    this.previewRetireProgram = null
    this.previewRetireUntilMs = 0
    const preview = previewProgram(kind, now)
    const currentBase = this.previewProgram?.base || this.program?.base
    if (preview.base && currentBase && preview.base !== currentBase) {
      preview.prevBase = currentBase
      preview.baseChangedAtMs = now
    }
    this.previewProgram = preview
    this.previewUntilMs = now + clampedMs
    // The prewarm hold exists only to bridge acquisition and this preview.
    this.prewarmUntilMs = 0
    this._previewTimer = setTimeout(() => {
      this._previewTimer = null
      this._beginPreviewRetire(Date.now())
      this._reconcileLoop()
      this._notify()
    }, clampedMs + 25)
    if (typeof this._previewTimer === 'object' && typeof this._previewTimer.unref === 'function') {
      this._previewTimer.unref()
    }
    this._reconcileLoop(now)
    this._notify()
  }

  clearPreview() {
    if (this._previewTimer) {
      clearTimeout(this._previewTimer)
      this._previewTimer = null
    }
    this._beginPreviewRetire(Date.now())
    this._reconcileLoop()
    this._notify()
  }

  _idleHoldMs() {
    const value = Number(this.config.idleHoldMs)
    return Number.isFinite(value) && value >= 0 ? value : DEFAULT_IDLE_HOLD_MS
  }

  shouldOwnHardware(nowMs = Date.now()) {
    if (this.disposed || !this.config.enabled) return false
    if (nowMs < this.prewarmUntilMs) {
      this.lastLiveAtMs = nowMs
      return true
    }
    const program = this._effectiveProgram(nowMs)
    if (programIsLive(program, nowMs, this._primaryOptions())) {
      this.lastLiveAtMs = nowMs
      return true
    }
    // Hold the handle through the idle fade-out so the farewell actually renders...
    if (programIsSettling(program, nowMs)) {
      this.lastLiveAtMs = nowMs
      return true
    }
    // ...and keep it warm briefly, so a quick follow-up turn crossfades from the
    // black idle frame instead of re-acquiring the device at full brightness.
    const holdMs = this._idleHoldMs()
    return holdMs > 0 && this.lastLiveAtMs > 0 && nowMs - this.lastLiveAtMs < holdMs
  }

  _targetFps(nowMs = Date.now()) {
    const desired = Math.max(15, Math.min(60, Math.round(this.config.fps || 45)))
    if (this.sinks.size === 0) return desired
    const program = this._effectiveProgram(nowMs)
    let animated = false
    let maxFps = 60
    for (const sink of this.sinks.values()) {
      const options = this._optionsForSink(sink)
      if (programNeedsAnimation(program, nowMs, options)) animated = true
      const bleFps = sink.port?.info?.transport === 'ble'
        ? Number(sink.driver.capabilities?.bleMaxFps)
        : 0
      const deviceFps = Math.min(
        Number(sink.driver.capabilities?.maxFps) || 60,
        bleFps > 0 ? bleFps : 60,
      )
      maxFps = Math.min(maxFps, deviceFps)
    }
    if (!animated) return Math.min(steadyFps(), maxFps)
    return Math.max(5, Math.min(desired, maxFps))
  }

  _reconcileLoop(nowMs = Date.now(), { tickNow = true } = {}) {
    if (!this.shouldOwnHardware(nowMs)) {
      if (this.sinks.size > 0) {
        void this.releaseAll().then(() => this._notify())
      }
      this._suspendLoop()
      return
    }

    const desiredMs = Math.max(16, Math.round(1000 / this._targetFps(nowMs)))
    if (this.stopTimer && this.currentIntervalMs === desiredMs) return

    this._suspendLoop()
    this.currentIntervalMs = desiredMs
    this.stopTimer = this.scheduleInterval(() => {
      void this._tick()
    }, desiredMs)
    if (tickNow) void this._tick()
  }

  _suspendLoop() {
    if (this.stopTimer) {
      this.stopTimer()
      this.stopTimer = null
      this.currentIntervalMs = 0
    }
  }

  async scanNow() {
    if (this.disposed || !this.config.enabled) return
    // A release may still be fading/closing the previous handle; opening the
    // same physical device now would race it and fail with "device already open".
    if (this.releaseTask) await this.releaseTask
    if (this.disposed || !this.config.enabled) return
    if (this.scanPromise) return this.scanPromise
    this.scanPromise = this._performScan().finally(() => {
      this.scanPromise = null
    })
    return this.scanPromise
  }

  async _performScan() {
    this.lastScanAt = Date.now()
    let candidates
    try {
      candidates = await this.discoverPorts()
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err)
      this.lastErrorDetail = this.lastError
      this._notify()
      return
    }
    if (this.disposed || !this.config.enabled) return
    const zoneSet = new Set(this.config.zones)
    const nextDetected = []
    const matchedPairs = []

    for (const candidate of candidates) {
      const driver = this.registry.resolveDriver(candidate.descriptor, this.config.driverId)
      if (!driver) continue
      const lamps = driver.getLamps(zoneSet)
      const resolved = resolvePresentation({
        capabilities: driver.capabilities || {},
        presentation: driver.presentation,
        config: this.config,
      })
      nextDetected.push({
        key: candidate.key,
        driverId: driver.id,
        displayName: driver.displayName,
        productName: candidate.descriptor.productName,
        vendorId: candidate.descriptor.vendorId,
        productId: candidate.descriptor.productId,
        transport: candidate.descriptor.transport || 'hid',
        lampCount: lamps.length,
        colorMode: resolved.colorMode,
        motion: resolved.motion,
        singleColor: resolved.singleColor,
        fallback: resolved.fallback,
        deviceColor: resolved.deviceColor,
      })
      matchedPairs.push({ candidate, driver, lamps, identity: deviceIdentity(candidate.descriptor) })
    }

    const detectedChanged = JSON.stringify(nextDetected) !== JSON.stringify(this.detectedDevices)
    const previouslyDetected = this.detectedDevices
    this.detectedDevices = nextDetected
    if (nextDetected.length === 0) {
      this.vendorYield = null
      this.vendorYieldUntilMs = 0
      this._clearPermissionFailure()
    }

    const currentKeys = new Set(matchedPairs.map(pair => pair.candidate.key))
    const ownsHardware = this.shouldOwnHardware()
    let sinksChanged = false

    // An idle scan never takes over, so prove access explicitly or a root-only
    // node stays invisible until the first turn and a fixed rule keeps a stale
    // hint.  The takeover loop below handles the busy case on its own.
    const permissionChanged = ownsHardware
      ? false
      : await this._probeIdleAccess(matchedPairs, previouslyDetected)

    if (ownsHardware) {
      for (const { candidate, driver, lamps, identity } of matchedPairs) {
        const duplicate = [...this.sinks.entries()].find(([oldKey, sink]) =>
          sink.identity === identity &&
          oldKey !== candidate.key &&
          !currentKeys.has(oldKey),
        )
        if (duplicate) {
          const [oldKey, oldSink] = duplicate
          this.sinks.delete(oldKey)
          try { await oldSink.driver.release(oldSink.session) } catch { /* already gone */ }
          try { await oldSink.port.close() } catch { /* already gone */ }
          sinksChanged = true
        }
        if (this.sinks.has(candidate.key)) continue
        let port = null
        try {
          port = await candidate.open()
          const session = await driver.acquire(port, zoneSet)
          if (session?.skipped) {
            // The driver declined (vendor app owns the host lighting layer).
            // Keep the device visible and remember the reason so the UI can
            // explain why dsh-aura is not taking over.
            try { await port.close() } catch { /* already closed */ }
            this.vendorYield = {
              reason: session.reason,
              driverId: driver.id,
              displayName: driver.displayName,
              productName: candidate.descriptor.productName,
              at: Date.now(),
            }
            this.vendorYieldUntilMs = Date.now() + VENDOR_YIELD_COOLDOWN_MS
            continue
          }
          this.vendorYield = null
          this.sinks.set(candidate.key, {
            key: candidate.key,
            identity,
            driver,
            port,
            session,
            lamps,
            currentBuf: new Uint8Array(lamps.length * 3),
            flowClock: { phase: 0, lastMs: 0 },
            acquiredAtMs: Date.now(),
            lastWriteAt: 0,
            frames: 0,
            lastPeak: 0,
            recentPeaks: [],
            peakWindowStartMs: 0,
            peakWindowMin: 255,
            peakWindowMax: 0,
            busy: false,
            pendingCatchUp: false,
            pendingWrite: null,
            failed: false,
          })
          this.lastError = null
          this.lastErrorDetail = null
          this.lastErrorCode = null
          this.permissionBlocked = []
          sinksChanged = true
        } catch (err) {
          // A failed handshake must not keep the opened handle: on macOS a leaked
          // open of the same HID path makes every later open fail with "device
          // already open", so a sleeping keyboard could never be re-acquired.
          if (port) {
            try { await port.close() } catch { /* already closed */ }
          }
          const permissionDenied = isPermissionDeniedError(err)
          if (permissionDenied) {
            const blocked = blockedDeviceEntry({ candidate, driver })
            if (!this.permissionBlocked.some(entry => entry.key === blocked.key)) {
              this.permissionBlocked.push(blocked)
            }
            this.lastErrorCode = 'permission-denied'
            this.lastError = describePermissionFailure(driver.displayName, candidate.descriptor)
          } else {
            this.lastErrorCode = 'hid-error'
            this.lastError = describeHidError(err, candidate.descriptor)
          }
          this.lastErrorDetail = err instanceof Error ? err.message : String(err)
          this._notify()
        }
      }
    }

    if (sinksChanged) {
      this._reconcileLoop()
    }
    if (detectedChanged || sinksChanged || permissionChanged) {
      this._notify()
    }
  }

  /** Drop a stale udev hint without disturbing an unrelated HID error. */
  _clearPermissionFailure() {
    this.permissionBlocked = []
    if (this.lastErrorCode !== 'permission-denied') return
    this.lastError = null
    this.lastErrorDetail = null
    this.lastErrorCode = null
  }

  /**
   * Idle scans never take over, so probe newly detected and previously blocked
   * devices with a cheap open/close: a root-only hidraw node then surfaces
   * before the first turn, and a fixed rule clears the hint on rescan.
   * @returns {Promise<boolean>} true when the blocked set changed
   */
  async _probeIdleAccess(matchedPairs, previouslyDetected) {
    const pairsByKey = new Map(matchedPairs.map(pair => [pair.candidate.key, pair]))
    const seenBefore = new Set(previouslyDetected.map(device => device.key))
    const targets = new Map()
    for (const pair of matchedPairs) {
      if (!seenBefore.has(pair.candidate.key)) targets.set(pair.candidate.key, pair)
    }
    for (const blocked of this.permissionBlocked) {
      const pair = pairsByKey.get(blocked.key)
      if (pair) targets.set(blocked.key, pair)
    }
    if (targets.size === 0) return false

    const blockedNow = []
    for (const pair of targets.values()) {
      try {
        const port = await pair.candidate.open()
        await port.close()
      } catch (error) {
        if (isPermissionDeniedError(error)) blockedNow.push(blockedDeviceEntry(pair))
      }
    }
    const before = this.permissionBlocked.map(entry => entry.key).sort().join(',')
    const after = blockedNow.map(entry => entry.key).sort().join(',')
    if (before === after) return false

    this.permissionBlocked = blockedNow
    if (blockedNow.length === 0) {
      this._clearPermissionFailure()
    } else {
      this.lastErrorCode = 'permission-denied'
      this.lastError = describePermissionFailure(
        blockedNow[0].displayName,
        blockedNow[0].descriptor,
      )
    }
    return true
  }

  async _tick() {
    const nowMs = Date.now()
    // A vendor skip must not freeze rendering of other devices that already
    // have a sink; it only suppresses acquisition while no sink is active.
    if (this.sinks.size === 0 && nowMs < this.vendorYieldUntilMs) return
    if (!this.shouldOwnHardware(nowMs)) {
      this._reconcileLoop(nowMs)
      return
    }

    if (this.sinks.size === 0) {
      const readyToAcquire = this.detectedDevices.length > 0 && this.lastError === null
      if (readyToAcquire || nowMs - this.lastScanAt >= RESCAN_COOLDOWN_MS) {
        await this.scanNow()
      }
      if (this.sinks.size === 0) return
    }

    const program = this._effectiveProgram(nowMs)
    for (const [key, sink] of this.sinks) {
      if (sink.busy) {
        sink.pendingCatchUp = true
        continue
      }
      this._renderSink(key, sink, nowMs, program)
    }

    // Self-correct the cadence when a one-shot envelope (flash, ending or a base
    // crossfade) ends mid-run; otherwise steady mode would keep ticking at the
    // animation frame rate until the next state change.
    const wantedMs = Math.max(16, Math.round(1000 / this._targetFps(nowMs)))
    if (this.currentIntervalMs !== wantedMs) {
      this._reconcileLoop(nowMs, { tickNow: false })
    }
  }

  _renderSink(key, sink, nowMs, program) {
    const options = this._optionsForSink(sink)
    const flowPhase = advanceFlowClock(program, options, nowMs, sink.flowClock || (sink.flowClock = { phase: 0, lastMs: 0 }))
    const acquiredAt = sink.acquiredAtMs || 0
    const sinceAcquire = acquiredAt > 0 ? nowMs - acquiredAt : Number.POSITIVE_INFINITY
    const takeoverGain = sinceAcquire < TAKEOVER_RAMP_MS
      ? TAKEOVER_FLOOR + (1 - TAKEOVER_FLOOR) * smoothstep01(sinceAcquire / TAKEOVER_RAMP_MS)
      : 1
    const flashKind = program?.flash?.kind ?? null
    // A flash stays on the program object until the next program event, so the
    // driver must be told whether it is *still playing*: otherwise a firmware
    // effect engine holds the alert colour instead of returning to the base
    // breathing when the flash is over.
    const flashActive = Boolean(
      flashKind && nowMs - program.flash.startedAtMs < flashDurationMs(flashKind, options),
    )
    const endingKind = program?.ending?.kind ?? null
    // Same reasoning as `flash`: pass the ending only while it is still playing,
    // so a firmware-effect driver can hand the board back to the base state when
    // the ending is over instead of holding the last painted colour forever.
    const endingActive = Boolean(
      endingKind && nowMs - program.ending.startedAtMs < endingDurationMs(endingKind, options),
    )
    const renderOptions = {
      ...options,
      preview: this._previewActive(nowMs) || Boolean(program?.preview),
      flash: flashActive ? flashKind : null,
      flashId: flashActive ? program.flash.id : null,
      ending: endingActive ? endingKind : null,
      endingId: endingActive ? program.ending.id : null,
      flowPhase,
      takeoverGain,
      // While the cold takeover ramp is still running, do not additionally fade
      // the first base up from black: the device was showing its own onboard
      // lighting a moment ago, so the soft-start ramp is the transition.
      idleFade: sinceAcquire >= BASE_CROSSFADE_MS,
    }
    const changed = renderProgram(program, sink.lamps, nowMs, renderOptions, sink.currentBuf)
    const keepAliveMs = sink.driver.capabilities?.keepAliveMs ?? null
    const keepAliveDue = keepAliveMs !== null && (nowMs - sink.lastWriteAt) >= keepAliveMs

    if (!changed && !keepAliveDue && sink.lastWriteAt !== 0) return

    sink.busy = true
    sink.pendingCatchUp = false
    const peak = peakOf(sink.currentBuf)
    // An async wrapper turns a synchronous driver throw into a rejection, so
    // `busy` is always cleared and the error path below always runs. The raw
    // promise is retained so a release can wait for this exact write to settle.
    const write = (async () => {
      await sink.driver.render(sink.session, sink.currentBuf, renderOptions)
    })()
    sink.pendingWrite = write
    write.then(() => {
      if (sink.pendingWrite === write) sink.pendingWrite = null
      const doneAt = Date.now()
      sink.lastWriteAt = doneAt
      sink.frames = (sink.frames || 0) + 1
      sink.lastPeak = peak
      sink.recentPeaks = sink.recentPeaks || []
      sink.recentPeaks.push(peak)
      if (sink.recentPeaks.length > 8) sink.recentPeaks.shift()
      // Rolling 12s envelope so a single status read reveals whether the output
      // actually oscillates (polling from outside aliases against slow breaths).
      if (!sink.peakWindowStartMs || doneAt - sink.peakWindowStartMs > 12000) {
        sink.peakWindowStartMs = doneAt
        sink.peakWindowMin = peak
        sink.peakWindowMax = peak
      } else {
        if (peak < sink.peakWindowMin) sink.peakWindowMin = peak
        if (peak > sink.peakWindowMax) sink.peakWindowMax = peak
      }
      sink.busy = false
      if (sink.pendingCatchUp && this.shouldOwnHardware(doneAt) && this.sinks.get(key) === sink) {
        sink.pendingCatchUp = false
        this._renderSink(key, sink, doneAt, this._effectiveProgram(doneAt))
      } else if (!this.shouldOwnHardware(doneAt)) {
        this._reconcileLoop(doneAt)
      }
    }).catch(async (err) => {
      if (sink.pendingWrite === write) sink.pendingWrite = null
      sink.busy = false
      sink.pendingCatchUp = false
      sink.failed = true
      const owned = this.sinks.get(key) === sink
      if (owned) this.sinks.delete(key)
      this.lastError = describeHidError(err, sink.port?.info)
      this.lastErrorDetail = err instanceof Error ? err.message : String(err)
      // Hand the keyboard back before closing: a bare close() can leave a
      // MelGeek keyboard in custom-lighting mode until it re-enumerates. Start
      // tracking before notifying so a status listener that immediately rescans
      // cannot open the device under the release.
      const handBack = owned ? this._trackHandBack(this._releaseSink(sink)) : null
      this._notify()
      if (handBack) {
        try {
          await handBack
        } finally {
          if (this.releaseTask === handBack) this.releaseTask = null
        }
        this.lastScanAt = Date.now()
      }
    })
  }

  async releaseAll({ farewell = true } = {}) {
    // Serialize releases: a disable/dispose must not fade or close a sink while
    // a previous release (or an error-path hand-back) is still in flight.
    if (this.releaseTask) await this.releaseTask
    const entries = Array.from(this.sinks.values())
    this.sinks.clear()
    const task = Promise.allSettled(entries.map(async sink => {
      const settled = await this._settleSinkWrite(sink)
      // If a stuck write never settled, skip the farewell writes and just hand
      // the port back instead of piling more concurrent writes onto it.
      if (farewell && settled) await this._fadeOutSink(sink)
      await this._releaseSink(sink)
    }))
    this.releaseTask = task
    try {
      await task
    } finally {
      if (this.releaseTask === task) this.releaseTask = null
    }
  }

  /** Wait for the sink's last render to finish before touching its session. */
  async _settleSinkWrite(sink) {
    const pending = sink.pendingWrite
    if (!pending) return true
    return settleWithin(pending, WRITE_SETTLE_TIMEOUT_MS)
  }

  /** Restore onboard lighting first, then guarantee the handle is closed even
   *  when a driver's release throws (device unplugged, link already gone). */
  async _releaseSink(sink) {
    try {
      await sink.driver.release(sink.session)
    } catch {
      // The release itself is best-effort; the close below still frees the handle.
    } finally {
      try {
        await sink.port.close()
      } catch { /* already closed or unplugged */ }
    }
  }

  /** Make an error-path hand-back visible to scanNow()/releaseAll()/dispose(). */
  _trackHandBack(promise) {
    const prior = this.releaseTask
    const task = prior ? Promise.allSettled([prior, promise]) : promise
    this.releaseTask = task
    return task
  }

  /**
   * Hand-off farewell: dim the last rendered frame to black over three steps so
   * every release path (toggle off, transport switch, idle-hold expiry) ends on
   * a fade instead of a cut back to the keyboard's onboard profile. The caller
   * has already waited for the last write to settle.
   */
  async _fadeOutSink(sink) {
    if (sink.failed) return
    const buffer = sink.currentBuf
    if (!buffer || !buffer.some(value => value > 0)) return
    const original = buffer.slice()
    for (const gain of RELEASE_FADE_GAINS) {
      for (let i = 0; i < buffer.length; i++) buffer[i] = Math.round(original[i] * gain)
      try {
        await sink.driver.render(sink.session, buffer)
      } catch {
        return
      }
      await delay(RELEASE_FADE_STEP_MS)
    }
  }

  async dispose() {
    this.disposed = true
    if (this._previewTimer) {
      clearTimeout(this._previewTimer)
      this._previewTimer = null
    }
    this._suspendLoop()
    // A farewell triggered by the last tick may still be in flight; let it finish
    // so the port is not closed from under it (and the handle is actually freed).
    if (this.releaseTask) await this.releaseTask
    await this.releaseAll({ farewell: false })
  }

  _notify() {
    if (this.onStatusChange) this.onStatusChange()
  }
}
