#!/usr/bin/env node
/**
 * Static map server: web/ + data/map.json as /city.json
 * Prefer data/map.json, fallback data/map-kamianske.json.
 * Gzip for compressible types when Accept-Encoding includes gzip.
 *
 * Schedule poll: dump:schedule every hour (+ boot); map:build when today/updatedAt change.
 * SCHEDULE_CRON=0 disables. SCHEDULE_INTERVAL_MS (default 1h, min 60s).
 * WAF/empty-fact handling lives in dump:schedule (fail-fast; do not hammer streets).
 *
 * Bind / Host (default = localhost only):
 *   PORT=4173
 *   PUBLIC_HOST=map.example.com   # or IP; for log URL; also DOMAIN=
 *   PUBLIC_PORT=1234              # external URL port if NAT ≠ PORT (log only)
 *   BIND=0.0.0.0                  # optional; auto 0.0.0.0 when PUBLIC_HOST set
 *   ALLOWED_HOSTS=*               # force skip Host check
 *
 * Host check: localhost bind → only loopback Host. Public bind (0.0.0.0/::)
 * → any Host (no “favorite IP” allowlist). Explicit ALLOWED_HOSTS=a,b still works.
 *
 * Same keys can live in config/serve.env (shell env wins if already set).
 */

import { spawn } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { access, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { pipeline } from 'node:stream/promises'
import { createGzip } from 'node:zlib'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadEnvFile } from './load-env.mjs'
import { getStreetOutages, streetOutageCacheInfo } from './street-outages.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SERVE_ENV_PATH = path.join(ROOT, 'config', 'serve.env')
const serveEnvLoaded = loadEnvFile(SERVE_ENV_PATH)

const WEB = path.join(ROOT, 'web')
const PLACES_DIR = path.join(ROOT, 'data', 'places')
const MAP_CANDIDATES = [
  path.join(ROOT, 'data', 'map.json'),
  path.join(ROOT, 'data', 'map-kamianske.json'),
]
const DUMP_JSON = path.join(ROOT, 'data', 'dtek-dnem.json')
const META_JSON = path.join(ROOT, 'data', 'schedule-meta.json')
const FETCH_STATUS_JSON = path.join(ROOT, 'data', 'schedule-fetch.json')
const PORT = Number(process.env.PORT || 4173)
/** When router forwards :1234 → listen PORT, set PUBLIC_PORT=1234 (Host allowlist). */
const PUBLIC_PORT = Number(process.env.PUBLIC_PORT || 0) || 0
const PUBLIC_HOSTS = String(process.env.PUBLIC_HOST || process.env.DOMAIN || '')
  .split(',')
  .map((value) => value.trim().toLowerCase())
  .filter(Boolean)
const BIND =
  process.env.BIND ||
  process.env.HOST ||
  (PUBLIC_HOSTS.length ? '0.0.0.0' : '127.0.0.1')
/** When Termux/proot clock is skewed (e.g. +2h), set CLOCK_OFFSET_MINUTES=-120. */
const CLOCK_OFFSET_MINUTES = Number(process.env.CLOCK_OFFSET_MINUTES || 0) || 0
const CRON_ENABLED = process.env.SCHEDULE_CRON !== '0'
/** How often to re-check DTEK fact (default 1 hour). Never poll more often than this. */
const INTERVAL_MS = Math.max(60_000, Number(process.env.SCHEDULE_INTERVAL_MS || 60 * 60_000))

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
}

const COMPRESSIBLE = new Set(['.html', '.js', '.css', '.json', '.svg'])

/** Max concurrent HTTP connections (DoS guard). */
const MAX_CONNECTIONS = Math.max(20, Number(process.env.MAX_CONNECTIONS || 64))
/** Per-IP request budget per window. */
const RATE_LIMIT = Math.max(10, Number(process.env.RATE_LIMIT || 90))
/** Tighter budget for DTEK proxy — different streets bypass the 10m cache. */
const STREET_OUTAGE_RATE_LIMIT = Math.max(
  5,
  Number(process.env.STREET_OUTAGE_RATE_LIMIT || 20),
)
const RATE_WINDOW_MS = 60_000

function hostVariants(host) {
  const value = String(host || '').trim().toLowerCase()
  if (!value) return []
  const out = new Set([value])
  if (!value.includes(':') && !value.startsWith('[')) {
    out.add(`${value}:${PORT}`)
  }
  return [...out]
}

/** Loopback-only allowlist when not binding publicly. */
function localhostAllowedHosts() {
  const hosts = new Set([
    ...hostVariants('127.0.0.1'),
    ...hostVariants('localhost'),
    ...hostVariants('[::1]'),
  ])
  if (BIND && BIND !== '0.0.0.0' && BIND !== '::') {
    for (const item of hostVariants(BIND)) hosts.add(item)
  }
  return hosts
}

const BIND_PUBLIC = BIND === '0.0.0.0' || BIND === '::'
const ALLOWED_HOSTS_RAW = (process.env.ALLOWED_HOSTS || '').trim()
/** Public bind → accept any Host (rate limits still apply). No IP allowlist. */
const ALLOW_ANY_HOST =
  ALLOWED_HOSTS_RAW === '*' || (!ALLOWED_HOSTS_RAW && BIND_PUBLIC)
const ALLOWED_HOSTS = ALLOW_ANY_HOST
  ? null
  : new Set(
      (ALLOWED_HOSTS_RAW
        ? ALLOWED_HOSTS_RAW.split(',').flatMap((h) => hostVariants(h))
        : [...localhostAllowedHosts()]
      ).map((h) => h.toLowerCase()),
    )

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

function underDir(root, full) {
  const rel = path.relative(root, full)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function underWebRoot(full) {
  return underDir(WEB, full)
}

/** /places/{id}.json from data/places (viewport chunks). */
function placesFilePath(urlPath) {
  const match = String(urlPath || '').match(/^\/places\/([a-z0-9-]+)\.json$/i)
  if (!match) return null
  const full = path.resolve(PLACES_DIR, `${match[1].toLowerCase()}.json`)
  if (!underDir(PLACES_DIR, full)) return null
  return full
}

function filePath(urlPath, cityFile) {
  if (urlPath === '/city.json') return cityFile
  const placeFile = placesFilePath(urlPath)
  if (placeFile) return placeFile
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '')
  if (rel.includes('\0') || path.isAbsolute(rel)) return null
  const full = path.resolve(WEB, rel)
  if (!underWebRoot(full)) return null
  return full
}

function clientIp(req) {
  const raw = req.socket?.remoteAddress || ''
  return raw.startsWith('::ffff:') ? raw.slice(7) : raw || 'unknown'
}

const rateBuckets = new Map()
const streetOutageRateBuckets = new Map()

function takeRateTokenFrom(map, ip, limit) {
  const now = Date.now()
  let bucket = map.get(ip)
  if (!bucket || now >= bucket.resetAt) {
    bucket = { count: 0, resetAt: now + RATE_WINDOW_MS }
    map.set(ip, bucket)
  }
  bucket.count += 1
  if (map.size > 5000) {
    for (const [key, value] of map) {
      if (now >= value.resetAt) map.delete(key)
    }
  }
  return bucket.count <= limit
}

function takeRateToken(ip) {
  return takeRateTokenFrom(rateBuckets, ip, RATE_LIMIT)
}

function takeStreetOutageRateToken(ip) {
  return takeRateTokenFrom(streetOutageRateBuckets, ip, STREET_OUTAGE_RATE_LIMIT)
}

function hostAllowed(req) {
  if (ALLOW_ANY_HOST) return true
  const host = String(req.headers.host || '')
    .trim()
    .toLowerCase()
  if (!host) return false
  return ALLOWED_HOSTS.has(host)
}

async function atomicWriteJson(filePathAbs, value) {
  const body = `${JSON.stringify(value)}\n`
  const partial = `${filePathAbs}.part`
  await writeFile(partial, body)
  await rename(partial, filePathAbs)
}

async function writeScheduleMetaFile(meta) {
  await atomicWriteJson(META_JSON, {
    today: meta?.today || null,
    updatedAt: meta?.updatedAt || null,
  })
}

async function readScheduleMetaFile() {
  try {
    const meta = JSON.parse(await readFile(META_JSON, 'utf8'))
    return {
      today: meta.today || null,
      updatedAt: meta.updatedAt || null,
    }
  } catch {
    return null
  }
}

async function readScheduleMetaFromDump() {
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

async function readScheduleMetaFromMap() {
  try {
    const cityFile = await resolveCityFile()
    const map = JSON.parse(await readFile(cityFile, 'utf8'))
    return {
      today: map.today || null,
      updatedAt: map.updatedAt || null,
    }
  } catch {
    return null
  }
}

/** Prefer tiny sidecar; rebuild once from dump/map if missing. Never parse map on every poll. */
async function scheduleMetaPayload() {
  const cached = await readScheduleMetaFile()
  if (cached && (cached.today || cached.updatedAt)) return cached
  const fromDump = await readScheduleMetaFromDump()
  if (fromDump.today || fromDump.updatedAt) {
    await writeScheduleMetaFile(fromDump)
    return fromDump
  }
  const fromMap = await readScheduleMetaFromMap()
  if (fromMap) {
    await writeScheduleMetaFile(fromMap)
    return fromMap
  }
  return { today: null, updatedAt: null }
}

const server = createServer(async (req, res) => {
  const method = req.method || 'GET'
  if (method !== 'GET' && method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' }).end()
    return
  }

  if (!hostAllowed(req)) {
    res.writeHead(421, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('Misdirected Request\n')
    return
  }

  const ip = clientIp(req)
  if (!takeRateToken(ip)) {
    res.writeHead(429, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Retry-After': '60',
    })
    res.end('Too Many Requests\n')
    return
  }

  let url
  try {
    url = new URL(req.url || '/', 'http://127.0.0.1')
  } catch {
    res.writeHead(400).end()
    return
  }

  if (url.pathname === '/schedule-meta.json') {
    try {
      const body = JSON.stringify(await scheduleMetaPayload())
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(body),
      })
      if (method === 'HEAD') res.end()
      else res.end(body)
    } catch {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: 'schedule meta unavailable' }))
    }
    return
  }

  if (url.pathname === '/api/street-outages') {
    if (!takeStreetOutageRateToken(ip)) {
      console.warn(`street-outages: 429 ip=${ip}`)
      res.writeHead(429, {
        'Content-Type': 'application/json; charset=utf-8',
        'Retry-After': '60',
      })
      res.end(JSON.stringify({ ok: false, error: 'Too many street-outage requests' }))
      return
    }
    const city = String(url.searchParams.get('city') || '').trim().slice(0, 120)
    const street = String(url.searchParams.get('street') || '').trim().slice(0, 160)
    const label = `${city || '?'} / ${street || '?'}`
    try {
      const payload = await getStreetOutages(city, street)
      const body = JSON.stringify(payload)
      const cacheNote = payload.cached
        ? ` cached=${payload.cacheAgeSec || 0}s`
        : ` houses=${payload.houseCount ?? 0}`
      console.log(`street-outages: ok ${label}${cacheNote}`)
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': `public, max-age=${payload.cacheTtlSec || 600}`,
        'Content-Length': Buffer.byteLength(body),
      })
      if (method === 'HEAD') res.end()
      else res.end(body)
    } catch (error) {
      const status =
        error?.status ||
        (error?.code === 'DTEK_BLOCKED' ? 503 : 500)
      const blocked = error?.code === 'DTEK_BLOCKED'
      console.warn(
        `street-outages: ${blocked ? 'WAF' : `HTTP ${status}`} ${label}` +
          ` — ${error?.message || error}`,
      )
      const body = JSON.stringify({
        ok: false,
        error: error?.message || 'street outages unavailable',
        blocked,
        geoBlocked: Boolean(error?.geo),
      })
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        // no-store on errors — browser must not keep a WAF popup for 60s with no server hit.
        // Server-side negative cache still limits DTEK hammering.
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(body),
      })
      if (method === 'HEAD') res.end()
      else res.end(body)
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
    const useGzip = method !== 'HEAD' && acceptGzip && COMPRESSIBLE.has(ext)
    const headers = {
      'Content-Type': type,
      'Cache-Control': 'no-cache',
      Vary: 'Accept-Encoding',
      'X-Content-Type-Options': 'nosniff',
    }
    if (useGzip) headers['Content-Encoding'] = 'gzip'
    else headers['Content-Length'] = info.size
    res.writeHead(200, headers)
    if (method === 'HEAD') {
      res.end()
      return
    }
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

server.maxConnections = MAX_CONNECTIONS
server.requestTimeout = 30_000
server.headersTimeout = 10_000
server.keepAliveTimeout = 5_000
server.timeout = 60_000

server.listen(PORT, BIND, () => {
  if (serveEnvLoaded) console.log(`config: ${path.relative(ROOT, SERVE_ENV_PATH)}`)
  if (CLOCK_OFFSET_MINUTES) {
    console.log(`clock offset: ${CLOCK_OFFSET_MINUTES} min (wall ${wallClockNow().toISOString()})`)
  }
  const localUrl = `http://127.0.0.1:${PORT}`
  console.log(`map ${localUrl} (bind ${BIND})`)
  if (PUBLIC_HOSTS.length) {
    for (const pub of PUBLIC_HOSTS) {
      if (pub.includes(':') || pub.startsWith('[')) {
        console.log(`public http://${pub}`)
        continue
      }
      console.log(`public http://${pub}:${PORT}`)
      if (PUBLIC_PORT && PUBLIC_PORT !== PORT) {
        console.log(`public http://${pub}:${PUBLIC_PORT} (PUBLIC_PORT → listen ${PORT})`)
      }
    }
  }
  if (ALLOW_ANY_HOST) {
    console.log(
      ALLOWED_HOSTS_RAW === '*'
        ? 'host check: disabled (ALLOWED_HOSTS=*)'
        : `host check: disabled (public bind ${BIND})`,
    )
  } else {
    console.log(`host check: ${[...ALLOWED_HOSTS].join(', ')}`)
  }
  console.log(`limits: maxConnections=${MAX_CONNECTIONS} rate=${RATE_LIMIT}/min/ip`)
  const outageCache = streetOutageCacheInfo()
  console.log(
    `street outages: /api/street-outages cache=${Math.round(outageCache.ttlMs / 60_000)}m` +
      ` rate=${STREET_OUTAGE_RATE_LIMIT}/min/ip` +
      ` (STREET_OUTAGE_CACHE_MS / STREET_OUTAGE_RATE_LIMIT)`,
  )
  if (CRON_ENABLED) {
    console.log(
      `schedule poll: every ${Math.round(INTERVAL_MS / 60_000)}m` +
        ` (boot check now; SCHEDULE_CRON=0 to disable)`,
    )
    startSchedulePoll()
  } else {
    console.log('schedule poll: disabled (SCHEDULE_CRON=0)')
  }
})

function wallClockNow() {
  return new Date(Date.now() + CLOCK_OFFSET_MINUTES * 60_000)
}

function kyivToday() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Kyiv',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(wallClockNow())
}

async function readScheduleMeta() {
  const cached = await readScheduleMetaFile()
  if (cached && (cached.today || cached.updatedAt)) return cached
  return readScheduleMetaFromDump()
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

async function readFetchStatus() {
  try {
    const status = JSON.parse(await readFile(FETCH_STATUS_JSON, 'utf8'))
    return {
      ok: Boolean(status.ok),
      blocked: Boolean(status.blocked),
      reason: status.reason || null,
      at: status.at || null,
    }
  } catch {
    return { ok: false, blocked: false, reason: null, at: null }
  }
}

async function refreshSchedulePipeline() {
  if (refreshBusy) {
    console.log('schedule: refresh already running, skip')
    return { meta: await readScheduleMeta(), fetch: await readFetchStatus() }
  }
  refreshBusy = true
  const before = await readScheduleMeta()
  try {
    console.log(
      `schedule: dump:schedule (was today=${before.today || '?'} updated=${before.updatedAt || '?'})`,
    )
    await runNode(path.join(ROOT, 'scripts/dump-dtek.mjs'), ['--phase=schedule'])
    const afterDump = await readScheduleMetaFromDump()
    const fetch = await readFetchStatus()
    const changed =
      afterDump.today !== before.today || afterDump.updatedAt !== before.updatedAt
    if (!changed) {
      // Keep sidecar in sync with dump, but never publish a newer stamp before map.json.
      await writeScheduleMetaFile(afterDump)
      console.log(
        `schedule: no newer fact (still today=${afterDump.today || '∅'} updated=${afterDump.updatedAt || '?'}) — skip map:build`,
      )
      return { meta: afterDump, fetch }
    }
    // Tabs poll /schedule-meta.json and reload when it advances. Publish only after
    // map:build rewrites map.json + schedule-meta together — otherwise the tab
    // reloads into the old city.json (and may loop while the build still runs).
    console.log(`schedule: map:build (today=${afterDump.today || '?'})`)
    await runNode(path.join(ROOT, 'scripts/build-map.mjs'))
    const afterBuild = (await readScheduleMetaFile()) || afterDump
    return { meta: afterBuild, fetch }
  } finally {
    refreshBusy = false
  }
}

function scheduleHasToday(meta) {
  return Boolean(meta?.today && meta.today === kyivToday())
}

let pollTimer = null

function armNextPoll() {
  if (pollTimer) clearTimeout(pollTimer)
  pollTimer = setTimeout(() => {
    pollTimer = null
    void tickScheduleRefresh({ reason: 'hourly' })
  }, INTERVAL_MS)
  console.log(`schedule: next poll in ${Math.round(INTERVAL_MS / 60_000)}m`)
}

function startSchedulePoll() {
  void tickScheduleRefresh({ reason: 'boot' })
}

async function tickScheduleRefresh({ reason }) {
  try {
    const { meta, fetch } = await refreshSchedulePipeline()
    if (fetch?.blocked) {
      console.warn(
        `schedule: DTEK blocked (${fetch.reason || 'WAF'}) after ${reason}` +
          ` — next try in ${Math.round(INTERVAL_MS / 60_000)}m (dump fail-fasted)`,
      )
    } else if (scheduleHasToday(meta)) {
      const note = fetch?.ok ? '' : ' (kept previous fact)'
      console.log(
        `schedule: ok today=${meta.today} updated=${meta.updatedAt || '?'} (${reason})${note}`,
      )
    } else {
      console.warn(
        `schedule: still not today (got ${meta.today || '∅'}, need ${kyivToday()}) after ${reason}` +
          `${fetch?.reason ? ` [${fetch.reason}]` : ''}` +
          ` — next try in ${Math.round(INTERVAL_MS / 60_000)}m`,
      )
    }
  } catch (error) {
    console.warn(
      `schedule: ${reason} failed (${error.message}) — next try in ${Math.round(INTERVAL_MS / 60_000)}m`,
    )
  }
  armNextPoll()
}
