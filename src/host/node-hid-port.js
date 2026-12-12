/**
 * Node.js RawHidPort adapter backed by optional `node-hid` (`HIDAsync`).
 * All enumeration and report I/O run on libuv worker threads without blocking the Host event loop.
 *
 * One port may own several HID handles.  Logitech's vendor interface exposes
 * HID++ short (0x10) and long (0x11) reports through two top-level collections;
 * Linux hidraw and macOS IOHIDDevice hand both to one handle, while Windows
 * enumerates each collection as its own device path and rejects a write whose
 * size does not match that collection.  Windows also answers every request as a
 * long report, so readInput() merges all handles instead of reading the short
 * one only.
 */
import {
  HIDPP_USAGE_LONG,
  HIDPP_USAGE_SHORT,
  hidppUsageForReport,
  isHidppCollection,
} from '../core/hidpp-transport.js'

let cachedModulePromise = null

// macOS opens are exclusive by default.  G HUB's active HID DriverKit
// extension loses sight of the keyboard when another process holds the vendor
// collection exclusively, so share the handle instead.
const OPEN_OPTIONS = process.platform === 'darwin' ? { nonExclusive: true } : null

/** Per-handle read slice while waiting for a reply.  node-hid serialises a
 *  handle's reads and writes, so a long pending read would delay the next
 *  write; slice small and loop instead. */
const READ_SLICE_MS = 8
const INBOX_LIMIT = 32

async function loadNodeHid() {
  if (!cachedModulePromise) {
    cachedModulePromise = import('node-hid')
      .then(mod => mod.default ?? mod)
      .catch(() => null)
  }
  return cachedModulePromise
}

export async function isNodeHidAvailable() {
  const mod = await loadNodeHid()
  return mod !== null && typeof mod.devicesAsync === 'function'
}

export function normalizeNodeHidDescriptor(dev) {
  return {
    vendorId: dev.vendorId ?? 0,
    productId: dev.productId ?? 0,
    productName: dev.product || '',
    usagePage: dev.usagePage ?? 0,
    usage: dev.usage ?? 0,
    interfaceNumber: dev.interface ?? -1,
  }
}

function buildReportBuffer(reportId, payload) {
  const buf = Buffer.allocUnsafe(1 + payload.byteLength)
  buf[0] = reportId & 0xff
  buf.set(payload, 1)
  return buf
}

/** node-hid returns the report id as byte 0; a 65-byte buffer means a 64-byte
 *  report that was padded by the backend. */
function normalizeInputReport(buf) {
  if (!buf || buf.length === 0) return null
  if (buf.length === 65 && buf[0] === 0x00) {
    return new Uint8Array(buf.buffer, buf.byteOffset + 1, 64)
  }
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
}

/**
 * Physical-device discriminator from a Windows HID path.  A collection path is
 * `\\?\HID#VID_046D&PID_C35B&MI_02&Col01#7&26a13fe&0&0000#{guid}`: the first two
 * components of the instance segment identify the keyboard, the trailing ones
 * identify the collection, so the short/long collections share a key while a
 * second identical keyboard gets its own.
 */
function instanceKeyFromPath(path) {
  const segment = /#([^#]+)#\{[0-9a-f-]+\}$/i.exec(path)
  if (!segment) return ''
  const parts = segment[1].split('&')
  return parts.length >= 2 ? `${parts[0]}&${parts[1]}` : segment[1]
}

/**
 * Group the flat hidapi device list into physical ports.
 *
 * Windows splits one Logitech vendor interface into a short-report collection
 * (usage 0x01) and a long-report collection (usage 0x02).  Both belong to the
 * same keyboard, so they become one port whose primary descriptor is the short
 * collection.  Every other device stays a one-handle port keyed by its path.
 *
 * @param {Array<{ vendorId?: number, productId?: number, product?: string, path?: string, serialNumber?: string, usagePage?: number, usage?: number, interface?: number }>} devices
 * @returns {Array<{ key: string, descriptor: ReturnType<typeof normalizeNodeHidDescriptor>, collections: Array<{ path: string, usage: number }> }>}
 */
export function planNodeHidPorts(devices) {
  const groups = new Map()
  for (const dev of devices) {
    if (!dev || !dev.path) continue
    const descriptor = normalizeNodeHidDescriptor(dev)
    // Prefer the serial number; when hidapi reports none, fall back to the
    // Windows device instance so two identical keyboards stay separate while
    // their short/long collections still share one port.
    const identity = dev.serialNumber || instanceKeyFromPath(dev.path)
    const groupKey = isHidppCollection(descriptor)
      ? `hidpp:${descriptor.vendorId}:${descriptor.productId}:${descriptor.interfaceNumber}:${identity}`
      : `path:${dev.path}`
    let group = groups.get(groupKey)
    if (!group) {
      group = []
      groups.set(groupKey, group)
    }
    group.push({ path: dev.path, descriptor })
  }

  const plans = []
  for (const group of groups.values()) {
    const primary = group.find(member => member.descriptor.usage === HIDPP_USAGE_SHORT) ?? group[0]
    const ordered = [primary, ...group.filter(member => member !== primary)]
    plans.push({
      key: `node-hid:${primary.path}`,
      descriptor: primary.descriptor,
      collections: ordered.map(member => ({
        path: member.path,
        usage: member.descriptor.usage,
      })),
    })
  }
  return plans
}

export class NodeHidPort {
  /**
   * @param {Array<{ handle: import('node-hid').HIDAsync, usage: number, path: string }>} collections
   * @param {ReturnType<typeof normalizeNodeHidDescriptor>} info
   */
  constructor(collections, info) {
    this.collections = collections
    this.info = info
    this.closed = false
    /** Reports already read from a collection but not consumed yet. */
    this.inbox = []
    /** First read error from any collection, surfaced to the next readInput(). */
    this.failure = null
  }

  /** Pick the handle that accepts this report id: on Windows the short and long
   *  reports live on separate collections and the wrong one rejects the write. */
  _collectionFor(reportId) {
    if (this.collections.length === 1) return this.collections[0]
    const usage = hidppUsageForReport(reportId)
    return this.collections.find(collection => collection.usage === usage)
      ?? this.collections.find(collection => collection.usage !== HIDPP_USAGE_LONG)
      ?? this.collections[0]
  }

  async writeOutput(reportId, payload) {
    if (this.closed) throw new Error('HID port is closed')
    const written = await this._collectionFor(reportId).handle.write(buildReportBuffer(reportId, payload))
    if (written <= 0) {
      throw new Error('HID write returned 0 bytes')
    }
  }

  async sendFeature(reportId, payload) {
    if (this.closed) throw new Error('HID port is closed')
    await this._collectionFor(reportId).handle.sendFeatureReport(buildReportBuffer(reportId, payload))
  }

  async readInput(timeoutMs) {
    if (this.closed || this.collections.length === 0) return null
    if (this.inbox.length > 0) return this.inbox.shift() ?? null
    if (this.failure) throw this.failure
    const deadline = Date.now() + Math.max(1, Math.round(timeoutMs))
    while (Date.now() < deadline) {
      const slice = Math.max(1, Math.min(READ_SLICE_MS, deadline - Date.now()))
      // Read every collection concurrently and await all of them: on Windows a
      // short request is answered on the long collection, and abandoning a
      // pending read would consume the report that read was waiting for.
      const results = await Promise.all(this.collections.map(collection =>
        collection.handle.read(slice).then(
          buf => ({ buf }),
          error => ({ error }),
        ),
      ))
      for (const result of results) {
        const report = normalizeInputReport(result.buf)
        if (!report) continue
        if (this.inbox.length >= INBOX_LIMIT) this.inbox.shift()
        this.inbox.push(report)
      }
      const failure = results.find(result => result.error)
      if (failure) {
        this.failure = failure.error
        break
      }
      if (this.inbox.length > 0) break
    }
    if (this.failure) throw this.failure
    return this.inbox.shift() ?? null
  }

  async close() {
    if (this.closed) return
    this.closed = true
    this.inbox.length = 0
    this.failure = null
    await Promise.allSettled(this.collections.map(collection => collection.handle.close()))
  }
}

/**
 * Enumerate candidate HID ports on the local Host machine.
 */
export async function discoverNodeHidPorts() {
  const hid = await loadNodeHid()
  if (!hid) return []
  let list
  try {
    list = await hid.devicesAsync()
  } catch {
    // Some managed macOS runtimes refuse to load the prebuilt native addon.
    return []
  }
  const out = []
  for (const plan of planNodeHidPorts(list)) {
    out.push({
      key: plan.key,
      descriptor: plan.descriptor,
      /** Collections this port will open; >1 means the Windows HID++ split. */
      collections: plan.collections,
      async open() {
        const opened = []
        try {
          for (const collection of plan.collections) {
            const handle = OPEN_OPTIONS
              ? await hid.HIDAsync.open(collection.path, OPEN_OPTIONS)
              : await hid.HIDAsync.open(collection.path)
            opened.push({ handle, usage: collection.usage, path: collection.path })
          }
          return new NodeHidPort(opened, plan.descriptor)
        } catch (error) {
          // A half-opened keyboard must not leak a handle: the short collection
          // alone cannot drive the firmware effects.
          await Promise.allSettled(opened.map(entry => entry.handle.close()))
          throw error
        }
      },
    })
  }
  return out
}
