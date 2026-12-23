// @ts-nocheck
// No `server-only` here — dump/build scripts import this via Node strip-types.
import Database from 'better-sqlite3'
import { existsSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { readEnvLocalKey } from '@/lib/env'
import { ROOT, resolveSqlitePath } from '@/lib/paths'
import { dtekCityMatchesQuery } from '@/lib/ua-search'
import { applySchema } from './schema'

/** @type {import('better-sqlite3').Database | null} */
let cached = null
let cachedPath = null

/**
 * Absolute path to the native addon.
 * better-sqlite3 has no prebuild for linux-arm (32-bit); Next's require-hook can
 * also break relative `build/Release/*.node` resolution — pass an absolute path.
 * (Avoid createRequire(dynamic) — webpack warns / can break the server bundle.)
 */
function resolveNativeBinding() {
  const candidates = [
    path.join(ROOT, 'node_modules/better-sqlite3/build/Release/better_sqlite3.node'),
    path.join(ROOT, 'node_modules/better-sqlite3/build/Debug/better_sqlite3.node'),
  ]
  for (const file of candidates) {
    if (existsSync(file)) return file
  }
  return undefined
}

export function getDb(dbPath = resolveSqlitePath()) {
  if (cached && cachedPath === dbPath) return cached
  if (cached) {
    try {
      cached.close()
    } catch {
      // ignore
    }
  }
  mkdirSync(path.dirname(dbPath), { recursive: true })
  const nativeBinding = resolveNativeBinding()
  const db = nativeBinding ? new Database(dbPath, { nativeBinding }) : new Database(dbPath)
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  db.pragma('busy_timeout = 5000')
  applySchema(db)
  cached = db
  cachedPath = dbPath
  return db
}

export function closeDb() {
  if (!cached) return
  try {
    cached.close()
  } catch {
    // ignore
  }
  cached = null
  cachedPath = null
}

export function dbExists(dbPath = resolveSqlitePath()) {
  return existsSync(dbPath)
}

export function getMeta(db, key, fallback = null) {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key)
  return row ? row.value : fallback
}

export function setMeta(db, key, value) {
  db.prepare(
    `INSERT INTO meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(key, value == null ? '' : String(value))
}

export function getMetaJson(db, key, fallback = null) {
  const raw = getMeta(db, key)
  if (raw == null || raw === '') return fallback
  try {
    return JSON.parse(raw)
  } catch {
    return fallback
  }
}

export function setMetaJson(db, key, value) {
  setMeta(db, key, JSON.stringify(value))
}

const DTEK_COOKIE_META = 'dtekCookie'

/**
 * DTEK Imperva/Yii cookie header — source of truth is SQLite meta.
 * One-time migrate from legacy `.env.local` / process.env if DB empty.
 */
export function getDtekCookie(db = getDb()) {
  const existing = String(getMeta(db, DTEK_COOKIE_META) || '').trim()
  if (existing) return existing
  const fromFile = String(readEnvLocalKey('DTEK_COOKIE') || '').trim()
  const fromEnv = String(process.env.DTEK_COOKIE || '').trim()
  const legacy = fromFile || fromEnv
  if (legacy) {
    setDtekCookie(legacy, db)
    return legacy
  }
  return ''
}

export function setDtekCookie(header, db = getDb()) {
  const value = String(header || '').trim()
  setMeta(db, DTEK_COOKIE_META, value)
  setMeta(db, 'dtekCookieUpdatedAt', value ? new Date().toISOString() : '')
  return value
}

export function getDtekCookieInfo(db = getDb()) {
  const cookie = getDtekCookie(db)
  return {
    hasCookie: Boolean(cookie),
    length: cookie.length,
    updatedAt: getMeta(db, 'dtekCookieUpdatedAt') || null,
    store: 'sqlite',
  }
}

/** Load dump-compatible in-memory state from SQLite. */
export function loadStateFromDb(db = getDb()) {
  const meta = {
    source: getMeta(db, 'source') || 'https://www.dtek-dnem.com.ua/ua/shutdowns',
    startedAt: getMeta(db, 'startedAt') || new Date().toISOString(),
    updatedAt: getMeta(db, 'updatedAt') || null,
    scheduleUpdatedAt: getMeta(db, 'scheduleUpdatedAt') || null,
    today: getMeta(db, 'today') || null,
  }
  const stats = getMetaJson(db, 'stats', { requests: 0, streetQueries: 0, errors: 0 })
  const legend = getMetaJson(db, 'legend', {})
  const fetchStatus = getMetaJson(db, 'fetchStatus', null)

  /** @type {Record<string, string[]>} */
  const streetsByCity = {}
  for (const row of db.prepare('SELECT city, street FROM streets_by_city ORDER BY city, street').all()) {
    if (!streetsByCity[row.city]) streetsByCity[row.city] = []
    streetsByCity[row.city].push(row.street)
  }

  /** @type {Record<string, object[]>} */
  const housesByStreet = {}
  for (const row of db
    .prepare(
      `SELECT city, street, house, group_id, groups_json, multi, sub_type, start_text, end_text
       FROM houses`,
    )
    .all()) {
    const key = `${row.city}\n${row.street}`
    if (!housesByStreet[key]) housesByStreet[key] = []
    let groups = []
    try {
      groups = JSON.parse(row.groups_json || '[]')
    } catch {
      groups = []
    }
    housesByStreet[key].push({
      house: row.house,
      group: row.group_id,
      groups,
      multi: Boolean(row.multi),
      subType: row.sub_type,
      start: row.start_text,
      end: row.end_text,
    })
  }

  const doneStreets = db
    .prepare('SELECT city, street FROM done_streets')
    .all()
    .map((row) => `${row.city}\n${row.street}`)

  /** @type {Record<string, Record<string, { hours: object, slots: object[] }>>} */
  const days = {}
  for (const row of db.prepare('SELECT date, group_id, hours_json FROM schedule_hours').all()) {
    if (!days[row.date]) days[row.date] = {}
    let hours = {}
    try {
      hours = JSON.parse(row.hours_json || '{}')
    } catch {
      hours = {}
    }
    days[row.date][row.group_id] = { hours, slots: [] }
  }
  for (const row of db
    .prepare(
      `SELECT date, group_id, start_min, end_min, status
       FROM schedule_slots ORDER BY date, group_id, start_min`,
    )
    .all()) {
    if (!days[row.date]) days[row.date] = {}
    if (!days[row.date][row.group_id]) {
      days[row.date][row.group_id] = { hours: {}, slots: [] }
    }
    days[row.date][row.group_id].slots.push({
      start: row.start_min,
      end: row.end_min,
      status: row.status,
    })
  }

  const schedule = {
    today: meta.today,
    updatedAt: meta.scheduleUpdatedAt,
    days,
  }

  return {
    meta,
    stats,
    legend,
    schedule,
    streetsByCity,
    housesByStreet,
    doneStreets,
    fetchStatus,
  }
}

/** Persist dump-compatible state into SQLite (full replace of mutable tables). */
export function saveStateToDb(state, db = getDb()) {
  const tx = db.transaction(() => {
    setMeta(db, 'source', state.meta?.source || '')
    setMeta(db, 'startedAt', state.meta?.startedAt || '')
    setMeta(db, 'updatedAt', state.meta?.updatedAt || '')
    setMeta(db, 'scheduleUpdatedAt', state.schedule?.updatedAt || state.meta?.scheduleUpdatedAt || '')
    setMeta(db, 'today', state.schedule?.today || state.meta?.today || '')
    setMetaJson(db, 'stats', state.stats || { requests: 0, streetQueries: 0, errors: 0 })
    setMetaJson(db, 'legend', state.legend || {})
    if (state.fetchStatus) setMetaJson(db, 'fetchStatus', state.fetchStatus)

    db.prepare('DELETE FROM streets_by_city').run()
    const insertStreet = db.prepare(
      'INSERT INTO streets_by_city (city, street) VALUES (?, ?)',
    )
    for (const [city, streets] of Object.entries(state.streetsByCity || {})) {
      for (const street of streets || []) insertStreet.run(city, street)
    }

    db.prepare('DELETE FROM houses').run()
    const insertHouse = db.prepare(
      `INSERT INTO houses
        (city, street, house, group_id, groups_json, multi, sub_type, start_text, end_text)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    for (const [key, rows] of Object.entries(state.housesByStreet || {})) {
      const [city, street] = key.split('\n')
      for (const row of rows || []) {
        insertHouse.run(
          city,
          street,
          String(row.house),
          row.group ?? null,
          JSON.stringify(row.groups || []),
          row.multi ? 1 : 0,
          row.subType ?? null,
          row.start ?? null,
          row.end ?? null,
        )
      }
    }

    db.prepare('DELETE FROM done_streets').run()
    const insertDone = db.prepare('INSERT INTO done_streets (city, street) VALUES (?, ?)')
    for (const key of state.doneStreets || []) {
      const [city, street] = key.split('\n')
      insertDone.run(city, street || '')
    }

    db.prepare('DELETE FROM schedule_hours').run()
    db.prepare('DELETE FROM schedule_slots').run()
    const insertHours = db.prepare(
      'INSERT INTO schedule_hours (date, group_id, hours_json) VALUES (?, ?, ?)',
    )
    const insertSlot = db.prepare(
      `INSERT INTO schedule_slots (date, group_id, start_min, end_min, status)
       VALUES (?, ?, ?, ?, ?)`,
    )
    const days = state.schedule?.days || {}
    for (const [date, byGroup] of Object.entries(days)) {
      for (const [groupId, pack] of Object.entries(byGroup || {})) {
        insertHours.run(date, groupId, JSON.stringify(pack.hours || {}))
        for (const slot of pack.slots || []) {
          insertSlot.run(date, groupId, slot.start, slot.end, slot.status)
        }
      }
    }
  })
  tx()
}

function parseRevision(raw) {
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

export function getHousesRevision(db = getDb()) {
  return parseRevision(getMeta(db, 'housesRevision'))
}

export function bumpHousesRevision(db = getDb()) {
  const next = getHousesRevision(db) + 1
  setMeta(db, 'housesRevision', String(next))
  return next
}

/** Revision captured when the current map files were built. Missing → 0. */
export function getMapHousesRevision(db = getDb()) {
  const raw = getMeta(db, 'mapHousesRevision')
  if (raw == null || raw === '') return 0
  return parseRevision(raw)
}

export function setMapHousesRevision(revision, db = getDb()) {
  setMeta(db, 'mapHousesRevision', String(parseRevision(revision)))
}

export function housesMapIsDirty(db = getDb()) {
  return getHousesRevision(db) !== getMapHousesRevision(db)
}

/** houses/schedule dumps rewrite the whole houses table from a snapshot. */
export function hasRunningHouseRewriteJob(db = getDb()) {
  const row = db
    .prepare(
      `SELECT 1 AS ok FROM job_runs
       WHERE status = 'running' AND finished_at IS NULL
         AND kind IN ('houses', 'schedule')
       LIMIT 1`,
    )
    .get()
  return Boolean(row)
}

function parseGroupsJson(raw) {
  try {
    const parsed = JSON.parse(raw || '[]')
    return Array.isArray(parsed) ? parsed.map(String).filter(Boolean) : []
  } catch {
    return []
  }
}

function groupsKey(groups) {
  return [...new Set((groups || []).map(String).filter(Boolean))].sort().join('|')
}

export function listHousesForCities(cities, db = getDb()) {
  const names = [...new Set((cities || []).map((name) => String(name || '').trim()).filter(Boolean))]
  if (!names.length) return []
  const placeholders = names.map(() => '?').join(', ')
  return db
    .prepare(
      `SELECT city, street, house, groups_json
       FROM houses
       WHERE city IN (${placeholders})
       ORDER BY city, street, house`,
    )
    .all(...names)
    .map((row) => ({
      city: row.city,
      street: row.street,
      house: row.house,
      groups: parseGroupsJson(row.groups_json),
    }))
}

/**
 * Apply live getHomeNum groups for one DTEK street.
 * Empty live groups do not wipe a known membership. Houses missing from the
 * answer are left as-is. Inserts new house numbers.
 * @returns {number} rows inserted or whose group set changed
 */
export function applyLiveStreetHouseGroups(city, street, houses, db = getDb()) {
  const cityName = String(city || '').trim()
  const streetName = String(street || '').trim()
  if (!cityName || !streetName) return 0
  const rows = Array.isArray(houses)
    ? houses
    : houses && typeof houses === 'object'
      ? Object.values(houses)
      : []
  if (!rows.length) return 0

  const select = db.prepare(
    `SELECT groups_json FROM houses WHERE city = ? AND street = ? AND house = ?`,
  )
  const insert = db.prepare(
    `INSERT INTO houses
      (city, street, house, group_id, groups_json, multi, sub_type, start_text, end_text)
     VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL)`,
  )
  const update = db.prepare(
    `UPDATE houses SET group_id = ?, groups_json = ?, multi = ?
     WHERE city = ? AND street = ? AND house = ?`,
  )

  let changed = 0
  for (const row of rows) {
    const house = String(row?.house ?? '').trim()
    if (!house) continue
    const groups = Array.isArray(row?.groups) ? row.groups.map(String).filter(Boolean) : []
    const existing = select.get(cityName, streetName, house)
    if (!existing) {
      insert.run(
        cityName,
        streetName,
        house,
        groups[0] ?? null,
        JSON.stringify(groups),
        groups.length > 1 ? 1 : 0,
      )
      changed += 1
      continue
    }
    const prev = parseGroupsJson(existing.groups_json)
    if (!groups.length && prev.length) continue
    if (groupsKey(prev) === groupsKey(groups)) continue
    update.run(
      groups[0] ?? null,
      JSON.stringify(groups),
      groups.length > 1 ? 1 : 0,
      cityName,
      streetName,
      house,
    )
    changed += 1
  }
  return changed
}

/**
 * Apply live groups for every queried DTEK street alias.
 * Skips writes while a houses/schedule dump is rewriting `houses`.
 */
export function applyLiveStreetAliases(city, aliasHouses, db = getDb()) {
  if (hasRunningHouseRewriteJob(db)) return { skipped: true, changed: 0 }
  const streets = aliasHouses && typeof aliasHouses === 'object' ? aliasHouses : {}
  let changed = 0
  const tx = db.transaction(() => {
    for (const [street, houses] of Object.entries(streets)) {
      changed += applyLiveStreetHouseGroups(city, street, houses, db)
    }
    if (changed) bumpHousesRevision(db)
  })
  tx()
  return { skipped: false, changed }
}

export function listAddresses(db = getDb()) {
  return db
    .prepare(
      `SELECT city, street, house, group_id AS "group", groups_json, multi, sub_type AS subType,
              start_text AS start, end_text AS end
       FROM houses`,
    )
    .all()
    .map((row) => {
      let groups = []
      try {
        groups = JSON.parse(row.groups_json || '[]')
      } catch {
        groups = []
      }
      return {
        city: row.city,
        street: row.street,
        house: row.house,
        group: row.group,
        groups,
        multi: Boolean(row.multi),
        subType: row.subType,
        start: row.start,
        end: row.end,
      }
    })
}

export function getScheduleBundle(db = getDb()) {
  const today = getMeta(db, 'today')
  const updatedAt = getMeta(db, 'scheduleUpdatedAt')
  const legend = getMetaJson(db, 'legend', {})
  const dates = db
    .prepare('SELECT DISTINCT date FROM schedule_slots ORDER BY date')
    .all()
    .map((row) => row.date)

  /** @type {Record<string, Record<string, { slots: object[] }>>} */
  const days = {}
  for (const row of db
    .prepare(
      `SELECT date, group_id, start_min, end_min, status
       FROM schedule_slots ORDER BY date, group_id, start_min`,
    )
    .all()) {
    if (!days[row.date]) days[row.date] = {}
    if (!days[row.date][row.group_id]) days[row.date][row.group_id] = { slots: [] }
    days[row.date][row.group_id].slots.push({
      start: row.start_min,
      end: row.end_min,
      status: row.status,
    })
  }

  return { today, updatedAt, legend, dates, days }
}

export function searchDtekCities(query, limit = 40, db = getDb()) {
  const needle = String(query || '').trim()
  const cities = db
    .prepare('SELECT DISTINCT city FROM streets_by_city ORDER BY city')
    .all()
    .map((row) => row.city)
  if (!needle) return cities.slice(0, limit)
  return cities.filter((city) => dtekCityMatchesQuery(city, query)).slice(0, limit)
}

export function countDtekCities(db = getDb()) {
  return (
    db.prepare('SELECT COUNT(DISTINCT city) AS c FROM streets_by_city').get()?.c || 0
  )
}

/** Replace street book only (does not wipe houses / schedule). */
export function replaceStreetsByCity(streetsByCity, db = getDb()) {
  const insertStreet = db.prepare(
    'INSERT INTO streets_by_city (city, street) VALUES (?, ?)',
  )
  const tx = db.transaction((book) => {
    db.prepare('DELETE FROM streets_by_city').run()
    for (const [city, streets] of Object.entries(book || {})) {
      for (const street of streets || []) insertStreet.run(city, street)
    }
  })
  tx(streetsByCity)
}

export function getScheduler(db = getDb()) {
  return (
    db.prepare('SELECT * FROM scheduler WHERE id = 1').get() || {
      id: 1,
      enabled: 1,
      interval_ms: 3_600_000,
      last_run_at: null,
      next_run_at: null,
      last_status: null,
      last_message: null,
    }
  )
}

export function updateScheduler(patch, db = getDb()) {
  const current = getScheduler(db)
  db.prepare(
    `UPDATE scheduler SET
      enabled = ?,
      interval_ms = ?,
      last_run_at = ?,
      next_run_at = ?,
      last_status = ?,
      last_message = ?
     WHERE id = 1`,
  ).run(
    patch.enabled ?? current.enabled,
    patch.interval_ms ?? current.interval_ms,
    patch.last_run_at !== undefined ? patch.last_run_at : current.last_run_at,
    patch.next_run_at !== undefined ? patch.next_run_at : current.next_run_at,
    patch.last_status !== undefined ? patch.last_status : current.last_status,
    patch.last_message !== undefined ? patch.last_message : current.last_message,
  )
  return getScheduler(db)
}

/** Latest unfinished job_runs row, if any. */
export function findRunningJobRun(db = getDb()) {
  return (
    db
      .prepare(
        `SELECT id, kind, message FROM job_runs
         WHERE status = 'running' AND finished_at IS NULL
         ORDER BY id DESC LIMIT 1`,
      )
      .get() || null
  )
}

/**
 * Insert a running job only when no other job_runs row is still running.
 * IMMEDIATE so two connections cannot both pass the check.
 */
export function claimJobRun({ kind, places, message }, db = getDb()) {
  const claim = db.transaction(() => {
    const running = findRunningJobRun(db)
    if (running) {
      const error = new Error(`вже виконується задача: ${running.kind}`)
      error.status = 409
      throw error
    }
    return insertJobRun({ kind, status: 'running', places, message }, db)
  })
  return claim.immediate()
}

export function insertJobRun({ kind, status, places, message, logText }, db = getDb()) {
  const info = db
    .prepare(
      `INSERT INTO job_runs (kind, status, places_json, started_at, finished_at, message, log_text)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      kind,
      status,
      places ? JSON.stringify(places) : null,
      new Date().toISOString(),
      status === 'running' ? null : new Date().toISOString(),
      message || null,
      logText || null,
    )
  return Number(info.lastInsertRowid)
}

export function finishJobRun(id, { status, message, logText, resultJson } = {}, db = getDb()) {
  db.prepare(
    `UPDATE job_runs SET status = ?, finished_at = ?, message = ?, log_text = ?, result_json = ?
     WHERE id = ?`,
  ).run(
    status,
    new Date().toISOString(),
    message || null,
    logText || null,
    resultJson != null ? (typeof resultJson === 'string' ? resultJson : JSON.stringify(resultJson)) : null,
    id,
  )
}

/**
 * Mark leftover «running» rows as error — no live process owns them
 * (DB import from another host, or server restart mid-job).
 */
export function abortOrphanJobRuns(db = getDb(), reason = 'перервано імпортом БД') {
  const info = db
    .prepare(
      `UPDATE job_runs
       SET status = 'error',
           finished_at = ?,
           message = COALESCE(message || ' · ', '') || ?
       WHERE status = 'running' AND finished_at IS NULL`,
    )
    .run(new Date().toISOString(), reason)
  return Number(info.changes || 0)
}

/**
 * Replace the whole group_drift table with the latest houses-dump diff.
 * Empty/null rows → table cleared (nothing to download).
 */
export function replaceGroupDrift(jobId, rows, db = getDb()) {
  const clear = db.prepare('DELETE FROM group_drift')
  const insert = db.prepare(
    `INSERT INTO group_drift (city, street, house, groups_was, groups_now, job_id, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
  const stamp = new Date().toISOString()
  const tx = db.transaction((list) => {
    clear.run()
    for (const row of list || []) {
      insert.run(
        String(row.city || ''),
        String(row.street || ''),
        String(row.house || ''),
        String(row.groupsWas || ''),
        String(row.groupsNow || ''),
        jobId,
        stamp,
      )
    }
  })
  tx(Array.isArray(rows) ? rows : [])
}

export function listGroupDrift(db = getDb()) {
  return db
    .prepare(
      `SELECT city, street, house, groups_was AS groupsWas, groups_now AS groupsNow, job_id, updated_at
       FROM group_drift
       ORDER BY city, street, house`,
    )
    .all()
}

export function groupDriftMeta(db = getDb()) {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS count, MAX(job_id) AS job_id, MAX(updated_at) AS updated_at
       FROM group_drift`,
    )
    .get()
  return {
    count: Number(row?.count || 0),
    jobId: row?.job_id != null ? Number(row.job_id) : null,
    updatedAt: row?.updated_at || null,
  }
}

/** Live progress line while a job is still running. */
export function patchJobRun(id, { message } = {}, db = getDb()) {
  if (message == null) return
  db.prepare(`UPDATE job_runs SET message = ? WHERE id = ? AND finished_at IS NULL`).run(
    String(message).slice(0, 500),
    id,
  )
}

export function listJobRuns(limit = 20, db = getDb()) {
  const drift = groupDriftMeta(db)
  return db
    .prepare(
      `SELECT id, kind, status, places_json, started_at, finished_at, message
       FROM job_runs ORDER BY id DESC LIMIT ?`,
    )
    .all(limit)
    .map((row) => ({
      ...row,
      has_group_drift: drift.jobId != null && Number(row.id) === drift.jobId,
      group_drift_count: drift.jobId != null && Number(row.id) === drift.jobId ? drift.count : 0,
    }))
}

export function getJobRun(id, db = getDb()) {
  return (
    db
      .prepare(
        `SELECT id, kind, status, places_json, started_at, finished_at, message, log_text, result_json
         FROM job_runs WHERE id = ?`,
      )
      .get(id) || null
  )
}

export function getOutageCache(key, db = getDb()) {
  const row = db
    .prepare('SELECT payload_json, ok, expires_at FROM street_outage_cache WHERE cache_key = ?')
    .get(key)
  if (!row) return null
  if (row.expires_at < Date.now()) {
    db.prepare('DELETE FROM street_outage_cache WHERE cache_key = ?').run(key)
    return null
  }
  try {
    return { ok: Boolean(row.ok), payload: JSON.parse(row.payload_json) }
  } catch {
    return null
  }
}

export function setOutageCache(key, payload, { ok = true, ttlMs = 600_000 } = {}, db = getDb()) {
  const now = Date.now()
  db.prepare('DELETE FROM street_outage_cache WHERE expires_at < ?').run(now)
  db.prepare(
    `INSERT INTO street_outage_cache (cache_key, payload_json, ok, expires_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(cache_key) DO UPDATE SET
       payload_json = excluded.payload_json,
       ok = excluded.ok,
       expires_at = excluded.expires_at`,
  ).run(key, JSON.stringify(payload), ok ? 1 : 0, now + ttlMs)
}

export function getAdminLockout(ip, db = getDb()) {
  return (
    db.prepare('SELECT ip, fail_count, locked_until FROM admin_lockout WHERE ip = ?').get(ip) || {
      ip,
      fail_count: 0,
      locked_until: null,
    }
  )
}

export function recordAdminLoginFailure(ip, db = getDb(), maxFails = 5) {
  const row = getAdminLockout(ip, db)
  const now = Date.now()
  if (row.locked_until && row.locked_until > now) return row
  const failCount = (row.fail_count || 0) + 1
  const lockedUntil = failCount >= maxFails ? now + 10 * 60 * 1000 : null
  db.prepare(
    `INSERT INTO admin_lockout (ip, fail_count, locked_until) VALUES (?, ?, ?)
     ON CONFLICT(ip) DO UPDATE SET fail_count = excluded.fail_count, locked_until = excluded.locked_until`,
  ).run(ip, failCount >= maxFails ? 0 : failCount, lockedUntil)
  return getAdminLockout(ip, db)
}

export function clearAdminLockout(ip, db = getDb()) {
  db.prepare('DELETE FROM admin_lockout WHERE ip = ?').run(ip)
}
