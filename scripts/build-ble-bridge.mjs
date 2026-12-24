#!/usr/bin/env node
/**
 * Build the macOS CoreBluetooth helper used by src/host/ble-port.js.
 * The checked-in binary is what makes the local plugin work without a native
 * Node addon; run this after editing native/macos/dsh-aura-ble-bridge.m.
 */
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

if (process.platform !== 'darwin') {
  console.error('The BLE bridge is macOS-only (CoreBluetooth).')
  process.exit(1)
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = path.join(root, 'native/macos/dsh-aura-ble-bridge.m')
const output = path.join(root, 'native/macos/dsh-aura-ble-bridge')
const result = spawnSync('clang', [
  '-fobjc-arc',
  '-O2',
  '-arch', 'arm64',
  '-arch', 'x86_64',
  '-framework', 'Foundation',
  '-framework', 'CoreBluetooth',
  '-o', output,
  source,
], { stdio: 'inherit' })

if (result.error) {
  console.error(`Could not run clang: ${result.error.message}`)
  process.exit(1)
}
process.exit(result.status ?? 1)
