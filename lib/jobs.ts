// @ts-nocheck
/**
 * In-process job runner for admin + schedule cron.
 * Spawns dump/build scripts; one houses job at a time.
 */
import 'server-only'
import { spawn } from 'node:child_process'
import path from 'node:path'
import {
  finishJobRun,
  getDb,
  getDtekCookie,
  getMeta,
  getScheduler,
  insertJobRun,
  patchJobRun,
  replaceGroupDrift,
  updateScheduler,
} from './db/index'
import { loadProjectEnvSync } from './env'
import { extractGroupDriftFromLog } from './group-drift'
import { clearPlaceChunkCache } from './place-chunks'
import { ROOT, resolveSqlitePath } from './paths'

loadProjectEnvSync()

/** @type {{ kind: string, promise: Promise<object>, jobId?: number, progress?: string } | null} */
let activeJob = null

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
    if (activeJob) activeJob.progress = line
    patchJobRun(jobId, { message: line }, db)
  }
}

export function getActiveJob() {
  return activeJob
    ? { kind: activeJob.kind, jobId: activeJob.jobId || null, progress: activeJob.progress || null }
    : null
}

export async function runScheduleRefresh({ reason = 'manual', forceBuild = false } = {}) {
  if (activeJob) {
    const error = new Error(`job already running: ${activeJob.kind}`)
    error.status = 409
    throw error
  }
  const db = getDb(resolveSqlitePath())
  const jobId = insertJobRun({ kind: 'schedule', status: 'running', message: reason }, db)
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
      if (forceBuild || changed) {
        const build = await runNodeScript('scripts/build-map.js', [], { onProgress })
        log += build.log + '\n'
        clearPlaceChunkCache()
      } else {
        log += 'map:build skipped (schedule unchanged)\n'
      }
      finishJobRun(jobId, { status: 'ok', message: changed ? 'updated' : 'unchanged', logText: log }, db)
      return { ok: true, changed, log }
    } catch (error) {
      finishJobRun(
        jobId,
        { status: 'error', message: error.message, logText: `${log}\n${error.log || ''}` },
        db,
      )
      throw error
    } finally {
      activeJob = null
    }
  })()
  activeJob = { kind: 'schedule', promise, jobId }
  return promise
}

export async function runHousesRebuild({ places = [], build = true } = {}) {
  if (activeJob) {
    const error = new Error(`job already running: ${activeJob.kind}`)
    error.status = 409
    throw error
  }
  const db = getDb(resolveSqlitePath())
  const placeArg = places.length ? places.join(',') : 'all'
  const jobId = insertJobRun({
    kind: 'houses',
    status: 'running',
    places,
    message: `redo ${placeArg}`,
  }, db)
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
      activeJob = null
    }
  })()
  activeJob = { kind: 'houses', promise, jobId }
  return promise
}

export async function runMapBuild({ places = [] } = {}) {
  if (activeJob) {
    const error = new Error(`job already running: ${activeJob.kind}`)
    error.status = 409
    throw error
  }
  const db = getDb(resolveSqlitePath())
  const placeArg = places.length ? places.join(',') : ''
  const jobId = insertJobRun({
    kind: 'map',
    status: 'running',
    places: places.length ? places : null,
    message: placeArg ? `build ${placeArg}` : 'build all',
  }, db)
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
      activeJob = null
    }
  })()
  activeJob = { kind: 'map', promise, jobId }
  return promise
}

export async function runCookiesRefresh() {
  if (activeJob) {
    const error = new Error(`job already running: ${activeJob.kind}`)
    error.status = 409
    throw error
  }
  const db = getDb(resolveSqlitePath())
  const jobId = insertJobRun({ kind: 'cookies', status: 'running' }, db)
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
      activeJob = null
    }
  })()
  activeJob = { kind: 'cookies', promise }
  return promise
}

export async function runPlaceDump(placeId) {
  if (!placeId) throw new Error('placeId required')
  if (activeJob) {
    const error = new Error(`job already running: ${activeJob.kind}`)
    error.status = 409
    throw error
  }
  const db = getDb(resolveSqlitePath())
  const jobId = insertJobRun({
    kind: 'houses',
    status: 'running',
    places: [placeId],
    message: `dump ${placeId}`,
  }, db)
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
      activeJob = null
    }
  })()
  activeJob = { kind: 'houses', promise, jobId }
  return promise
}

const CRON_GLOBAL = '__mapYasnoScheduleCron'

function cronState() {
  const g = globalThis
  if (!g[CRON_GLOBAL]) g[CRON_GLOBAL] = { started: false, timer: null }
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

export function startScheduleCron() {
  const state = cronState()
  if (process.env.SCHEDULE_CRON === '0') {
    if (state.timer) clearTimeout(state.timer)
    state.timer = null
    state.started = false
    updateScheduler({ enabled: 0, next_run_at: null, last_message: 'disabled by SCHEDULE_CRON=0' })
    return
  }
  // Survive Next/Turbopack re-evaluating this module (layout side-effect otherwise boots forever).
  if (state.started) return
  state.started = true

  const intervalMs = parseScheduleIntervalMs()
  updateScheduler({ enabled: 1, interval_ms: intervalMs })

  const scheduleNext = (delayMs) => {
    if (state.timer) clearTimeout(state.timer)
    const delay = Math.max(1_000, Math.floor(delayMs))
    state.timer = setTimeout(() => {
      void tick()
    }, delay)
    if (typeof state.timer.unref === 'function') state.timer.unref()
  }

  const tick = async () => {
    const db = getDb(resolveSqlitePath())
    const elapsed = msSinceLastScheduleRun(db)
    if (elapsed < intervalMs - 2_000) {
      const wait = intervalMs - elapsed
      updateScheduler({
        next_run_at: new Date(Date.now() + wait).toISOString(),
        last_message: getScheduler(db).last_message || 'waiting',
      })
      scheduleNext(wait)
      return
    }

    const next = new Date(Date.now() + intervalMs).toISOString()
    updateScheduler({ next_run_at: next })
    try {
      const result = await runScheduleRefresh({ reason: 'hourly' })
      updateScheduler({
        last_run_at: new Date().toISOString(),
        last_status: 'ok',
        last_message: result.changed ? 'schedule changed' : 'unchanged',
        next_run_at: next,
      })
      scheduleNext(intervalMs)
    } catch (error) {
      const busy = Number(error?.status) === 409
      updateScheduler({
        last_run_at: busy ? getScheduler(db).last_run_at : new Date().toISOString(),
        last_status: busy ? getScheduler(db).last_status || 'ok' : 'error',
        last_message: error.message,
        next_run_at: busy
          ? new Date(Date.now() + 30_000).toISOString()
          : next,
      })
      scheduleNext(busy ? 30_000 : intervalMs)
    }
  }

  const elapsed = msSinceLastScheduleRun()
  if (elapsed >= intervalMs) {
    void tick()
  } else {
    const wait = intervalMs - elapsed
    updateScheduler({ next_run_at: new Date(Date.now() + wait).toISOString() })
    scheduleNext(wait)
  }
}

export function schedulerStatus() {
  return {
    ...getScheduler(getDb(resolveSqlitePath())),
    activeJob: getActiveJob(),
  }
}
