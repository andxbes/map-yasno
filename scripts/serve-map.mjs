#!/usr/bin/env node
/**
 * Static map: http://127.0.0.1:4173
 * Serves web/ and the built map JSON as /city.json
 * Prefers data/map.json, falls back to data/map-kamianske.json.
 * Gzip-compresses JSON (and other text) when the client accepts it — map.json is multi‑MB.
 *
 * Internal schedule cron (Europe/Kyiv): first try at 00:05, then retry until
 * dump:schedule brings today's fact, then map:build. Disable with SCHEDULE_CRON=0.
 */

import { spawn } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { access, readFile, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { pipeline } from 'node:stream/promises'
import { createGzip } from 'node:zlib'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const WEB = path.join(ROOT, 'web')
const MAP_CANDIDATES = [
  path.join(ROOT, 'data', 'map.json'),
  path.join(ROOT, 'data', 'map-kamianske.json'),
]
const DUMP_JSON = path.join(ROOT, 'data', 'dtek-dnem.json')
const PORT = Number(process.env.PORT || 4173)
const CRON_ENABLED = process.env.SCHEDULE_CRON !== '0'
const CRON_HOUR = Number(process.env.SCHEDULE_CRON_HOUR ?? 0)
const CRON_MINUTE = Number(process.env.SCHEDULE_CRON_MINUTE ?? 5)
const RETRY_MS = Math.max(60_000, Number(process.env.SCHEDULE_RETRY_MS || 15 * 60_000))

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
}

const COMPRESSIBLE = new Set(['.html', '.js', '.css', '.json', '.svg'])

async function resolveCityFile() {
  for (const full of MAP_CANDIDATES) {
    try {
      await access(full)
      return full
    } catch {
      // try next
    }
  }
  return MAP_CANDIDATES[0]
}

function filePath(urlPath, cityFile) {
  if (urlPath === '/city.json') return cityFile
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '')
  const full = path.resolve(WEB, rel)
  if (!full.startsWith(WEB)) return null
  return full
}

async function scheduleMetaPayload() {
  const cityFile = await resolveCityFile()
  try {
    const map = JSON.parse(await readFile(cityFile, 'utf8'))
    return {
      today: map.today || null,
      updatedAt: map.updatedAt || null,
    }
  } catch {
    const dump = await readScheduleMeta()
    return dump
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1')

  // Tiny probe so the open tab can reload after cron refresh without caching multi‑MB city.json.
  if (url.pathname === '/schedule-meta.json') {
    try {
      const body = JSON.stringify(await scheduleMetaPayload())
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      })
      res.end(body)
    } catch (error) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: String(error.message || error) }))
    }
    return
  }

  const cityFile = await resolveCityFile()
  const full = filePath(url.pathname, cityFile)
  if (!full) {
    res.writeHead(403).end()
    return
  }
  try {
    await access(full)
    const info = await stat(full)
    if (!info.isFile()) throw new Error('not a file')
    const ext = path.extname(full)
    const type = TYPES[ext] || 'application/octet-stream'
    const acceptGzip = /\bgzip\b/.test(req.headers['accept-encoding'] || '')
    const useGzip = acceptGzip && COMPRESSIBLE.has(ext)
    const headers = {
      'Content-Type': type,
      'Cache-Control': 'no-cache',
      Vary: 'Accept-Encoding',
    }
    if (useGzip) headers['Content-Encoding'] = 'gzip'
    else headers['Content-Length'] = info.size
    res.writeHead(200, headers)
    const stream = createReadStream(full)
    if (useGzip) await pipeline(stream, createGzip({ level: 6 }), res)
    else await pipeline(stream, res)
  } catch {
    if (!res.headersSent) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end(
        full === cityFile
          ? 'Немає data/map.json — спочатку npm run map:build\n'
          : 'Not found\n',
      )
    }
  }
})

server.listen(PORT, '127.0.0.1', () => {
  console.log(`map http://127.0.0.1:${PORT}`)
  if (CRON_ENABLED) {
    console.log(
      `schedule cron: ${String(CRON_HOUR).padStart(2, '0')}:${String(CRON_MINUTE).padStart(2, '0')} Europe/Kyiv` +
        ` (retry every ${Math.round(RETRY_MS / 60_000)}m until today's fact; SCHEDULE_CRON=0 to disable)`,
    )
    armScheduleCron()
    void bootScheduleIfStale()
  } else {
    console.log('schedule cron: disabled (SCHEDULE_CRON=0)')
  }
})

function kyivToday() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Kyiv',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date())
}

function kyivPartsNow() {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Kyiv',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date())
  const get = (type) => Number(parts.find((part) => part.type === type)?.value)
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: get('hour'),
    minute: get('minute'),
    second: get('second'),
  }
}

/** Ms until next CRON_HOUR:CRON_MINUTE in Europe/Kyiv (not UTC wall clock). */
function msUntilNextCron() {
  const now = kyivPartsNow()
  const nowSec = ((now.hour * 60 + now.minute) * 60 + now.second) * 1000
  const targetSec = (CRON_HOUR * 60 + CRON_MINUTE) * 60 * 1000
  let wait = targetSec - nowSec
  if (wait <= 0) wait += 24 * 60 * 60 * 1000
  return wait
}

async function readScheduleMeta() {
  try {
    const dump = JSON.parse(await readFile(DUMP_JSON, 'utf8'))
    return {
      today: dump.schedule?.today || dump.meta?.today || null,
      updatedAt: dump.schedule?.updatedAt || dump.meta?.scheduleUpdatedAt || null,
    }
  } catch {
    return { today: null, updatedAt: null }
  }
}

function runNode(script, args = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    })
    let out = ''
    const onChunk = (buf) => {
      const text = buf.toString()
      out += text
      process.stdout.write(text)
    }
    child.stdout.on('data', onChunk)
    child.stderr.on('data', onChunk)
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolve(out)
      else reject(new Error(`${path.basename(script)} exited ${code}`))
    })
  })
}

let refreshBusy = false

async function refreshSchedulePipeline() {
  if (refreshBusy) {
    console.log('schedule: refresh already running, skip')
    return readScheduleMeta()
  }
  refreshBusy = true
  const before = await readScheduleMeta()
  try {
    console.log(
      `schedule: dump:schedule (was today=${before.today || '?'} updated=${before.updatedAt || '?'})`,
    )
    await runNode(path.join(ROOT, 'scripts/dump-dtek.mjs'), ['--phase=schedule'])
    const afterDump = await readScheduleMeta()
    const changed =
      afterDump.today !== before.today || afterDump.updatedAt !== before.updatedAt
    if (!changed) {
      console.log(
        `schedule: no newer fact (still today=${afterDump.today || '∅'} updated=${afterDump.updatedAt || '?'}) — skip map:build`,
      )
      return afterDump
    }
    console.log(`schedule: map:build (today=${afterDump.today || '?'})`)
    await runNode(path.join(ROOT, 'scripts/build-map.mjs'))
    return afterDump
  } finally {
    refreshBusy = false
  }
}

function scheduleHasToday(meta) {
  return Boolean(meta?.today && meta.today === kyivToday())
}

let cronTimer = null
let retryTimer = null

function clearRetry() {
  if (retryTimer) {
    clearTimeout(retryTimer)
    retryTimer = null
  }
}

function armRetry() {
  clearRetry()
  retryTimer = setTimeout(() => {
    retryTimer = null
    void tickScheduleRefresh({ reason: 'retry' })
  }, RETRY_MS)
  console.log(`schedule: no today's fact yet — retry in ${Math.round(RETRY_MS / 60_000)}m`)
}

function armScheduleCron() {
  if (cronTimer) clearTimeout(cronTimer)
  const wait = msUntilNextCron()
  const at = new Date(Date.now() + wait)
  console.log(`schedule: next cron in ${Math.round(wait / 60_000)}m (~${at.toISOString()})`)
  cronTimer = setTimeout(() => {
    cronTimer = null
    void tickScheduleRefresh({ reason: 'cron' })
  }, wait)
}

/** On process start: if dump still has yesterday's today — refresh now, don't wait for 00:05. */
async function bootScheduleIfStale() {
  const meta = await readScheduleMeta()
  if (scheduleHasToday(meta)) {
    console.log(`schedule: already today=${meta.today} (boot)`)
    return
  }
  console.log(
    `schedule: stale on boot (got ${meta.today || '∅'}, need ${kyivToday()}) — refreshing now`,
  )
  await tickScheduleRefresh({ reason: 'boot' })
}

async function tickScheduleRefresh({ reason }) {
  try {
    const meta = await refreshSchedulePipeline()
    if (scheduleHasToday(meta)) {
      clearRetry()
      console.log(`schedule: ok today=${meta.today} updated=${meta.updatedAt || '?'} (${reason})`)
      armScheduleCron()
      return
    }
    console.warn(
      `schedule: still stale (got ${meta.today || '∅'}, need ${kyivToday()}) after ${reason}`,
    )
    armRetry()
    // Keep the daily arm so we don't drift if retries span past next midnight.
    if (reason === 'cron' || !cronTimer) armScheduleCron()
  } catch (error) {
    console.warn(`schedule: ${reason} failed (${error.message})`)
    armRetry()
    if (reason === 'cron' || !cronTimer) armScheduleCron()
  }
}
