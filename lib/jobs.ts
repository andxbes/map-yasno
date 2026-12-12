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
  getMeta,
  getScheduler,
  insertJobRun,
  updateScheduler,
} from './db/index'
import { loadProjectEnvSync } from './env'
import { ROOT, resolveSqlitePath } from './paths'

loadProjectEnvSync()

/** @type {{ kind: string, promise: Promise<object> } | null} */
let activeJob = null

function runNodeScript(scriptRel, args = []) {
  return new Promise((resolve, reject) => {
    const tsxBin = path.join(ROOT, 'node_modules', '.bin', 'tsx')
    const child = spawn(tsxBin, [path.join(ROOT, scriptRel), ...args], {
      cwd: ROOT,
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    let err = ''
    child.stdout.on('data', (chunk) => {
      out += chunk
    })
    child.stderr.on('data', (chunk) => {
      err += chunk
    })
    child.on('error', reject)
    child.on('close', (code) => {
      const log = `${out}${err}`.trim()
      if (code === 0) resolve({ ok: true, log, code })
      else reject(Object.assign(new Error(`exit ${code}`), { log, code }))
    })
  })
}

export function getActiveJob() {
  return activeJob ? { kind: activeJob.kind } : null
}

export async function runScheduleRefresh({ reason = 'manual', forceBuild = false } = {}) {
  if (activeJob) {
    const error = new Error(`job already running: ${activeJob.kind}`)
    error.status = 409
    throw error
  }
  const db = getDb(resolveSqlitePath())
  const jobId = insertJobRun({ kind: 'schedule', status: 'running', message: reason }, db)
  const promise = (async () => {
    const beforeToday = getMeta(db, 'today')
    const beforeUpdated = getMeta(db, 'scheduleUpdatedAt')
    let log = ''
    try {
      const dump = await runNodeScript('scripts/dump-dtek.js', ['--phase=schedule'])
      log += dump.log + '\n'
      const afterToday = getMeta(db, 'today')
      const afterUpdated = getMeta(db, 'scheduleUpdatedAt')
      const changed = afterToday !== beforeToday || afterUpdated !== beforeUpdated
      if (forceBuild || changed) {
        const build = await runNodeScript('scripts/build-map.js')
        log += build.log + '\n'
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
  activeJob = { kind: 'schedule', promise }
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
  const promise = (async () => {
    let log = ''
    try {
      const dump = await runNodeScript('scripts/dump-dtek.js', args)
      log += dump.log + '\n'
      if (build) {
        const buildArgs = places.length ? [`--place=${placeArg}`] : []
        const built = await runNodeScript('scripts/build-map.js', buildArgs)
        log += built.log + '\n'
      }
      finishJobRun(jobId, { status: 'ok', message: 'done', logText: log }, db)
      return { ok: true, log }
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
  activeJob = { kind: 'houses', promise }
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
      finishJobRun(jobId, { status: 'ok', message: 'cookies updated', logText: result.log }, db)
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
  const promise = (async () => {
    let log = ''
    try {
      const dump = await runNodeScript('scripts/dump-dtek.js', [
        `--place=${placeId}`,
        '--phase=houses',
      ])
      log += dump.log + '\n'
      const build = await runNodeScript('scripts/build-map.js', [`--place=${placeId}`])
      log += build.log + '\n'
      finishJobRun(jobId, { status: 'ok', message: 'done', logText: log }, db)
      return { ok: true, log }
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
  activeJob = { kind: 'houses', promise }
  return promise
}

let cronTimer = null
let cronStarted = false

export function startScheduleCron() {
  if (cronStarted) return
  if (process.env.SCHEDULE_CRON === '0') {
    updateScheduler({ enabled: 0, next_run_at: null, last_message: 'disabled by SCHEDULE_CRON=0' })
    return
  }
  cronStarted = true
  const intervalMs = Math.max(60_000, Number(process.env.SCHEDULE_INTERVAL_MS || 3_600_000))
  updateScheduler({ enabled: 1, interval_ms: intervalMs })

  const tick = async (reason) => {
    const next = new Date(Date.now() + intervalMs).toISOString()
    updateScheduler({ next_run_at: next })
    try {
      const result = await runScheduleRefresh({ reason })
      updateScheduler({
        last_run_at: new Date().toISOString(),
        last_status: 'ok',
        last_message: result.changed ? 'schedule changed' : 'unchanged',
        next_run_at: next,
      })
    } catch (error) {
      updateScheduler({
        last_run_at: new Date().toISOString(),
        last_status: 'error',
        last_message: error.message,
        next_run_at: next,
      })
    }
  }

  void tick('boot')
  const arm = () => {
    cronTimer = setTimeout(() => {
      void tick('hourly').finally(arm)
    }, intervalMs)
    if (typeof cronTimer.unref === 'function') cronTimer.unref()
  }
  arm()
}

export function schedulerStatus() {
  return {
    ...getScheduler(getDb(resolveSqlitePath())),
    activeJob: getActiveJob(),
  }
}
