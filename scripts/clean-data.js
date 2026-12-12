#!/usr/bin/env node
/**
 * Wipe generated map/OSM/schedule artifacts under data/ (keeps directory).
 * SQLite path comes from SQLITE_PATH — not deleted here.
 *
 *   npm run clean:data
 *   npm run clean:data -- --dry-run
 */

import { readdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DATA = path.join(ROOT, 'data')
const dryRun = process.argv.includes('--dry-run')

async function main() {
  let entries = []
  try {
    entries = await readdir(DATA, { withFileTypes: true })
  } catch {
    console.log('data/: missing')
    return
  }
  let n = 0
  for (const entry of entries) {
    if (entry.name.endsWith('.db') || entry.name.endsWith('.db-wal') || entry.name.endsWith('.db-shm')) {
      continue
    }
    const full = path.join(DATA, entry.name)
    const rel = path.relative(ROOT, full)
    if (dryRun) {
      console.log(`dry-run: ${rel}`)
    } else {
      await rm(full, { recursive: true, force: true })
      console.log(`removed ${rel}`)
    }
    n += 1
  }
  console.log(dryRun ? `dry-run: ${n} entr(y/ies)` : `cleaned ${n} entr(y/ies) under data/`)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
