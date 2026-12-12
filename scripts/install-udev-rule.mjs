#!/usr/bin/env node
/**
 * Print — or install — the Linux udev rule that lets dsh-aura open supported
 * keyboards' HID++ vendor collection as the invoking user.
 *
 * Default (`npm run udev`) prints the rule and a copy-paste installer; nothing
 * is written and no privileges are requested.
 *
 * `npm run udev -- --install` writes `/etc/udev/rules.d/70-dsh-aura.rules`
 * through `sudo install` (sudo prompts in the current terminal), reloads udev,
 * and retriggers the hidraw nodes.  A Host plugin cannot elevate itself, so
 * this is the one-command path for users who prefer not to hand-copy a rule.
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  LINUX_UDEV_GROUP,
  LINUX_UDEV_RULE_PATH,
  buildUdevInstallScript,
  buildUdevRuleLines,
  createDefaultDriverRegistry,
  isPermissionDeniedError,
} from '../src/core/index.js'
import { discoverNodeHidPorts } from '../src/host/node-hid-port.js'

function hex4(n) {
  return '0x' + (n >>> 0).toString(16).toUpperCase().padStart(4, '0')
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** Best-effort group probe: a missing group would make the rule a no-op. */
function groupExists(name) {
  const res = spawnSync('getent', ['group', name])
  if (res.error) return true // cannot check; do not warn
  return res.status === 0
}

function runSudo(args) {
  const res = spawnSync('sudo', args, { stdio: 'inherit' })
  if (res.error) {
    console.error(`Could not run sudo ${args.join(' ')}: ${res.error.message}`)
    process.exitCode = 1
    return false
  }
  if (res.status !== 0) {
    console.error(`sudo ${args.join(' ')} failed with exit code ${res.status}.`)
    process.exitCode = res.status ?? 1
    return false
  }
  return true
}

async function reloadUdev() {
  if (!runSudo(['udevadm', 'control', '--reload-rules'])) return false
  if (!runSudo(['udevadm', 'trigger', '--subsystem-match=hidraw', '--action=change'])) return false
  // Best effort: wait for the "change" events to be processed before verifying.
  runSudo(['udevadm', 'settle', '--timeout=5'])
  return true
}

/**
 * Prove the invoking user can open every supported vendor collection.  Opening
 * and immediately closing is safe: the plugin's own handle (if any) coexists on
 * Linux hidraw, and a failure only counts when it is a permission denial.
 */
async function verifyAccess(registry) {
  const ports = await discoverNodeHidPorts()
  const results = []
  for (const port of ports) {
    if (!registry.resolveDriver(port.descriptor)) continue
    try {
      const opened = await port.open()
      await opened.close()
      results.push({ port, ok: true })
    } catch (error) {
      results.push({
        port,
        ok: false,
        permission: isPermissionDeniedError(error),
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }
  for (const result of results) {
    const name = result.port.descriptor.productName || 'device'
    if (result.ok) console.log(`  [OK] ${name} opens as this user`)
    else if (result.permission) console.log(`  [FAIL] ${name}: permission denied`)
    else console.log(`  [WARN] ${name}: ${result.message}`)
  }
  return results.length > 0 && results.every(result => result.ok || !result.permission)
}

async function main() {
  if (process.platform !== 'linux') {
    console.error('This helper installs a Linux udev rule; run it on the Linux Host.')
    process.exitCode = 2
    return
  }
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    console.warn('warning: running as root. The access check below then tests root, not your desktop user; prefer running this as your normal user.')
  }
  if (!groupExists(LINUX_UDEV_GROUP)) {
    console.warn(
      `warning: group "${LINUX_UDEV_GROUP}" does not exist here, so GROUP="${LINUX_UDEV_GROUP}" will not grant access. `
      + 'Replace it with a group your user belongs to, or use a local graphical session so TAG+="uaccess" applies.',
    )
  }
  const install = process.argv.slice(2).includes('--install')
  const registry = createDefaultDriverRegistry()
  const ports = await discoverNodeHidPorts()
  const descriptors = []
  const seen = new Set()
  for (const port of ports) {
    if (!registry.resolveDriver(port.descriptor)) continue
    const descriptor = port.descriptor
    const key = `${descriptor.vendorId}:${descriptor.productId}:${descriptor.interfaceNumber}`
    if (seen.has(key)) continue
    seen.add(key)
    descriptors.push(descriptor)
    console.log(
      `supported: ${descriptor.productName || 'HID device'} `
      + `(${hex4(descriptor.vendorId)}:${hex4(descriptor.productId)}, iface ${descriptor.interfaceNumber})`,
    )
  }

  if (descriptors.length === 0) {
    console.log('No supported lighting device detected. Plug the keyboard in, then retry.')
    process.exitCode = 1
    return
  }

  const lines = buildUdevRuleLines(descriptors)
  if (lines.length === 0) {
    console.log('No udev rule needed for the detected descriptors (missing vendor/product ids).')
    return
  }

  if (!install) {
    console.log(`\nRule for ${LINUX_UDEV_RULE_PATH} (group ${LINUX_UDEV_GROUP}):\n`)
    for (const line of lines) console.log(`  ${line}`)
    console.log(`\nInstall with:\n\n${buildUdevInstallScript(descriptors)}\n`)
    console.log('Or re-run this script with --install: npm run udev -- --install')
    return
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-aura-udev-'))
  const tmpFile = path.join(tmpDir, '70-dsh-aura.rules')
  fs.writeFileSync(tmpFile, lines.join('\n') + '\n', 'utf8')
  try {
    if (!runSudo(['install', '-m', '0644', '-o', 'root', '-g', 'root', tmpFile, LINUX_UDEV_RULE_PATH])) return
    if (!(await reloadUdev())) return
    let ok = await verifyAccess(registry)
    if (!ok) {
      // udevd occasionally evaluates the first "change" trigger after a new
      // rules file with the previous rule set; one retry clears that window.
      console.log('\nRule installed, but the hidraw nodes did not pick it up on the first trigger; retrying...')
      await sleep(300)
      if (!(await reloadUdev())) return
      await sleep(300)
      ok = await verifyAccess(registry)
    }
    if (!ok) {
      console.error('\nCould not verify hidraw access. If `ls -l /dev/hidraw*` still shows root:root, run:')
      console.error('  sudo udevadm control --reload-rules && sudo udevadm trigger --subsystem-match=hidraw --action=change')
      process.exitCode = 1
      return
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
  console.log(`\nInstalled ${LINUX_UDEV_RULE_PATH} and verified hidraw access.`)
  console.log('Re-run "rescan" in Settings → Ambient aura, or call the aura_control tool with action=rescan.')
}

main().catch((error) => {
  console.error('udev helper failed:', error)
  process.exitCode = 1
})
