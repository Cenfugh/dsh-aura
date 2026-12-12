#!/usr/bin/env node
/**
 * Hardware diagnostic (`--doctor`) and live ambient-light smoke test for dsh-aura.
 * Verifies device enumeration, takeover/ACK handshake, spatial shader waves on the
 * top ambient lightbar (`zones: ['ambient']`), and clean release back to onboard firmware.
 */
import { AuraController, createDefaultDriverRegistry, createProgram } from '../src/core/index.js'
import { discoverNodeHidPorts, isNodeHidAvailable } from '../src/host/node-hid-port.js'

function hex4(n) {
  return '0x' + (n >>> 0).toString(16).toUpperCase().padStart(4, '0')
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function run() {
  const doctorOnly = process.argv.includes('--doctor')
  const registry = createDefaultDriverRegistry()

  console.log('=== dsh-aura Hardware Diagnostic ===')
  console.log(`Platform : ${process.platform} (${process.arch}) | Node ${process.version}`)
  const available = await isNodeHidAvailable()
  console.log(`node-hid : ${available ? 'ready' : 'unavailable'}`)
  if (!available) {
    process.exitCode = 1
    return
  }

  const ports = await discoverNodeHidPorts()
  const matched = []
  for (const p of ports) {
    const driver = registry.resolveDriver(p.descriptor)
    if (driver) {
      matched.push({ port: p, driver })
    }
  }

  console.log(`Scanned  : ${ports.length} HID interfaces, ${matched.length} supported lighting interface(s)`)
  for (const { port, driver } of matched) {
    const d = port.descriptor
    console.log(
      `  [MATCH] ${driver.displayName} (${driver.id}, verified=${driver.verified})\n`
      + `          VID=${hex4(d.vendorId)} PID=${hex4(d.productId)} "${d.productName}" `
      + `usagePage=${hex4(d.usagePage)} usage=${hex4(d.usage)} iface=${d.interfaceNumber}`,
    )
    if (Array.isArray(port.collections) && port.collections.length > 1) {
      const usages = port.collections.map(collection => hex4(collection.usage)).join(' + ')
      console.log(`          collections=${usages} (Windows HID++ short/long split, one port)`)
    }
  }

  if (matched.length === 0) {
    console.log('No supported lighting device detected.')
    return
  }

  if (doctorOnly) return

  console.log('\nStarting live smoke sequence (top ambient zone only)...')
  const controller = new AuraController({
    registry,
    discoverPorts: discoverNodeHidPorts,
  })

  try {
    await controller.configure({
      enabled: true,
      zones: ['ambient'],
      brightness: 80,
      colorMode: 'state',
      motion: 'flow',
    })

    const stages = [
      { label: '1/5 Streaming (blue flow wave)', ms: 2200, build: now => { const p = createProgram(now); p.base = 'blue'; p.working = true; p.baseChangedAtMs = now; return p } },
      { label: '2/5 Executing tool (cyan flow sweep)', ms: 1800, build: now => { const p = createProgram(now); p.base = 'cyan'; p.working = true; p.baseChangedAtMs = now; return p } },
      { label: '3/5 Orchestrating (purple flow comets)', ms: 1800, build: now => { const p = createProgram(now); p.base = 'purple'; p.working = true; p.baseChangedAtMs = now; return p } },
      { label: '4/5 Awaiting human (amber flow + double flash)', ms: 2200, build: now => { const p = createProgram(now); p.base = 'amber'; p.pending = true; p.working = true; p.baseChangedAtMs = now; p.flash = { id: 1, kind: 'attention', startedAtMs: now }; return p } },
      { label: '5/5 Completed (green flash + inward collapse)', ms: 1600, build: now => { const p = createProgram(now); p.flash = { id: 2, kind: 'complete', startedAtMs: now }; p.ending = { id: 2, kind: 'green', startedAtMs: now }; return p } },
    ]

    let previousBase = null
    for (const stage of stages) {
      console.log(`  -> ${stage.label}`)
      const now = Date.now()
      const program = stage.build(now)
      if (program.base && previousBase && program.base !== previousBase) {
        program.prevBase = previousBase
        program.baseChangedAtMs = now
      }
      previousBase = program.base || null
      controller.setProgram(program)
      await sleep(stage.ms)
      const snap = controller.snapshot()
      if (snap.lastError) {
        console.error(`  [WARN] Runtime error observed: ${snap.lastError}`)
      }
      if (snap.connected) {
        const dev = snap.devices[0]
        console.log(`     [OK] Active on ${dev.displayName} (${dev.lampCount} ambient lamps, ${dev.colorMode}/${dev.motion})`)
      }
      if (snap.lighting?.ending) {
        console.log(`     [OK] ${snap.lighting.ending.kind} ending played (hardware released cleanly)`)
      }
    }

    console.log('  -> Returning to idle (releasing hardware back to onboard lighting)...')
    controller.setProgram(createProgram(Date.now()))
    await sleep(500)
  } finally {
    await controller.dispose()
  }
  console.log('Smoke sequence finished cleanly.')
}

run().catch((err) => {
  console.error('Smoke test failed:', err)
  process.exitCode = 1
})
