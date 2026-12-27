// @ts-nocheck
/**
 * In-process job runner for admin + schedule cron.
 * Spawns dump/build scripts; one job at a time for the whole process.
 */
import 'server-only'
import { spawn } from 'node:child_process'
import { access } from 'node:fs/promises'
import path from 'node:path'
import {
  abortOrphanJobRuns,
  claimJobRun,
  findRunningJobRun,
  finishJobRun,
  getDb,
  getDtekCookie,
  getMeta,
  getScheduler,
  housesMapIsDirty,
  patchJobRun,
  replaceGroupDrift,
  updateScheduler,
} from './db/index'
import { loadProjectEnvSync } from './env'
import { extractGroupDriftFromLog } from './group-drift'
import { calendarDateInKyiv, msUntilKyivMidnightCatchup } from './map/schedule'
import { clearPlaceChunkCache } from './place-chunks'
import { DATA_DIR, ROOT, resolveSqlitePath } from './paths'

loadProjectEnvSync()

const JOB_GLOBAL = '__mapYasnoActiveJob'

/** Shared across Next module copies (instrumentation vs route handlers, HMR). */
function jobSlot() {
  const g = globalThis
  if (!g[JOB_GLOBAL]) g[JOB_GLOBAL] = { active: null }
  return g[JOB_GLOBAL]
}

function busyError(kind) {
  const error = new Error(`вже виконується задача: ${kind}`)
  error.status = 409
  return error
}

/**
 * Take the single job slot before any dump/build starts.
 * Memory lock covers this process; SQLite covers a second module copy.
 */
function claimJob(kind, { places, message } = {}) {
  const slot = jobSlot()
  if (slot.active) throw busyError(slot.active.kind)
  let jobId
  try {
    jobId = claimJobRun({ kind, places, message })
  } catch (error) {
    if (Number(error?.status) === 409) throw error
    if (String(error?.code || '') === 'SQLITE_BUSY') throw busyError(kind)
    throw error
  }
  slot.active = { kind, jobId, progress: message || null, promise: null }
  return jobId
}

function releaseJob(jobId) {
  const slot = jobSlot()
  if (slot.active?.jobId === jobId) slot.active = null
}

function runNodeScript(scriptRel, args = [], { onProgress } = {}) {
  return new Promise((resolve, reject) => {
    // Same runner as npm run node:ts (no tsx — arm32 / omit=dev).
    const child = spawn(
      process.execPath,
      [
        '--experimental-strip-types',
        '--import',
        path.join(ROOT, 'scripts/ts-node.mjs'),
        path.join(ROOT, scriptRel),
        ...args,
      ],
      {
        cwd: ROOT,
        env: { ...process.env, SQLITE_PATH: resolveSqlitePath() },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
    let out = ''
    let err = ''
    const consume = (chunk, into) => {
      const text = String(chunk)
      into.value += text
      if (!onProgress) return
      for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim()
        if (!line) continue
        // Only structured progress — bare `osm: querying` used to wipe «map 3/9 · OSM …».
        if (line.startsWith('PROGRESS ')) onProgress(line.slice('PROGRESS '.length))
        else if (/^dtek[: ]/.test(line) || /^map \d+\//.test(line)) onProgress(line)
      }
    }
    const outBox = { value: '' }
    const errBox = { value: '' }
    child.stdout.on('data', (chunk) => {
      consume(chunk, outBox)
      out = outBox.value
    })
    child.stderr.on('data', (chunk) => {
      consume(chunk, errBox)
      err = errBox.value
    })
    child.on('error', reject)
    child.on('close', (code) => {
      const log = `${out}${err}`.trim()
      if (code === 0) {
        resolve({ ok: true, log, code })
        return
      }
      const lines = log
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
      const hint =
        lines.find((line) => /^Error:/.test(line)) ||
        lines.find((line) => /DTEK_BLOCKED|ECONN|ENOENT|Cannot find/i.test(line)) ||
        lines.filter((line) => !line.startsWith('PROGRESS ')).slice(-1)[0] ||
        `exit ${code}`
      reject(Object.assign(new Error(hint.replace(/^Error:\s*/, '').slice(0, 240)), { log, code }))
    })
  })
}

function bindJobProgress(jobId, db = getDb(resolveSqlitePath())) {
  return (line) => {
    const active = jobSlot().active
    if (active?.jobId === jobId) active.progress = line
    patchJobRun(jobId, { message: line }, db)
  }
}

export function getActiveJob() {
  const active = jobSlot().active
  if (active) {
    return { kind: active.kind, jobId: active.jobId || null, progress: active.progress || null }
  }
  try {
    const running = findRunningJobRun(getDb(resolveSqlitePath()))
    if (running) {
      return { kind: running.kind, jobId: running.id, progress: running.message || null }
    }
  } catch {
    // Status can still render if SQLite is briefly unavailable.
  }
  return null
}

function markSchedulerAfterSchedule({ status, message, db = getDb(resolveSqlitePath()) }) {
  const intervalMs = parseScheduleIntervalMs()
  updateScheduler(
    {
      last_run_at: new Date().toISOString(),
      last_status: status,
      last_message: message,
      next_run_at: new Date(Date.now() + intervalMs).toISOString(),
    },
    db,
  )
}

async function mapManifestExists() {
  try {
    await access(path.join(DATA_DIR, 'map.json'))
    return true
  } catch {
    return false
  }
}

export function runScheduleRefresh({ reason = 'manual' } = {}) {
  const db = getDb(resolveSqlitePath())
  const jobId = claimJob('schedule', { message: reason })
  const onProgress = bindJobProgress(jobId, db)
  const promise = (async () => {
    const beforeToday = getMeta(db, 'today')
    const beforeUpdated = getMeta(db, 'scheduleUpdatedAt')
    let log = ''
    try {
      const dump = await runNodeScript('scripts/dump-dtek.js', ['--phase=schedule'], { onProgress })
      log += dump.log + '\n'
      const afterToday = getMeta(db, 'today')
      const afterUpdated = getMeta(db, 'scheduleUpdatedAt')
      const changed = afterToday !== beforeToday || afterUpdated !== beforeUpdated
      const groupsDirty = housesMapIsDirty(db)
      const mapMissing = !(await mapManifestExists())
      // Live clicks bump housesRevision; join waits for this poll. Schedule-only
      // rewrites slots in map.json and leaves places/*.json alone.
      if (groupsDirty || mapMissing) {
        const build = await runNodeScript('scripts/build-map.js', [], { onProgress })
        log += build.log + '\n'
        clearPlaceChunkCache()
      } else if (changed) {
        const patched = await runNodeScript('scripts/build-map.js', ['--schedule-only'], { onProgress })
        log += patched.log + '\n'
      } else {
        log += 'map:build skipped (schedule unchanged, groups unchanged)\n'
      }
      const message = changed ? 'updated' : groupsDirty ? 'groups' : 'unchanged'
      finishJobRun(jobId, { status: 'ok', message, logText: log }, db)
      markSchedulerAfterSchedule({
        status: 'ok',
        message: changed ? 'schedule changed' : groupsDirty ? 'groups changed' : 'unchanged',
        db,
      })
      return { ok: true, changed, log }
    } catch (error) {
      finishJobRun(
        jobId,
        { status: 'error', message: error.message, logText: `${log}\n${error.log || ''}` },
        db,
      )
      markSchedulerAfterSchedule({ status: 'error', message: error.message, db })
      throw error
    } finally {
      releaseJob(jobId)
    }
  })()
  jobSlot().active.promise = promise
  return promise
}

export function runHousesRebuild({ places = [], build = true } = {}) {
  const db = getDb(resolveSqlitePath())
  const placeArg = places.length ? places.join(',') : 'all'
  const jobId = claimJob('houses', { places, message: `redo ${placeArg}` })
  const args = ['--phase=houses', '--redo']
  if (places.length) args.push(`--place=${placeArg}`)
  const onProgress = bindJobProgress(jobId, db)
  const promise = (async () => {
    let log = ''
    try {
      const dump = await runNodeScript('scripts/dump-dtek.js', args, { onProgress })
      log += dump.log + '\n'
      if (build) {
        const built = await runNodeScript('scripts/build-map.js', [], { onProgress })
        log += built.log + '\n'
        clearPlaceChunkCache()
      }
      const { rows: drift, log: cleaned } = extractGroupDriftFromLog(log)
      const message = drift?.length ? `done · drift ${drift.length}` : 'done'
      finishJobRun(jobId, { status: 'ok', message, logText: cleaned }, db)
      replaceGroupDrift(jobId, drift?.length ? drift : [], db)
      return { ok: true, log: cleaned, drift }
    } catch (error) {
      finishJobRun(
        jobId,
        { status: 'error', message: error.message, logText: `${log}\n${error.log || ''}` },
        db,
      )
      throw error
    } finally {
      releaseJob(jobId)
    }
  })()
  jobSlot().active.promise = promise
  return promise
}

export function runMapBuild({ places = [] } = {}) {
  const db = getDb(resolveSqlitePath())
  const placeArg = places.length ? places.join(',') : ''
  const jobId = claimJob('map', {
    places: places.length ? places : null,
    message: placeArg ? `build ${placeArg}` : 'build all',
  })
  const onProgress = bindJobProgress(jobId, db)
  const args = placeArg ? [`--place=${placeArg}`] : []
  const promise = (async () => {
    try {
      const built = await runNodeScript('scripts/build-map.js', args, { onProgress })
      clearPlaceChunkCache()
      finishJobRun(jobId, { status: 'ok', message: 'map built', logText: built.log }, db)
      return { ok: true, log: built.log }
    } catch (error) {
      finishJobRun(
        jobId,
        { status: 'error', message: error.message, logText: error.log || '' },
        db,
      )
      throw error
    } finally {
      releaseJob(jobId)
    }
  })()
  jobSlot().active.promise = promise
  return promise
}

export function runCookiesRefresh() {
  const db = getDb(resolveSqlitePath())
  const jobId = claimJob('cookies', { message: 'cookies' })
  const promise = (async () => {
    try {
      const result = await runNodeScript('scripts/dump-cookies.js')
      const has = Boolean(getDtekCookie(db))
      finishJobRun(
        jobId,
        {
          status: 'ok',
          message: has ? 'cookies updated (sqlite)' : 'cookies job ok but sqlite empty',
          logText: result.log,
        },
        db,
      )
      return { ok: true, log: result.log }
    } catch (error) {
      finishJobRun(
        jobId,
        { status: 'error', message: error.message, logText: error.log || '' },
        db,
      )
      throw error
    } finally {
      releaseJob(jobId)
    }
  })()
  jobSlot().active.promise = promise
  return promise
}

export function runPlaceDump(placeId) {
  if (!placeId) throw new Error('placeId required')
  const db = getDb(resolveSqlitePath())
  const jobId = claimJob('houses', { places: [placeId], message: `dump ${placeId}` })
  const onProgress = bindJobProgress(jobId, db)
  const promise = (async () => {
    let log = ''
    try {
      const dump = await runNodeScript(
        'scripts/dump-dtek.js',
        [`--place=${placeId}`, '--phase=houses'],
        { onProgress },
      )
      log += dump.log + '\n'
      // Full map rebuild so other settlements stay in map.json (merge also supports --place=).
      const build = await runNodeScript('scripts/build-map.js', [], { onProgress })
      log += build.log + '\n'
      clearPlaceChunkCache()
      const { rows: drift, log: cleaned } = extractGroupDriftFromLog(log)
      const message = drift?.length ? `done · drift ${drift.length}` : 'done'
      finishJobRun(jobId, { status: 'ok', message, logText: cleaned }, db)
      replaceGroupDrift(jobId, drift?.length ? drift : [], db)
      return { ok: true, log: cleaned, drift }
    } catch (error) {
      finishJobRun(
        jobId,
        { status: 'error', message: error.message, logText: `${log}\n${error.log || ''}` },
        db,
      )
      throw error
    } finally {
      releaseJob(jobId)
    }
  })()
  jobSlot().active.promise = promise
  return promise
}

const CRON_GLOBAL = '__mapYasnoScheduleCron'

function cronState() {
  const g = globalThis
  if (!g[CRON_GLOBAL]) {
    g[CRON_GLOBAL] = {
      bootstrapped: false,
      timer: null,
      ticking: false,
      dueAt: 0,
      scheduleNext: null,
      tick: null,
    }
  }
  return g[CRON_GLOBAL]
}

function parseScheduleIntervalMs() {
  const raw = Number(process.env.SCHEDULE_INTERVAL_MS || 3_600_000)
  if (!Number.isFinite(raw) || raw <= 0) return 3_600_000
  return Math.max(60_000, Math.floor(raw))
}

function msSinceLastScheduleRun(db = getDb(resolveSqlitePath())) {
  const last = getScheduler(db).last_run_at
  const ts = last ? Date.parse(last) : NaN
  if (!Number.isFinite(ts)) return Number.POSITIVE_INFINITY
  return Date.now() - ts
}

function scheduleDateIsStale(db = getDb(resolveSqlitePath())) {
  const stored = getMeta(db, 'today')
  const kyivToday = calendarDateInKyiv()
  return Boolean(stored && kyivToday && stored < kyivToday)
}

function nextCronDelayMs(intervalMs, elapsed, db = getDb(resolveSqlitePath())) {
  if (scheduleDateIsStale(db)) return 1_000
  const remain = elapsed >= intervalMs ? 1_000 : Math.max(1_000, intervalMs - elapsed)
  return Math.min(remain, msUntilKyivMidnightCatchup())
}

export function startScheduleCron() {
  const state = cronState()
  if (process.env.SCHEDULE_CRON === '0') {
    if (state.timer) clearTimeout(state.timer)
    state.timer = null
    state.bootstrapped = false
    state.ticking = false
    state.dueAt = 0
    updateScheduler({ enabled: 0, next_run_at: null, last_message: 'disabled by SCHEDULE_CRON=0' })
    return
  }

  const intervalMs = parseScheduleIntervalMs()

  if (!state.bootstrapped) {
    state.bootstrapped = true
    try {
      abortOrphanJobRuns(getDb(resolveSqlitePath()), 'перервано рестартом сервера')
    } catch (error) {
      console.error('[schedule-cron] abort orphans failed', error)
    }
    updateScheduler({ enabled: 1, interval_ms: intervalMs })

    state.scheduleNext = (delayMs) => {
      if (state.timer) clearTimeout(state.timer)
      const delay = Math.max(1_000, Math.floor(delayMs))
      state.dueAt = Date.now() + delay
      // Keep `state.timer` set until tick() clears it — avoids a heal race mid-fire.
      state.timer = setTimeout(() => {
        void state.tick()
      }, delay)
      // HTTP server keeps the process alive; unref avoids blocking clean shutdown.
      if (typeof state.timer.unref === 'function') state.timer.unref()
    }

    state.tick = async () => {
      if (state.ticking) return
      state.ticking = true
      if (state.timer) {
        clearTimeout(state.timer)
        state.timer = null
      }
      let delay = intervalMs
      try {
        const db = getDb(resolveSqlitePath())
        const elapsed = msSinceLastScheduleRun(db)
        const dateStale = scheduleDateIsStale(db)
        if (elapsed < intervalMs - 2_000 && !dateStale) {
          delay = nextCronDelayMs(intervalMs, elapsed, db)
          updateScheduler({
            next_run_at: new Date(Date.now() + delay).toISOString(),
            last_message: getScheduler(db).last_message || 'waiting',
          })
          return
        }

        updateScheduler({ next_run_at: new Date(Date.now() + intervalMs).toISOString() })
        try {
          await runScheduleRefresh({ reason: dateStale ? 'midnight' : 'hourly' })
          delay = scheduleDateIsStale(db) ? 60_000 : intervalMs
        } catch (error) {
          const busy = Number(error?.status) === 409
          if (busy) {
            delay = 30_000
            updateScheduler({
              next_run_at: new Date(Date.now() + delay).toISOString(),
              last_message: error.message,
            })
          } else {
            delay = scheduleDateIsStale(db) ? 60_000 : intervalMs
          }
        }
      } catch (error) {
        console.error('[schedule-cron] tick failed', error)
        delay = Math.min(intervalMs, 60_000)
        try {
          updateScheduler({
            last_status: 'error',
            last_message: error?.message || String(error),
            next_run_at: new Date(Date.now() + delay).toISOString(),
          })
        } catch {
          /* ignore */
        }
      } finally {
        state.ticking = false
        state.scheduleNext(delay)
      }
    }

    const elapsed = msSinceLastScheduleRun()
    if (elapsed >= intervalMs || scheduleDateIsStale()) {
      void state.tick()
    } else {
      const wait = nextCronDelayMs(intervalMs, elapsed)
      updateScheduler({ next_run_at: new Date(Date.now() + wait).toISOString() })
      state.scheduleNext(wait)
    }
    return
  }

  // Already bootstrapped — heal stale DB times even if a pre-import timer is still armed.
  if (state.ticking) return

  const next = getScheduler().next_run_at
  const nextTs = next ? Date.parse(next) : NaN
  const dbOverdue = !Number.isFinite(nextTs) || Date.now() > nextTs + 60_000
  if (dbOverdue || scheduleDateIsStale()) {
    void state.tick()
    return
  }
  if (state.timer) return

  const elapsed = msSinceLastScheduleRun()
  const wait = nextCronDelayMs(intervalMs, elapsed)
  updateScheduler({ next_run_at: new Date(Date.now() + wait).toISOString() })
  state.scheduleNext(wait)
}

/**
 * After SQLite import (or any external scheduler overwrite): drop the in-memory
 * timer and run a schedule tick as soon as the active job slot is free.
 */
export function nudgeScheduleCron({ reason = 'nudge' } = {}) {
  if (process.env.SCHEDULE_CRON === '0') return
  const state = cronState()
  const intervalMs = parseScheduleIntervalMs()
  updateScheduler({
    enabled: 1,
    interval_ms: intervalMs,
    next_run_at: new Date().toISOString(),
    last_message: reason,
  })
  startScheduleCron()
  if (!state.bootstrapped || !state.tick) return
  if (state.ticking) return
  if (state.timer) {
    clearTimeout(state.timer)
    state.timer = null
  }
  // Slight delay so import's map:build can claim activeJob first without a race.
  state.scheduleNext(2_000)
}

export function schedulerStatus() {
  return {
    ...getScheduler(getDb(resolveSqlitePath())),
    activeJob: getActiveJob(),
  }
}
