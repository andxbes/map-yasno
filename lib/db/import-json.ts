// @ts-nocheck
#!/usr/bin/env node
/**
 * One-shot import: checkpoint / dtek-dnem.json → SQLite (if DB empty or --force).
 */
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { loadEnvFile } from '../env'
import { DATA_DIR, ENV_LOCAL_PATH, ROOT, resolveSqlitePath } from '../paths'
import { dbExists, getDb, loadStateFromDb, saveStateToDb } from './index'

loadEnvFile(ENV_LOCAL_PATH)

function parseArgs(argv) {
  const out = { force: false }
  for (const raw of argv) {
    if (raw === '--force') out.force = true
  }
  return out
}

function emptyState() {
  return {
    meta: {
      source: 'https://www.dtek-dnem.com.ua/ua/shutdowns',
      startedAt: new Date().toISOString(),
      updatedAt: null,
      scheduleUpdatedAt: null,
      today: null,
    },
    stats: { requests: 0, streetQueries: 0, errors: 0 },
    legend: {},
    schedule: { today: null, updatedAt: null, days: {} },
    streetsByCity: {},
    housesByStreet: {},
    doneStreets: [],
  }
}

function loadJson(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'))
}

function stateFromCheckpoint(raw) {
  const state = emptyState()
  Object.assign(state.meta, raw.meta || {})
  state.stats = raw.stats || state.stats
  state.legend = raw.legend || {}
  state.schedule = raw.schedule?.days
    ? raw.schedule
    : { today: raw.meta?.today || null, updatedAt: raw.meta?.scheduleUpdatedAt || null, days: raw.schedule || {} }
  state.streetsByCity = raw.streetsByCity || {}
  state.housesByStreet = raw.housesByStreet || {}
  state.doneStreets = raw.doneStreets || []
  return state
}

function stateFromExport(raw) {
  const state = emptyState()
  Object.assign(state.meta, raw.meta || {})
  state.stats = raw.stats || state.stats
  state.legend = raw.legend || {}
  state.schedule = raw.schedule || state.schedule
  state.streetsByCity = {}
  state.housesByStreet = {}
  state.doneStreets = []
  for (const row of raw.addresses || []) {
    const key = `${row.city}\n${row.street}`
    if (!state.housesByStreet[key]) state.housesByStreet[key] = []
    state.housesByStreet[key].push({
      house: row.house,
      group: row.group,
      groups: row.groups || [],
      multi: Boolean(row.multi),
      subType: row.subType,
      start: row.start,
      end: row.end,
    })
    if (!state.streetsByCity[row.city]) state.streetsByCity[row.city] = []
    if (!state.streetsByCity[row.city].includes(row.street)) {
      state.streetsByCity[row.city].push(row.street)
    }
  }
  return state
}

function houseCount(state) {
  let n = 0
  for (const list of Object.values(state.housesByStreet || {})) n += list.length
  return n
}

export function importJsonToDb({ force = false } = {}) {
  const dbPath = resolveSqlitePath()
  const already = dbExists(dbPath)
  if (already && !force) {
    const db = getDb(dbPath)
    const state = loadStateFromDb(db)
    if (houseCount(state) > 0 || Object.keys(state.schedule?.days || {}).length) {
      console.log(`sqlite: keep existing ${path.relative(ROOT, dbPath)} (houses=${houseCount(state)})`)
      return { imported: false, dbPath }
    }
  }

  const checkpointPath = path.join(DATA_DIR, 'checkpoint-dtek-dnem.json')
  const exportPath = path.join(DATA_DIR, 'dtek-dnem.json')
  let state = null
  let source = null

  if (existsSync(checkpointPath)) {
    state = stateFromCheckpoint(loadJson(checkpointPath))
    source = checkpointPath
  } else if (existsSync(exportPath)) {
    state = stateFromExport(loadJson(exportPath))
    source = exportPath
  } else {
    throw new Error('no checkpoint-dtek-dnem.json or dtek-dnem.json to import')
  }

  // Prefer export schedule/legend if checkpoint schedule is thinner
  if (existsSync(exportPath) && source === checkpointPath) {
    const exported = loadJson(exportPath)
    if (exported.schedule?.days && Object.keys(exported.schedule.days).length) {
      state.schedule = exported.schedule
      state.legend = exported.legend || state.legend
      state.meta.today = exported.schedule.today || state.meta.today
      state.meta.scheduleUpdatedAt = exported.schedule.updatedAt || state.meta.scheduleUpdatedAt
    }
  }

  const db = getDb(dbPath)
  saveStateToDb(state, db)
  console.log(
    `sqlite: imported ${path.relative(ROOT, source)} → ${path.relative(ROOT, dbPath)} (houses=${houseCount(state)}, today=${state.schedule?.today || '?'})`,
  )
  return { imported: true, dbPath, source }
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('import-json.mjs')) {
  const opts = parseArgs(process.argv.slice(2))
  try {
    importJsonToDb(opts)
  } catch (error) {
    console.error(error)
    process.exit(1)
  }
}
