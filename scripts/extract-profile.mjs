#!/usr/bin/env node
/**
 * Extract and sanitize a declarative keyboard lighting profile from a local
 * MelGeek Hive lampInfoCache JSON file, stripping hardware-identifying fields
 * (such as chipId / serials) and normalizing coordinates into [0, 1].
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

function defaultHiveCacheDir() {
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
    return path.join(appData, 'MelGeek', 'mghive', 'default', 'lampInfoCache')
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'MelGeek', 'mghive', 'default', 'lampInfoCache')
  }
  return path.join(os.homedir(), '.config', 'MelGeek', 'mghive', 'default', 'lampInfoCache')
}

function round4(value) {
  return Math.round(value * 10000) / 10000
}

export function buildMelgeekProfileFromHiveCache(rawJson, meta) {
  if (!rawJson || !Array.isArray(rawJson.lamps) || rawJson.lamps.length === 0) {
    throw new Error('Invalid lampInfoCache JSON: missing non-empty "lamps" array')
  }

  const sorted = [...rawJson.lamps].sort((a, b) => a.lamp_id - b.lamp_id)
  const byZone = new Map()
  for (const lamp of sorted) {
    const zone = lamp.lamp_purposes === 1 ? 'key' : 'ambient'
    let list = byZone.get(zone)
    if (!list) {
      list = []
      byZone.set(zone, list)
    }
    list.push(lamp)
  }

  // Normalize each zone's horizontal span independently into [0, 1] so edge-to-edge
  // waves fill both the top ambient bar and the key matrix cleanly.
  const bounds = new Map()
  for (const [zone, list] of byZone) {
    let minX = Infinity
    let maxX = -Infinity
    let minY = Infinity
    let maxY = -Infinity
    for (const l of list) {
      if (l.x < minX) minX = l.x
      if (l.x > maxX) maxX = l.x
      if (l.y < minY) minY = l.y
      if (l.y > maxY) maxY = l.y
    }
    bounds.set(zone, { minX, maxX, minY, maxY })
  }

  // Detect distinct Y rows for multi-row ambient lightboxes when Hive stores identical Y
  const ambientList = byZone.get('ambient') || []
  let inferAmbientRows = false
  if (ambientList.length > 1) {
    const b = bounds.get('ambient')
    inferAmbientRows = b.maxY === b.minY
  }

  let ambientRow = 0
  let prevAmbientX = -Infinity
  const ambientRows = []
  if (inferAmbientRows) {
    for (const l of ambientList) {
      if (l.x < prevAmbientX) ambientRow++
      prevAmbientX = l.x
      ambientRows.push(ambientRow)
    }
  }
  const maxAmbientRow = ambientRow > 0 ? ambientRow : 1

  let ambientIdx = 0
  const lamps = sorted.map((l) => {
    const zone = l.lamp_purposes === 1 ? 'key' : 'ambient'
    const b = bounds.get(zone)
    const spanX = b.maxX - b.minX
    const spanY = b.maxY - b.minY
    const u = spanX > 0 ? round4((l.x - b.minX) / spanX) : 0.5
    let v = spanY > 0 ? round4((l.y - b.minY) / spanY) : 0.5
    if (zone === 'ambient' && inferAmbientRows) {
      const row = ambientRows[ambientIdx++]
      v = ambientRow > 0 ? round4(row / maxAmbientRow) : 0.5
    }
    return { id: l.lamp_id, zone, u, v }
  })

  return {
    id: meta.id,
    protocol: 'melgeek-hive',
    displayName: meta.displayName,
    verified: Boolean(meta.verified),
    vendorId: meta.vendorId,
    wirelessProductIds: meta.wirelessProductIds,
    wiredProductIds: meta.wiredProductIds,
    productNameHints: meta.productNameHints,
    lampCount: lamps.length,
    zones: Array.from(byZone.keys()),
    defaultZones: byZone.has('ambient') ? ['ambient'] : ['key'],
    lamps,
  }
}

function parseArgs(argv) {
  const opts = {
    input: '',
    output: '',
    id: 'melgeek-made90',
    name: 'MelGeek MADE90',
    verified: true,
  }
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--input' && argv[i + 1]) opts.input = argv[++i]
    else if (arg === '--output' && argv[i + 1]) opts.output = argv[++i]
    else if (arg === '--id' && argv[i + 1]) opts.id = argv[++i]
    else if (arg === '--name' && argv[i + 1]) opts.name = argv[++i]
    else if (arg === '--unverified') opts.verified = false
  }
  return opts
}

if (import.meta.url.endsWith(process.argv[1]?.replace(/\\/g, '/') || '__none__') || process.argv[1]?.endsWith('extract-profile.mjs')) {
  const opts = parseArgs(process.argv)
  let inputFile = opts.input
  if (!inputFile) {
    const cacheDir = defaultHiveCacheDir()
    if (!fs.existsSync(cacheDir)) {
      console.error(`Hive cache directory not found: ${cacheDir}`)
      process.exit(1)
    }
    const files = fs.readdirSync(cacheDir).filter(f => f.endsWith('.json'))
    if (files.length === 0) {
      console.error(`No .json files found in ${cacheDir}`)
      process.exit(1)
    }
    inputFile = path.join(cacheDir, files[0])
  }

  const rawText = fs.readFileSync(inputFile, 'utf8').replace(/^\uFEFF/, '')
  const rawJson = JSON.parse(rawText)
  const profile = buildMelgeekProfileFromHiveCache(rawJson, {
    id: opts.id,
    displayName: opts.name,
    verified: opts.verified,
    vendorId: 0x3854,
    wirelessProductIds: [0x0303],
    wiredProductIds: [],
    productNameHints: ['MADE90'],
  })

  const outPath = opts.output || path.resolve('src/core/drivers/profiles', `${opts.id}.json`)
  fs.mkdirSync(path.dirname(outPath), { recursive: true })
  fs.writeFileSync(outPath, JSON.stringify(profile, null, 2) + '\n', 'utf8')
  console.log(`Generated sanitized profile (${profile.lampCount} lamps, zones: ${profile.zones.join(', ')}) -> ${outPath}`)
}
