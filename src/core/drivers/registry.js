/**
 * Built-in driver registry and WebHID/NodeHID filter aggregation.
 */
import made90Profile from './profiles/melgeek-made90.json' with { type: 'json' }
import { createLogitechHidppDriver } from './logitech-hidpp.js'
import { createMelgeekHiveDriver } from './melgeek-hive.js'
import { createQmkViaDriver } from './qmk-via.js'

export class DriverRegistry {
  constructor(drivers = []) {
    /** @type {Map<string, any>} */
    this.drivers = new Map()
    for (const d of drivers) {
      this.register(d)
    }
  }

  register(driver) {
    if (!driver || typeof driver.id !== 'string') {
      throw new TypeError('LightingDriver requires a string id')
    }
    this.drivers.set(driver.id, driver)
    return () => { this.drivers.delete(driver.id) }
  }

  get(id) {
    return this.drivers.get(id)
  }

  list() {
    return Array.from(this.drivers.values())
  }

  /**
   * Match a device descriptor against registered drivers (specific vendor drivers precede generic fallbacks).
   * @param {import('../index.js').HidDeviceDescriptor} desc
   * @param {string} preferredDriverId - 'auto' or an explicit driver id
   */
  resolveDriver(desc, preferredDriverId = 'auto') {
    if (preferredDriverId && preferredDriverId !== 'auto') {
      const explicit = this.drivers.get(preferredDriverId)
      return explicit && explicit.match(desc) ? explicit : undefined
    }
    for (const driver of this.drivers.values()) {
      if (driver.match(desc)) return driver
    }
    return undefined
  }

  /**
   * Build deduplicated WebHID requestDevice filters for `preferredDriverId`.
   * @param {string} preferredDriverId
   */
  webHidFilters(preferredDriverId = 'auto') {
    const selected = preferredDriverId !== 'auto' && this.drivers.has(preferredDriverId)
      ? [this.drivers.get(preferredDriverId)]
      : this.list()
    const seen = new Set()
    const out = []
    for (const driver of selected) {
      for (const f of driver.filters) {
        const entry = {}
        if (f.vendorId !== undefined) entry.vendorId = f.vendorId
        if (f.productId !== undefined) entry.productId = f.productId
        if (f.usagePage !== undefined) entry.usagePage = f.usagePage
        if (f.usage !== undefined) entry.usage = f.usage
        const key = JSON.stringify(entry)
        if (!seen.has(key) && Object.keys(entry).length > 0) {
          seen.add(key)
          out.push(entry)
        }
      }
    }
    return out
  }
}

export function createDefaultDriverRegistry() {
  return new DriverRegistry([
    createMelgeekHiveDriver(made90Profile),
    createLogitechHidppDriver(),
    createQmkViaDriver({ excludedVendorIds: [made90Profile.vendorId] }),
  ])
}
