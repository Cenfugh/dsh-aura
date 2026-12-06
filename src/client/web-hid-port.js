/**
 * Browser WebHID RawHidPort implementation + Web Worker anti-throttling timer.
 * Enables seamless local keyboard lighting even when DSH Host runs on a remote SSH Linux server.
 */

export function getWebHidSupport() {
  const isBrowser = typeof window !== 'undefined' && typeof navigator !== 'undefined'
  if (!isBrowser) {
    return { supported: false, reason: 'not-browser' }
  }
  if (!window.isSecureContext) {
    return { supported: false, reason: 'insecure-context' }
  }
  if (!('hid' in navigator) || !navigator.hid) {
    return { supported: false, reason: 'no-webhid-api' }
  }
  return { supported: true, reason: 'ok' }
}

/**
 * Create an interval timer backed by an inline Web Worker so background browser tabs
 * are not throttled to 1 Hz while driving smooth lighting waves.
 * Gracefully falls back to `setInterval` if CSP restricts Blob workers.
 */
export function createWorkerInterval(callback, intervalMs) {
  let fallbackTimer = null
  let worker = null
  let objectUrl = null

  try {
    if (typeof Worker !== 'undefined' && typeof Blob !== 'undefined' && typeof URL !== 'undefined') {
      const code = `const id = setInterval(() => postMessage(0), ${Math.max(16, Math.round(intervalMs))}); onmessage = () => clearInterval(id);`
      objectUrl = URL.createObjectURL(new Blob([code], { type: 'application/javascript' }))
      worker = new Worker(objectUrl)
      worker.onmessage = () => callback()
      worker.onerror = () => {
        if (!fallbackTimer) {
          fallbackTimer = setInterval(callback, intervalMs)
        }
      }
      return () => {
        if (worker) {
          try { worker.postMessage(0) } catch {}
          worker.terminate()
          worker = null
        }
        if (objectUrl) {
          URL.revokeObjectURL(objectUrl)
          objectUrl = null
        }
        if (fallbackTimer) {
          clearInterval(fallbackTimer)
          fallbackTimer = null
        }
      }
    }
  } catch {
    if (objectUrl) {
      URL.revokeObjectURL(objectUrl)
      objectUrl = null
    }
  }

  fallbackTimer = setInterval(callback, intervalMs)
  return () => {
    if (fallbackTimer) {
      clearInterval(fallbackTimer)
      fallbackTimer = null
    }
  }
}

export class WebHidPort {
  /**
   * @param {HIDDevice} device
   * @param {{ vendorId: number, productId: number, productName: string, usagePage: number, usage: number, interfaceNumber: number }} info
   */
  constructor(device, info) {
    this.device = device
    this.info = info
    this.closed = false
    /** @type {Uint8Array[]} */
    this.inbox = []
    /** @type {Set<() => void>} */
    this.waiters = new Set()

    this._onInput = (event) => {
      const view = event.data
      if (!view) return
      const copy = new Uint8Array(view.byteLength)
      copy.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength))
      if (this.inbox.length >= 16) this.inbox.shift()
      this.inbox.push(copy)
      for (const wake of this.waiters) wake()
      this.waiters.clear()
    }
    this.device.addEventListener('inputreport', this._onInput)
  }

  async writeOutput(reportId, payload) {
    if (this.closed || !this.device.opened) throw new Error('WebHID device is not open')
    await this.device.sendReport(reportId & 0xff, payload)
  }

  async sendFeature(reportId, payload) {
    if (this.closed || !this.device.opened) throw new Error('WebHID device is not open')
    await this.device.sendFeatureReport(reportId & 0xff, payload)
  }

  async readInput(timeoutMs) {
    if (this.closed || !this.device.opened) return null
    if (this.inbox.length > 0) {
      return this.inbox.shift() ?? null
    }
    await new Promise((resolve) => {
      const timer = setTimeout(done, Math.max(1, Math.round(timeoutMs)))
      const self = this
      function done() {
        clearTimeout(timer)
        self.waiters.delete(done)
        resolve(undefined)
      }
      this.waiters.add(done)
    })
    return this.inbox.shift() ?? null
  }

  async close() {
    if (this.closed) return
    this.closed = true
    this.device.removeEventListener('inputreport', this._onInput)
    for (const wake of this.waiters) wake()
    this.waiters.clear()
    this.inbox.length = 0
    if (this.device.opened) {
      try {
        await this.device.close()
      } catch { /* ignore already-disconnected handle */ }
    }
  }
}

function descriptorsFromWebHidDevice(device) {
  const collections = Array.isArray(device.collections) ? device.collections : []
  if (collections.length === 0) {
    return [{
      vendorId: device.vendorId ?? 0,
      productId: device.productId ?? 0,
      productName: device.productName || '',
      usagePage: 0,
      usage: 0,
      interfaceNumber: -1,
    }]
  }
  return collections.map(col => ({
    vendorId: device.vendorId ?? 0,
    productId: device.productId ?? 0,
    productName: device.productName || '',
    usagePage: col.usagePage ?? 0,
    usage: col.usage ?? 0,
    interfaceNumber: -1,
  }))
}

/**
 * Discover previously authorized WebHID devices matching registered drivers.
 * @param {import('../core/drivers/registry.js').DriverRegistry} registry
 */
export async function discoverWebHidPorts(registry) {
  const support = getWebHidSupport()
  if (!support.supported) return []

  const devices = await navigator.hid.getDevices()
  const out = []
  let idx = 0
  for (const device of devices) {
    const descs = descriptorsFromWebHidDevice(device)
    const matchedDesc = descs.find(d => Boolean(registry.resolveDriver(d)))
    if (!matchedDesc) continue
    const key = `webhid:${matchedDesc.vendorId}:${matchedDesc.productId}:${matchedDesc.usagePage}:${matchedDesc.usage}:${idx++}`
    out.push({
      key,
      descriptor: matchedDesc,
      async open() {
        if (!device.opened) {
          await device.open()
        }
        return new WebHidPort(device, matchedDesc)
      },
    })
  }
  return out
}

/**
 * Trigger the browser's user-gesture WebHID picker dialog.
 * @param {object[]} filters
 */
export async function requestWebHidAuthorization(filters) {
  const support = getWebHidSupport()
  if (!support.supported) {
    throw new Error(`WebHID unavailable: ${support.reason}`)
  }
  const picked = await navigator.hid.requestDevice({ filters })
  return picked.length
}
