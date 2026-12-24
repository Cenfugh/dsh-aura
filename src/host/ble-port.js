/**
 * macOS Bluetooth transport for the MelGeek MADE90.
 *
 * The DSH Host is an Electron Node process without a BLE API.  A tiny local
 * CoreBluetooth helper (native/macos/dsh-aura-ble-bridge) is spawned once and
 * exchanges newline-delimited JSON with this module.  The helper only connects
 * to a keyboard that is already exposed by the system Bluetooth HID link, and
 * speaks the existing MelGeek MG protocol (service 0x3854, write 0x3855,
 * notify 0x3856).
 *
 * The BLE port intentionally exposes the same writeOutput / readInput / close
 * surface as NodeHidPort so AuraController and the MelGeek driver stay as-is.
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

const DEFAULT_BRIDGE_PATH = fileURLToPath(
  new URL('../../native/macos/dsh-aura-ble-bridge', import.meta.url),
)
const INBOX_LIMIT = 32
const STDERR_TAIL_LIMIT = 2000
const REQUEST_TIMEOUT_MS = 3000
const CONNECT_TIMEOUT_MS = 13000

function defaultBridgePath() {
  if (process.env.DSH_AURA_BLE_BRIDGE) return process.env.DSH_AURA_BLE_BRIDGE
  return DEFAULT_BRIDGE_PATH
}

function bleDescriptor(device) {
  return {
    vendorId: 0x3854,
    productId: 0x010e,
    productName: device.name || 'MADE90 PW-BT1',
    usagePage: 0xff60,
    usage: 0x61,
    interfaceNumber: -1,
    transport: 'ble',
    bleId: device.id,
  }
}

export class BlePort {
  constructor(client, device) {
    this.client = client
    this.device = device
    this.info = bleDescriptor(device)
    this.closed = false
    this.inbox = []
    this.readWaiters = new Set()
  }

  _pushReport(bytes) {
    if (this.closed) return
    if (this.inbox.length >= INBOX_LIMIT) this.inbox.shift()
    this.inbox.push(bytes)
    for (const waiter of this.readWaiters) {
      if (this.inbox.length === 0) break
      const report = this.inbox.shift()
      this.readWaiters.delete(waiter)
      clearTimeout(waiter.timer)
      waiter.resolve(report)
    }
  }

  async writeOutput(reportId, payload) {
    if (this.closed) throw new Error('BLE port is closed')
    if (reportId !== 0) throw new Error(`BLE port does not support report id ${reportId}`)
    const bytes = Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength)
    // Colour chunks (0x86) are high-volume and the firmware acknowledges the
    // final chunk of a frame (not every packet).  Use unacknowledged GATT
    // writes for them so a 201-lamp frame does not cost 12 connection
    // intervals; control commands stay acknowledged.
    const isColorChunk = bytes.length > 1 && bytes[1] === 0x86
    await this.client.write(bytes, { withoutResponse: isColorChunk })
  }

  /** BLE notifications use the same MG response framing; currently the
   *  non-wireless driver path does not wait for ACKs, but exposing the queue
   *  keeps the port API complete for diagnostics and future handshakes. */
  async readInput(timeoutMs) {
    if (this.closed) return null
    if (this.inbox.length > 0) return this.inbox.shift() ?? null
    const waitMs = Math.max(1, Math.round(timeoutMs))
    return new Promise((resolve) => {
      const waiter = {
        resolve: (value) => resolve(value),
        timer: setTimeout(() => {
          this.readWaiters.delete(waiter)
          resolve(null)
        }, waitMs),
      }
      this.readWaiters.add(waiter)
    })
  }

  async close() {
    if (this.closed) return
    this.closed = true
    this.inbox.length = 0
    for (const waiter of this.readWaiters) {
      clearTimeout(waiter.timer)
      waiter.resolve(null)
    }
    this.readWaiters.clear()
    this.client.forgetPort(this)
  }
}

/**
 * One long-lived CoreBluetooth helper per DSH Host plugin instance.  The
 * helper keeps the system HID connection intact; closing a logical BlePort
 * only stops accepting writes from that port.
 */
export class BleBridgeClient {
  constructor({ bridgePath = defaultBridgePath(), requestTimeoutMs = REQUEST_TIMEOUT_MS } = {}) {
    this.bridgePath = bridgePath
    this.requestTimeoutMs = requestTimeoutMs
    this.child = null
    this.starting = null
    this.nextRequestId = 1
    this.pending = new Map()
    this.buffer = ''
    this.stderrTail = ''
    this.notifications = []
    this.ports = new Set()
    this.lastError = null
    this.lastStatus = null
    this.disposed = false
    this.exited = false
  }

  get available() {
    if (process.platform !== 'darwin') return false
    try {
      fs.accessSync(this.bridgePath, fs.constants.X_OK)
      return true
    } catch {
      return false
    }
  }

  async start() {
    if (this.disposed) throw new Error('BLE bridge is disposed')
    if (this.child) return
    if (this.starting) return this.starting
    if (!this.available) throw new Error('BLE bridge helper is not installed for this platform')

    this.starting = new Promise((resolve, reject) => {
      let child
      try {
        child = spawn(this.bridgePath, [], {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: process.env,
        })
      } catch (error) {
        this.starting = null
        reject(error)
        return
      }
      this.child = child
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', chunk => this._onStdout(chunk))
      child.stderr.on('data', chunk => {
        this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL_LIMIT)
      })
      child.stdin.on('error', () => { /* process exit is handled below */ })
      child.once('spawn', () => {
        this.starting = null
        this.exited = false
        this.lastError = null
        resolve()
      })
      child.on('error', (error) => {
        this.lastError = error instanceof Error ? error.message : String(error)
        if (this.starting) {
          this.starting = null
          reject(error)
        }
      })
      child.once('exit', (code, signal) => {
        if (this.child === child) this.child = null
        this.exited = true
        this.starting = null
        this.buffer = ''
        this.lastError = `BLE bridge exited (${signal || (code ?? 'unknown')})`
        for (const { reject: rejectRequest, timer } of this.pending.values()) {
          clearTimeout(timer)
          rejectRequest(new Error(this.lastError))
        }
        this.pending.clear()
      })
    })
    return this.starting
  }

  _onStdout(chunk) {
    this.buffer += chunk
    while (true) {
      const newline = this.buffer.indexOf('\n')
      if (newline < 0) break
      const line = this.buffer.slice(0, newline).trim()
      this.buffer = this.buffer.slice(newline + 1)
      if (!line) continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        this.lastError = `BLE bridge sent invalid JSON: ${line.slice(0, 200)}`
        continue
      }
      this._onMessage(message)
    }
  }

  _onMessage(message) {
    if (typeof message.id === 'number') {
      const pending = this.pending.get(message.id)
      if (!pending) return
      this.pending.delete(message.id)
      clearTimeout(pending.timer)
      if (message.ok) pending.resolve(message)
      else pending.reject(new Error(message.error || 'BLE bridge request failed'))
      return
    }
    if (message.event === 'notification' && typeof message.hex === 'string') {
      const bytes = Buffer.from(message.hex, 'hex')
      if (this.notifications.length >= INBOX_LIMIT) this.notifications.shift()
      this.notifications.push(bytes)
      for (const port of this.ports) port._pushReport(bytes)
      return
    }
    if (message.event === 'state') {
      this.lastStatus = { ...(this.lastStatus || {}), state: message.state }
      return
    }
    if (message.event === 'connectError' || message.event === 'disconnected') {
      this.lastError = message.error || message.event
      return
    }
    if (message.event === 'hello') return
    if (message.event === 'device') {
      this.lastStatus = { ...(this.lastStatus || {}), device: message.device }
      return
    }
  }

  async request(op, extra = {}, timeoutMs = this.requestTimeoutMs) {
    await this.start()
    if (!this.child || !this.child.stdin.writable) {
      throw new Error(this.lastError || 'BLE bridge is not running')
    }
    const id = this.nextRequestId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`BLE bridge ${op} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      if (typeof timer.unref === 'function') timer.unref()
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.child.stdin.write(`${JSON.stringify({ id, op, ...extra })}\n`)
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error)
      }
    })
  }

  async discoverPorts() {
    if (!this.available) return []
    let status
    try {
      status = await this.request('status')
      // CoreBluetooth reports `unknown` briefly while the central manager is
      // powering on.  Wait it out instead of making the controller's next
      // rescan interval the only place a just-connected keyboard can appear.
      const deadline = Date.now() + 1500
      while ((status.state === 'unknown' || status.state === 'resetting') && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 150))
        status = await this.request('status')
      }
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error)
      return []
    }
    this.lastStatus = status
    if (!status.device || typeof status.device.id !== 'string') return []
    const device = status.device
    const client = this
    return [{
      key: `ble:${device.id}`,
      descriptor: bleDescriptor(device),
      bleDevice: device,
      async open() {
        return client.openPort(device)
      },
    }]
  }

  async openPort(device) {
    const connected = await this.request('connect', {}, CONNECT_TIMEOUT_MS)
    const responseDevice = connected.device && connected.device.id ? connected.device : device
    const port = new BlePort(this, responseDevice)
    this.ports.add(port)
    return port
  }

  forgetPort(port) {
    this.ports.delete(port)
  }

  async write(bytes, { withoutResponse = false } = {}) {
    const result = await this.request('write', {
      hex: Buffer.from(bytes).toString('hex'),
      withoutResponse,
    }, Math.max(this.requestTimeoutMs, 5000))
    if (!result.ok) throw new Error(result.error || 'BLE write failed')
  }

  async dispose() {
    this.disposed = true
    const child = this.child
    this.child = null
    if (child) {
      try { child.stdin.end() } catch { /* already gone */ }
      try { child.kill('SIGTERM') } catch { /* already gone */ }
    }
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer)
      reject(new Error('BLE bridge disposed'))
    }
    this.pending.clear()
    for (const port of this.ports) port.closed = true
    this.ports.clear()
    this.notifications.length = 0
  }
}
