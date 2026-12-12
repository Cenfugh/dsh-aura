/**
 * Browser WebHID RawHidPort implementation + Web Worker anti-throttling timer.
 * Enables seamless local keyboard lighting even when DSH Host runs on a remote SSH Linux server.
 *
 * The long-report collection of a Logitech HID++ interface shows up as its own
 * WebHID device on Windows, so a port can own more than one HIDDevice.  Writes
 * are routed to the device that declares the matching collection and replies
 * from every device are merged.
 */
import {
  HIDPP_USAGE_LONG,
  HIDPP_USAGE_PAGE,
  HIDPP_USAGE_SHORT,
  hidppUsageForReport,
} from '../core/hidpp-transport.js'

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
   * @param {HIDDevice | HIDDevice[]} devices one device, or every collection
   *   device of the same physical interface
   * @param {{ vendorId: number, productId: number, productName: string, usagePage: number, usage: number, interfaceNumber: number }} info
   */
  constructor(devices, info) {
    this.devices = Array.isArray(devices) ? devices : [devices]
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
    for (const device of this.devices) {
      device.addEventListener('inputreport', this._onInput)
    }
  }

  /** Pick the device that declares the collection for this report id. */
  _deviceFor(reportId) {
    if (this.devices.length === 1) return this.devices[0]
    const usage = hidppUsageForReport(reportId)
    return this.devices.find(device =>
      Array.isArray(device.collections) && device.collections.some(collection =>
        collection.usagePage === HIDPP_USAGE_PAGE && collection.usage === usage,
      ),
    ) ?? this.devices[0]
  }

  _assertOpen() {
    if (this.closed || !this.devices.some(device => device.opened)) {
      throw new Error('WebHID device is not open')
    }
  }

  async writeOutput(reportId, payload) {
    this._assertOpen()
    const device = this._deviceFor(reportId)
    if (!device.opened) throw new Error('WebHID device is not open')
    await device.sendReport(reportId & 0xff, payload)
  }

  async sendFeature(reportId, payload) {
    this._assertOpen()
    const device = this._deviceFor(reportId)
    if (!device.opened) throw new Error('WebHID device is not open')
    await device.sendFeatureReport(reportId & 0xff, payload)
  }

  async readInput(timeoutMs) {
    if (this.closed || !this.devices.some(device => device.opened)) return null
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
    for (const device of this.devices) {
      device.removeEventListener('inputreport', this._onInput)
    }
    for (const wake of this.waiters) wake()
    this.waiters.clear()
    this.inbox.length = 0
    await Promise.allSettled(this.devices.map(async (device) => {
      if (device.opened) await device.close()
    }))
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
 *
 * Windows exposes each HID++ top-level collection as a separate HIDDevice, so a
 * matched short-report device pulls in its long-report sibling.  Browsers that
 * report both collections on one device keep working unchanged.
 *
 * @param {import('../core/drivers/registry.js').DriverRegistry} registry
 */
export async function discoverWebHidPorts(registry) {
  const support = getWebHidSupport()
  if (!support.supported) return []

  const granted = await navigator.hid.getDevices()
  const entries = granted.map(device => ({
    device,
    descriptors: descriptorsFromWebHidDevice(device),
  }))
  const claimed = new Set()
  const out = []
  let idx = 0
  for (const entry of entries) {
    if (claimed.has(entry)) continue
    const matchedDesc = entry.descriptors.find(d => Boolean(registry.resolveDriver(d)))
    if (!matchedDesc) continue
    claimed.add(entry)
    const members = [entry]
    if (matchedDesc.usagePage === HIDPP_USAGE_PAGE && matchedDesc.usage === HIDPP_USAGE_SHORT) {
      for (const other of entries) {
        if (claimed.has(other)) continue
        if (other.device.vendorId !== entry.device.vendorId
          || other.device.productId !== entry.device.productId) continue
        // WebHID exposes no path or serial to the page, so siblings can only be
        // matched by VID/PID: with two granted keyboards of the same model the
        // pairing could cross devices.  One keyboard per model is supported.
        const sibling = other.descriptors.some(d =>
          d.usagePage === HIDPP_USAGE_PAGE && d.usage === HIDPP_USAGE_LONG,
        )
        if (!sibling) continue
        claimed.add(other)
        members.push(other)
      }
    }
    const devices = members.map(member => member.device)
    const key = `webhid:${matchedDesc.vendorId}:${matchedDesc.productId}:${matchedDesc.usagePage}:${matchedDesc.usage}:${idx++}`
    out.push({
      key,
      descriptor: matchedDesc,
      async open() {
        const opened = []
        try {
          for (const device of devices) {
            if (!device.opened) {
              await device.open()
              opened.push(device)
            }
          }
          return new WebHidPort(devices, matchedDesc)
        } catch (error) {
          await Promise.allSettled(opened.map(device => device.close()))
          throw error
        }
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
