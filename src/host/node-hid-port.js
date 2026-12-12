/**
 * Node.js RawHidPort adapter backed by optional `node-hid` (`HIDAsync`).
 * All enumeration and report I/O run on libuv worker threads without blocking the Host event loop.
 */

let cachedModulePromise = null

// macOS opens are exclusive by default.  G HUB's active HID DriverKit
// extension loses sight of the keyboard when another process holds the vendor
// collection exclusively, so share the handle instead.
const OPEN_OPTIONS = process.platform === 'darwin' ? { nonExclusive: true } : null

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

export class NodeHidPort {
  /**
   * @param {import('node-hid').HIDAsync} handle
   * @param {ReturnType<typeof normalizeNodeHidDescriptor>} info
   */
  constructor(handle, info) {
    this.handle = handle
    this.info = info
    this.closed = false
  }

  async writeOutput(reportId, payload) {
    if (this.closed) throw new Error('HID port is closed')
    const written = await this.handle.write(buildReportBuffer(reportId, payload))
    if (written <= 0) {
      throw new Error('HID write returned 0 bytes')
    }
  }

  async sendFeature(reportId, payload) {
    if (this.closed) throw new Error('HID port is closed')
    await this.handle.sendFeatureReport(buildReportBuffer(reportId, payload))
  }

  async readInput(timeoutMs) {
    if (this.closed) return null
    const buf = await this.handle.read(Math.max(1, Math.round(timeoutMs)))
    if (!buf || buf.length === 0) return null
    if (buf.length === 65 && buf[0] === 0x00) {
      return new Uint8Array(buf.buffer, buf.byteOffset + 1, 64)
    }
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
  }

  async close() {
    if (this.closed) return
    this.closed = true
    await this.handle.close()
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
  for (const dev of list) {
    if (!dev.path) continue
    const descriptor = normalizeNodeHidDescriptor(dev)
    const pathKey = dev.path
    out.push({
      key: `node-hid:${pathKey}`,
      descriptor,
      async open() {
        const handle = OPEN_OPTIONS
          ? await hid.HIDAsync.open(pathKey, OPEN_OPTIONS)
          : await hid.HIDAsync.open(pathKey)
        return new NodeHidPort(handle, descriptor)
      },
    })
  }
  return out
}
