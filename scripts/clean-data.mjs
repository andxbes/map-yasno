#!/usr/bin/env node
/**
 * Remove obsolete / disposable files under data/.
 *
 * Keeps: checkpoint, dtek-dnem, map.json, places/, osm* caches, schedule-*.
 * Removes: old monolithic map-kamianske.json, group-drift CSVs, *.part leftovers,
 *          empty/tiny broken OSM stubs (optional via --empty-osm).
 *
 * Usage:
 *   npm run clean:data
 *   npm run clean:data -- --empty-osm
 *   npm run clean:data -- --dry-run
 */

import { readdir, stat, unlink } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DATA = path.join(ROOT, 'data')

const args = new Set(process.argv.slice(2))
const dryRun = args.has('--dry-run')
const emptyOsm = args.has('--empty-osm')

const KEEP_EXACT = new Set([
  'checkpoint-dtek-dnem.json',
  'dtek-dnem.json',
  'map.json',
  'schedule-meta.json',
  'schedule-fetch.json',
])

async function listFiles(dir) {
  try {
    return await readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
}

async function remove(full, reason) {
  const rel = path.relative(ROOT, full)
  if (dryRun) {
    console.log(`dry-run: ${rel} (${reason})`)
    return
  }
  await unlink(full)
  console.log(`removed ${rel} (${reason})`)
}

async function main() {
  const entries = await listFiles(DATA)
  if (!entries.length) {
    console.log('data/: nothing to clean (missing or empty)')
    return
  }

  let removed = 0
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const name = entry.name
    const full = path.join(DATA, name)

    if (KEEP_EXACT.has(name)) continue
    if (name.startsWith('osm-') && name.endsWith('.json')) {
      if (emptyOsm) {
        const info = await stat(full)
        // Failed Overpass soft-fail wrote "{}" / "[]" / tiny stubs (~15B).
        if (info.size <= 32) {
          await remove(full, 'empty osm stub')
          removed += 1
        }
      }
      continue
    }

    if (name === 'map-kamianske.json') {
      await remove(full, 'legacy monolithic map')
      removed += 1
      continue
    }

    if (/^group-drift-.*\.csv$/i.test(name) || name === 'group-drift-latest.csv') {
      await remove(full, 'group-drift csv')
      removed += 1
      continue
    }

    if (name.endsWith('.part')) {
      await remove(full, 'atomic write leftover')
      removed += 1
      continue
    }

    if (/^map-.*\.json$/i.test(name) && name !== 'map.json') {
      await remove(full, 'legacy map export')
      removed += 1
    }
  }

  // Leftover .part inside places/
  const placeDir = path.join(DATA, 'places')
  for (const entry of await listFiles(placeDir)) {
    if (!entry.isFile()) continue
    if (!entry.name.endsWith('.part')) continue
    await remove(path.join(placeDir, entry.name), 'places .part leftover')
    removed += 1
  }

  console.log(
    dryRun
      ? `clean:data dry-run done (${removed} would remove)`
      : `clean:data done (${removed} removed)`,
  )
  if (!emptyOsm) {
    console.log('tip: npm run clean:data -- --empty-osm  # also drop tiny failed OSM stubs')
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
