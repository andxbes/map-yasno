#!/usr/bin/env node
/**
 * Dump DTEK Dnipro grids (dtek-dnem) address → group, plus today's outage schedule.
 *
 * Settlements to collect come from SQLite places (via scripts/places.js).
 *
 * Usage:
 *   npm run dump:dtek                         # only places not fully loaded yet
 *   npm run dump:dtek -- --place=auly         # one place (still skips done streets)
 *   npm run dump:dtek -- --place=auly --redo  # re-walk that place
 *   npm run dump:dtek -- --redo               # re-walk every enabled place
 *   npm run dump:status                       # coverage from SQLite
 *   npm run dump:houses                       # --phase=houses --redo (refresh groups)
 *   npm run dump:dtek -- --phase=schedule
 *   npm run dump:dtek -- --phase=export       # optional data/dtek-dnem.json dump
 *   npm run dump:dtek -- --city="м. Кам’янське"   # ad-hoc substring (no places table)
 *
 * Default: only pending streets for incomplete places in SQLite.
 * Address → group comes from getHomeNum (sub_type_reason) and stays until
 * --redo / dump:houses / --reset=houses. phase=schedule only refreshes slots.
 *
 * Talks to DTEK over plain HTTP: Yii2 CSRF + POST /ua/ajax
 * (getStreets / getHomeNum). No browser automation.
 *
 * If Imperva lets the browser through but Node gets 403, seed cookies via
 * /admin/cookies (stored in SQLite meta `dtekCookie`).
 *
 * Source of truth: SQLite (SQLITE_PATH, default data/map-yasno.db)
 */

import { randomBytes } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { bumpHousesRevision, getDb, getDtekCookie, loadStateFromDb, saveStateToDb, setMetaJson } from '@/lib/db/index.ts'
import { loadProjectEnvSync } from '@/lib/env.ts'
import { resolveSqlitePath } from '@/lib/paths.ts'
import { dtekHttpsRequest } from './dtek-http.js'
import {
  classifyDtekBlock,
  dtekBlockedError,
  looksLikeWafBody,
} from './dtek-waf.js'
import {
  coverageForPlaces,
  dtekCitiesForPlaces,
  formatCoverageLine,
  getEnabledPlaces,
  PLACES_CONFIG_PATH,
  resolvePlaces,
} from './places.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const DATA_DIR = path.join(ROOT, 'data')
loadProjectEnvSync()

const PAGE = 'https://www.dtek-dnem.com.ua/ua/shutdowns'
const AJAX = 'https://www.dtek-dnem.com.ua/ua/ajax'
const HTTP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
/** Forces getHomeNum to include full fact/preset payloads. */
const FORCE_UPDATE_FACT = '01.01.2000 00:00'

function parseCookieHeader(raw) {
  /** @type {Map<string, string>} */
  const jar = new Map()
  for (const part of String(raw || '').split(';')) {
    const trimmed = part.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    jar.set(trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1).trim())
  }
  return jar
}

/** Cookie header from SQLite meta (admin / dump:cookies). */
async function loadBrowserCookieHeader() {
  const header = getDtekCookie(getDb(resolveSqlitePath())).trim()
  if (!header) return null
  return { source: 'sqlite:meta.dtekCookie', header }
}

function isBlockedError(error) {
  return Boolean(error && error.code === 'DTEK_BLOCKED')
}

/** Live fact is usable only when it carries at least one day of slots. */
function factHasScheduleData(fact) {
  const data = fact?.data
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false
  return Object.keys(data).length > 0
}

function writeFetchStatus(status) {
  const payload = { ...status, at: new Date().toISOString() }
  try {
    setMetaJson(getDb(resolveSqlitePath()), 'fetchStatus', payload)
  } catch {
    // db may not exist yet on first boot
  }
}

function parseArgs(argv) {
  const out = {
    city: '',
    place: '', // empty = all enabled from config
    delayMs: 500,
    phase: 'all', // houses | schedule | export | status | all
    maxStreets: 0,
    reset: null, // houses | all
    redo: false, // re-walk selected places (scoped reset of doneStreets)
  }
  for (const raw of argv) {
    if (!raw.startsWith('--')) continue
    const eq = raw.indexOf('=')
    const k = raw.slice(2, eq === -1 ? undefined : eq)
    const v = eq === -1 ? '' : raw.slice(eq + 1)
    if (k === 'city') out.city = v
    else if (k === 'place') out.place = v
    else if (k === 'delayMs') out.delayMs = Number(v)
    else if (k === 'phase') out.phase = v
    else if (k === 'maxStreets') out.maxStreets = Number(v)
    else if (k === 'reset') out.reset = v
    else if (k === 'redo') out.redo = v === '' || v === '1' || v === 'true'
  }
  return out
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

let statusActive = false
let lastProgressLogAt = 0

function writeStatus(line) {
  if (process.stdout.isTTY) {
    const cols = Math.max(40, (process.stdout.columns || 120) - 1)
    const text = line.length > cols ? `${line.slice(0, cols - 1)}…` : line
    process.stdout.write(`\r\x1b[K${text}`)
    statusActive = true
    return
  }
  // Piped (admin jobs): emit progress for the parent to store in job_runs.message.
  const now = Date.now()
  if (now - lastProgressLogAt < 2000) return
  lastProgressLogAt = now
  console.log(`PROGRESS ${line}`)
}

function clearStatus() {
  if (!statusActive || !process.stdout.isTTY) return
  process.stdout.write('\r\x1b[K')
  statusActive = false
}

function finishStatus(line) {
  if (process.stdout.isTTY && statusActive) {
    process.stdout.write(`\r\x1b[K${line}\n`)
    statusActive = false
    return
  }
  console.log(line)
}

function statusWarn(msg) {
  clearStatus()
  console.warn(msg)
}

function normName(value) {
  return String(value)
    .toLowerCase()
    .replace(/['’ʼ`]/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
}

function streetKey(city, street) {
  return `${city}\n${street}`
}

function resultPath() {
  return path.join(DATA_DIR, 'dtek-dnem.json')
}

function emptyState() {
  return {
    meta: {
      source: PAGE,
      startedAt: new Date().toISOString(),
      updatedAt: null,
      scheduleUpdatedAt: null,
      today: null,
    },
    stats: { requests: 0, streetQueries: 0, errors: 0 },
    legend: {},
    schedule: { today: null, updatedAt: null, days: {} },
    streetsByCity: {},
    housesByStreet: {}, // "city\nstreet" -> house records
    doneStreets: [],
  }
}

async function loadCheckpoint() {
  const db = getDb(resolveSqlitePath())
  const state = loadStateFromDb(db)
  if (
    !Object.keys(state.housesByStreet || {}).length &&
    !Object.keys(state.streetsByCity || {}).length &&
    !Object.keys(state.schedule?.days || {}).length
  ) {
    return null
  }
  return state
}

async function saveCheckpoint(state) {
  await mkdir(DATA_DIR, { recursive: true })
  saveStateToDb(state, getDb(resolveSqlitePath()))
}

function applyReset(state, reset) {
  if (!reset) return
  if (reset === 'all') {
    state.housesByStreet = {}
    state.doneStreets = []
    state.stats.streetQueries = 0
    console.log('reset: houses + schedule will refresh')
  } else if (reset === 'houses') {
    // Keep housesByStreet so a re-walk can log group-drift against the previous answer.
    state.doneStreets = []
    state.stats.streetQueries = 0
    console.log('reset: will re-walk streets (previous groups kept for drift check)')
  } else {
    console.warn(`unknown --reset=${reset}, ignored`)
  }
}

/** Clear doneStreets only for the DTEK city names of the given places (keep old houses for drift). */
function redoPlaces(state, places) {
  const citySet = new Set(places.flatMap((place) => place.dtekCities))
  const before = state.doneStreets.length
  state.doneStreets = state.doneStreets.filter((key) => !citySet.has(key.split('\n')[0]))
  state.stats.streetQueries = 0
  console.log(
    `redo: ${places.map((place) => place.id).join(', ')} · cleared ${before - state.doneStreets.length} done streets (groups kept for drift)`,
  )
}

function printStatus(state, places) {
  console.log(`places config: ${PLACES_CONFIG_PATH}`)
  console.log(`sqlite streetsByCity=${Object.keys(state.streetsByCity || {}).length}`)
  const rows = coverageForPlaces(places, state)
  for (const row of rows) console.log(`  ${formatCoverageLine(row)}`)
  const pending = rows.filter((row) => !row.complete)
  const complete = rows.filter((row) => row.complete)
  console.log(`summary: ${complete.length} complete, ${pending.length} need dump`)
  return { rows, pending, complete }
}

/**
 * first/second are 30-minute halves inside the hour.
 * Slots are minutes from local midnight, same idea as the Yasno dump.
 */
function halves(code) {
  switch (code) {
    case 'yes':
      return ['yes', 'yes']
    case 'no':
      return ['no', 'no']
    case 'maybe':
      return ['maybe', 'maybe']
    case 'first':
      return ['no', 'yes']
    case 'second':
      return ['yes', 'no']
    case 'mfirst':
      return ['maybe', 'yes']
    case 'msecond':
      return ['yes', 'maybe']
    default:
      return [code ?? null, code ?? null]
  }
}

function slotsFromHours(hours) {
  const slots = []
  let cur = null
  for (let hour = 1; hour <= 24; hour += 1) {
    const [a, b] = halves(hours?.[String(hour)])
    for (const [index, status] of [a, b].entries()) {
      const start = (hour - 1) * 60 + index * 30
      const end = start + 30
      if (cur && cur.status === status) cur.end = end
      else {
        if (cur) slots.push(cur)
        cur = { start, end, status }
      }
    }
  }
  if (cur) slots.push(cur)
  return slots
}

function dateInKyiv(unixSeconds) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Kyiv',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(Number(unixSeconds) * 1000))
}

function buildSchedule(fact) {
  const days = {}
  const data = fact?.data && typeof fact.data === 'object' ? fact.data : {}
  for (const [stamp, groups] of Object.entries(data)) {
    if (!groups || typeof groups !== 'object') continue
    const date = dateInKyiv(stamp)
    const byGroup = {}
    for (const [group, hours] of Object.entries(groups)) {
      byGroup[group] = { hours, slots: slotsFromHours(hours) }
    }
    days[date] = byGroup
  }
  const todayStamp = fact?.today
  return {
    today: todayStamp ? dateInKyiv(todayStamp) : null,
    updatedAt: fact?.update ?? null,
    days,
  }
}

function selectCities(streetsByCity, query) {
  const needle = normName(query)
  const names = Object.keys(streetsByCity)
  const exact = names.filter((name) => normName(name) === needle)
  if (exact.length) return exact
  return names.filter((name) => normName(name).includes(needle))
}

/** Set identity — order of multi groups does not count as a change. */
function groupsKey(row) {
  const groups = row?.groups?.length ? [...row.groups].sort() : []
  return groups.join('|')
}

function groupsLabel(row) {
  return row?.groups?.length ? row.groups.join('|') : ''
}

/**
 * Compare previous SQLite rows with a fresh getHomeNum answer.
 * Reordering the same multi-group set is ignored.
 */
function collectGroupDrift(city, street, previous, next) {
  if (!previous?.length) return []
  const before = new Map(previous.map((row) => [String(row.house), row]))
  const rows = []
  for (const row of next) {
    const house = String(row.house)
    const prev = before.get(house)
    if (!prev) continue
    if (groupsKey(prev) === groupsKey(row)) continue
    rows.push({
      city,
      street,
      house,
      groupsWas: groupsLabel(prev),
      groupsNow: groupsLabel(row),
    })
  }
  return rows
}

function summarizeGroupDrift(rows) {
  /** @type {Map<string, number>} */
  const byStreet = new Map()
  for (const row of rows) {
    const key = `${row.city}\n${row.street}`
    byStreet.set(key, (byStreet.get(key) || 0) + 1)
  }
  const streets = [...byStreet.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'uk'))
  return { streetCount: streets.length, streets }
}

function extractYiiCsrf(cookieValue) {
  const match = /i:1;s:\d+:"([^"]+)"/.exec(decodeURIComponent(cookieValue || ''))
  return match?.[1] || null
}

/** Yii2 Security::maskToken → base64url(mask + (mask XOR token)). */
function maskYiiCsrf(token) {
  const raw = Buffer.from(token, 'utf8')
  const mask = randomBytes(raw.length)
  const xored = Buffer.alloc(raw.length)
  for (let i = 0; i < raw.length; i += 1) xored[i] = mask[i] ^ raw[i]
  return Buffer.concat([mask, xored])
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '')
}

/**
 * Plain HTTP session: /ua/ajax + Yii2 CSRF.
 * HTML /ua/shutdowns may be Incapsula-challenged; AJAX usually is not.
 * Uses node:https (not undici fetch) — Imperva fingerprints Node fetch hard.
 */
class HttpSession {
  constructor(delayMs, stats) {
    this.delayMs = delayMs
    this.stats = stats
    this.jar = new Map()
    this.csrfRaw = null
    this.kind = 'http'
  }

  async start({ requireCookies = false } = {}) {
    const seeded = await loadBrowserCookieHeader()
    if (!seeded) {
      if (requireCookies) {
        throw new Error(
          'schedule: немає куків ДТЕК (meta.dtekCookie) — оновіть /admin/cookies',
        )
      }
      return
    }
    for (const [name, value] of parseCookieHeader(seeded.header)) {
      this.jar.set(name, value)
    }
    this.syncCsrfFromJar()
    console.log(
      `http: seeded ${this.jar.size} cookie(s) from ${seeded.source}` +
        (this.csrfRaw ? ' (CSRF ok)' : ' (no _csrf yet — bootstrap will set)'),
    )
  }

  syncCsrfFromJar() {
    const csrfCookie = [...this.jar.entries()].find(([name]) => name.startsWith('_csrf'))
    if (!csrfCookie) return
    const extracted = extractYiiCsrf(csrfCookie[1])
    if (extracted) this.csrfRaw = extracted
  }

  absorbCookies(setCookies, { status = 0, body = '' } = {}) {
    if (status === 403 || looksLikeWafBody(body)) return
    for (const raw of setCookies || []) {
      const part = String(raw).split(';')[0]
      const eq = part.indexOf('=')
      if (eq === -1) continue
      const name = part.slice(0, eq).trim()
      const value = part.slice(eq + 1).trim()
      if (/^(visid_incap_|incap_ses_|nlbi_|incap_wrt_)/i.test(name)) continue
      this.jar.set(name, value)
    }
    this.syncCsrfFromJar()
  }

  cookieHeader() {
    return [...this.jar.entries()].map(([key, value]) => `${key}=${value}`).join('; ')
  }

  ajaxHeaders(extra = {}) {
    const headers = {
      'User-Agent': HTTP_UA,
      Accept: 'application/json, text/javascript, */*; q=0.01',
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'X-Requested-With': 'XMLHttpRequest',
      Referer: PAGE,
      Origin: 'https://www.dtek-dnem.com.ua',
      ...extra,
    }
    const cookie = this.cookieHeader()
    if (cookie) headers.Cookie = cookie
    return headers
  }

  /**
   * HTML /ua/shutdowns often gets an Incapsula captcha without a browser session.
   * Soft-fail: never absorb WAF Set-Cookie. Send seeded DTEK_COOKIE when present
   * (same jar as street-outages / dump:cookies). CSRF still comes from AJAX.
   */
  async warmup() {
    try {
      const headers = {
        'User-Agent': HTTP_UA,
        Accept: 'text/html,application/xhtml+xml',
      }
      const cookie = this.cookieHeader()
      if (cookie) headers.Cookie = cookie
      const res = await dtekHttpsRequest(PAGE, {
        method: 'GET',
        headers,
        timeoutMs: 30_000,
      })
      this.stats.requests += 1
      if (res.status === 403 || looksLikeWafBody(res.text)) {
        console.warn(
          `http: HTML warmup got WAF/captcha (HTTP ${res.status}) — keep seeded cookies, try AJAX-only`,
        )
        return false
      }
      this.absorbCookies(res.setCookies, { status: res.status, body: res.text })
      return true
    } catch (error) {
      console.warn(`http: HTML warmup failed (${error.message}) — try AJAX-only`)
      return false
    }
  }

  async bootstrapCsrf() {
    // Keep browser-seeded Imperva cookies; stripping them causes 403 on this host.
    let lastBlocked = null
    for (let attempt = 1; attempt <= 10; attempt += 1) {
      if (attempt > 1) {
        const seeded = await loadBrowserCookieHeader()
        if (seeded) {
          for (const [name, value] of parseCookieHeader(seeded.header)) {
            this.jar.set(name, value)
          }
          this.syncCsrfFromJar()
        }
      }
      const res = await dtekHttpsRequest(AJAX, {
        method: 'POST',
        headers: this.ajaxHeaders(),
        body: new URLSearchParams({ method: 'getStreets' }),
        timeoutMs: 30_000,
      })
      this.stats.requests += 1
      const bootBlock = classifyDtekBlock(res.text, res.status)
      if (bootBlock.waf) {
        lastBlocked = dtekBlockedError(
          bootBlock.geo
            ? `http: geo/IP block Error 15 during CSRF (HTTP ${res.status})`
            : `http: blocked during CSRF bootstrap (HTTP ${res.status})`,
          { geo: bootBlock.geo },
        )
        await sleep(150 + Math.floor(Math.random() * 200))
        continue
      }
      this.absorbCookies(res.setCookies, { status: res.status, body: res.text })
      if (!this.csrfRaw) {
        throw dtekBlockedError('http: CSRF cookie missing after bootstrap POST')
      }
      return
    }
    throw lastBlocked || dtekBlockedError('http: blocked during CSRF bootstrap')
  }

  async rawPost(method, fields, { csrf } = {}) {
    const token = csrf || (this.csrfRaw ? maskYiiCsrf(this.csrfRaw) : null)
    if (!token) throw new Error('http: no CSRF token')
    const body = new URLSearchParams()
    body.set('method', method)
    body.set('_csrf', token)
    for (const [index, field] of fields.entries()) {
      body.append(`data[${index}][name]`, field.name)
      body.append(`data[${index}][value]`, field.value ?? '')
    }
    const res = await dtekHttpsRequest(AJAX, {
      method: 'POST',
      headers: this.ajaxHeaders({ 'X-CSRF-Token': token }),
      body,
      timeoutMs: 60_000,
    })
    this.absorbCookies(res.setCookies, { status: res.status, body: res.text })
    this.stats.requests += 1
    let json = null
    try {
      json = JSON.parse(res.text)
    } catch {
      json = null
    }
    return {
      status: res.status,
      json,
      text: json ? '' : res.text.slice(0, 180),
      csrf: token,
    }
  }

  async post(method, fields, { allowFail = false } = {}) {
    await sleep(this.delayMs)
    let answer = await this.rawPost(method, fields)
    if (answer.status === 400 || answer.status === 403) {
      // One CSRF refresh only — and with the same pause (old code retried instantly).
      await sleep(this.delayMs)
      this.csrfRaw = null
      await this.bootstrapCsrf()
      await sleep(this.delayMs)
      answer = await this.rawPost(method, fields)
      const block = classifyDtekBlock(answer.text, answer.status)
      if (block.waf) {
        throw dtekBlockedError(
          block.geo
            ? `http: geo/IP block Error 15 on ${method} (HTTP ${answer.status})`
            : `http: blocked on ${method} (HTTP ${answer.status})`,
          { geo: block.geo },
        )
      }
    }
    if (!answer?.json?.result) {
      this.stats.errors += 1
      if (allowFail) return null
      const detail = answer?.json ? JSON.stringify(answer.json).slice(0, 180) : answer?.text
      const error = new Error(`ajax ${method} HTTP ${answer?.status} ${detail}`)
      error.status = answer?.status
      throw error
    }
    return answer.json
  }

  /**
   * Probe order: config places first, then largest street books.
   * Tiny villages often answer getHomeNum with {"result":false,"text":"Error"} — never fatal alone.
   */
  probeCities(streets) {
    const available = Object.keys(streets).filter(
      (name) => Array.isArray(streets[name]) && streets[name].length,
    )
    const preferred = []
    const seen = new Set()
    for (const place of getEnabledPlaces()) {
      for (const name of place.dtekCities || []) {
        if (!streets[name]?.length || seen.has(name)) continue
        seen.add(name)
        preferred.push(name)
      }
    }
    const rest = available
      .filter((name) => !seen.has(name))
      .sort((a, b) => streets[b].length - streets[a].length || a.localeCompare(b, 'uk'))
    return { preferred, cities: [...preferred, ...rest] }
  }

  /**
   * Pull fact via one getHomeNum. DTEK has no schedule-only method — fact rides on getHomeNum.
   * scheduleOnly: at most 2 tries (1 street per city), never a street crawl.
   */
  async openPage({ scheduleOnly = false } = {}) {
    await this.warmup()
    await this.bootstrapCsrf()
    const streetsRes = await this.post('getStreets', [])
    const streets = streetsRes.streets
    if (!streets || typeof streets !== 'object') {
      throw new Error('http: getStreets returned no street book')
    }
    const { preferred, cities } = this.probeCities(streets)
    if (!cities.length) throw new Error('http: street book is empty')

    if (scheduleOnly) {
      return this.fetchScheduleFact(streets, preferred.length ? preferred : cities.slice(0, 2))
    }

    // houses/all: may need a few fallbacks when tiny villages reject getHomeNum.
    const probeCities = cities.slice(0, Math.min(cities.length, Math.max(preferred.length, 1) + 40))
    let lastError = null
    let attempts = 0
    for (const city of probeCities) {
      for (const street of (streets[city] || []).slice(0, 8)) {
        attempts += 1
        try {
          const home = await this.post(
            'getHomeNum',
            [
              { name: 'city', value: city },
              { name: 'street', value: street },
              { name: 'house_num', value: '' },
              { name: 'updateFact', value: FORCE_UPDATE_FACT },
            ],
            { allowFail: true },
          )
          if (home?.fact) {
            if (factHasScheduleData(home.fact)) {
              return {
                streets,
                fact: home.fact,
                preset: { time_type: home.preset?.time_type },
              }
            }
            console.warn(
              `http: fact without slots after ${attempts} try(ies); stop probe, keep previous schedule`,
            )
            return {
              streets,
              fact: null,
              preset: { time_type: home.preset?.time_type },
              emptyFact: home.fact,
            }
          }
          lastError = home
            ? `getHomeNum ${city} / ${street}: no fact`
            : `getHomeNum ${city} / ${street}: rejected`
        } catch (error) {
          if (isBlockedError(error)) throw error
          lastError = `getHomeNum ${city} / ${street}: ${error.message}`
        }
      }
    }
    console.warn(
      `http: schedule probe missed after ${attempts} tries (${lastError || 'unknown'}); street book kept`,
    )
    return { streets, fact: null, preset: {} }
  }

  /** One street per city, max 2 cities — enough to lift fact for dump:schedule. */
  async fetchScheduleFact(streets, cityList) {
    let lastError = null
    let attempts = 0
    for (const city of cityList.slice(0, 2)) {
      const street = (streets[city] || [])[0]
      if (!street) continue
      attempts += 1
      try {
        const home = await this.post(
          'getHomeNum',
          [
            { name: 'city', value: city },
            { name: 'street', value: street },
            { name: 'house_num', value: '' },
            { name: 'updateFact', value: FORCE_UPDATE_FACT },
          ],
          { allowFail: true },
        )
        if (home?.fact) {
          if (factHasScheduleData(home.fact)) {
            console.log(`http: schedule fact from ${city} / ${street}`)
            return {
              streets,
              fact: home.fact,
              preset: { time_type: home.preset?.time_type },
            }
          }
          console.warn(
            `http: fact without slots (${city} / ${street}); keep previous schedule`,
          )
          return {
            streets,
            fact: null,
            preset: { time_type: home.preset?.time_type },
            emptyFact: home.fact,
          }
        }
        lastError = home
          ? `getHomeNum ${city} / ${street}: no fact`
          : `getHomeNum ${city} / ${street}: rejected`
      } catch (error) {
        if (isBlockedError(error)) throw error
        lastError = `getHomeNum ${city} / ${street}: ${error.message}`
      }
    }
    console.warn(
      `http: schedule fact missed after ${attempts} getHomeNum (${lastError || 'unknown'}); street book kept`,
    )
    return { streets, fact: null, preset: {} }
  }

  async close() {
    this.jar.clear()
    this.csrfRaw = null
  }
}

async function openSession(delayMs, stats, { scheduleOnly = false } = {}) {
  const session = new HttpSession(delayMs, stats)
  await session.start({ requireCookies: scheduleOnly })
  const assigned = await session.openPage({ scheduleOnly })
  return { session, assigned }
}

/** CSRF + getStreets only (no schedule probe). For admin city search on empty DB. */
export async function fetchDtekStreetBook({ delayMs = 200 } = {}) {
  const stats = { requests: 0, streetQueries: 0, errors: 0 }
  const session = new HttpSession(delayMs, stats)
  try {
    await session.start()
    await session.warmup()
    await session.bootstrapCsrf()
    const streetsRes = await session.post('getStreets', [])
    const streets = streetsRes.streets
    if (!streets || typeof streets !== 'object') {
      throw new Error('http: getStreets returned no street book')
    }
    return streets
  } finally {
    await session.close()
  }
}

function rememberPage(state, assigned) {
  const streets = assigned.streets
  if (!streets || typeof streets !== 'object') {
    throw new Error('street book missing on the page')
  }
  state.streetsByCity = streets
  if (assigned.preset?.time_type) state.legend = assigned.preset.time_type
  if (assigned.fact && factHasScheduleData(assigned.fact)) {
    state.schedule = buildSchedule(assigned.fact)
    state.meta.scheduleUpdatedAt = state.schedule.updatedAt
    state.meta.today = state.schedule.today
  }
  state.meta.updatedAt = new Date().toISOString()
}

function hasCachedSchedule(state) {
  return Boolean(state?.schedule?.today && state?.schedule?.updatedAt)
}

function housesFromAnswer(answer) {
  const data = answer?.data
  if (!data || typeof data !== 'object' || Array.isArray(data)) return []
  const keys = Object.keys(data)
  if (keys.length === 1 && keys[0] === '-') return []
  return keys.map((house) => {
    const row = data[house] ?? {}
    const groups = Array.isArray(row.sub_type_reason)
      ? row.sub_type_reason.filter(Boolean)
      : []
    return {
      house,
      groups,
      group: groups[0] ?? null,
      multi: groups.length > 1,
      subType: row.sub_type || null,
      start: row.start_date || null,
      end: row.end_date || null,
    }
  })
}

async function dumpHouses(state, session, cities, opts) {
  const done = new Set(state.doneStreets)
  const jobs = []
  for (const city of cities) {
    const streets = state.streetsByCity[city] ?? []
    for (const street of streets) {
      const key = streetKey(city, street)
      if (!done.has(key)) jobs.push({ city, street, key })
    }
  }
  if (opts.maxStreets) jobs.splice(opts.maxStreets)

  let finished = [...done].filter((key) => cities.includes(key.split('\n')[0])).length
  const total = finished + jobs.length
  let houses = countHouses(state)
  /** @type {{ city: string, street: string, house: string, groupsWas: string, groupsNow: string }[]} */
  const driftRows = []
  console.log(
    `dtek houses: cities=${cities.length}, todo=${jobs.length}, already done=${finished}, houses=${houses}`,
  )

  let n = 0
  for (const job of jobs) {
    n += 1
    const label = `${job.city} · ${job.street || '(без вулиці)'}`
    writeStatus(`dtek ${finished}/${total} · ${label} · houses=${houses}`)
    const fields = [
      { name: 'city', value: job.city },
      { name: 'street', value: job.street },
      { name: 'house_num', value: '' },
      { name: 'updateFact', value: state.meta.scheduleUpdatedAt ?? '' },
    ]
    let answer
    try {
      answer = await session.post('getHomeNum', fields, { allowFail: true })
    } catch (error) {
      if (isBlockedError(error)) {
        statusWarn(`dtek blocked (${error.message}) — stop houses walk`)
      }
      throw error
    }
    if (!answer) {
      // Soft API Error — try one reopen, then skip this street (do not abort the dump).
      statusWarn(`dtek ${label}: rejected, reopening session`)
      try {
        const assigned = await session.openPage()
        rememberPage(state, assigned)
        answer = await session.post('getHomeNum', fields, { allowFail: true })
      } catch (error) {
        if (isBlockedError(error)) {
          statusWarn(`dtek blocked on reopen (${error.message}) — stop houses walk`)
          throw error
        }
        statusWarn(`dtek ${label}: reopen failed (${error.message}), skip`)
        continue
      }
      if (!answer) {
        statusWarn(`dtek ${label}: still rejected, skip`)
        continue
      }
    }
    state.stats.streetQueries += 1
    const rows = housesFromAnswer(answer)
    const drifted = collectGroupDrift(job.city, job.street, state.housesByStreet[job.key], rows)
    if (drifted.length) {
      driftRows.push(...drifted)
      statusWarn(
        `group-drift: ${label} · ${drifted.length} house(s) · ${drifted
          .slice(0, 5)
          .map((row) => `${row.house}: ${row.groupsWas || '∅'} → ${row.groupsNow || '∅'}`)
          .join('; ')}`,
      )
    }
    state.housesByStreet[job.key] = rows
    done.add(job.key)
    state.doneStreets = [...done]
    finished += 1
    houses += rows.length
    writeStatus(
      `dtek ${finished}/${total} · ${label} · +${rows.length} · houses=${houses}`,
    )
    if (n % 10 === 0) {
      state.meta.updatedAt = new Date().toISOString()
      await saveCheckpoint(state)
      if (!process.stdout.isTTY) {
        console.log(`dtek: ${finished}/${total} streets, houses=${houses}`)
      }
    }
  }

  state.doneStreets = [...done]
  state.meta.updatedAt = new Date().toISOString()
  await saveCheckpoint(state)
  if (n > 0) bumpHousesRevision(getDb(resolveSqlitePath()))
  finishStatus(`dtek houses done: ${finished}/${total} streets, houses=${countHouses(state)}`)

  if (!driftRows.length) {
    console.log('group-drift: no set changes (multi-group reorders ignored)')
    return
  }
  const summary = summarizeGroupDrift(driftRows)
  console.log(
    `group-drift: ${driftRows.length} house(s) on ${summary.streetCount} street(s) (download from admin job list)`,
  )
  for (const [key, count] of summary.streets.slice(0, 40)) {
    const [city, street] = key.split('\n')
    console.log(`  ${city} · ${street || '(без вулиці)'}: ${count}`)
  }
  if (summary.streets.length > 40) {
    console.log(`  … +${summary.streets.length - 40} more streets`)
  }
  // Parent job runner stores this in job_runs.result_json → CSV download, no disk file.
  console.log(`GROUP_DRIFT_JSON ${JSON.stringify(driftRows)}`)
}

function countHouses(state) {
  let n = 0
  for (const list of Object.values(state.housesByStreet)) n += list.length
  return n
}

function buildExport(state) {
  const addresses = []
  const byGroup = {}

  const keys = Object.keys(state.housesByStreet).sort((a, b) =>
    a.localeCompare(b, 'uk'),
  )
  for (const key of keys) {
    const [city, street] = key.split('\n')
    const houses = [...state.housesByStreet[key]].sort((a, b) =>
      String(a.house).localeCompare(String(b.house), 'uk', { numeric: true }),
    )
    for (const row of houses) {
      const address = {
        city,
        street,
        house: row.house,
        group: row.group,
        groups: row.groups,
        multi: row.multi,
        subType: row.subType,
        start: row.start,
        end: row.end,
      }
      addresses.push(address)
      const buckets = row.groups.length ? row.groups : [null]
      for (const group of buckets) {
        const id = group ?? '(none)'
        if (!byGroup[id]) {
          byGroup[id] = { group, housesCount: 0, cities: {} }
        }
        const bucket = byGroup[id]
        bucket.housesCount += 1
        if (!bucket.cities[city]) bucket.cities[city] = { streets: {} }
        if (!bucket.cities[city].streets[street]) {
          bucket.cities[city].streets[street] = { houses: [] }
        }
        bucket.cities[city].streets[street].houses.push(row.house)
      }
    }
  }

  const cities = new Set(addresses.map((row) => row.city))
  return {
    meta: {
      ...state.meta,
      exportedAt: new Date().toISOString(),
      cities: [...cities].sort((a, b) => a.localeCompare(b, 'uk')),
      streetsCount: Object.keys(state.housesByStreet).length,
      housesCount: addresses.length,
      groupsCount: Object.keys(byGroup).filter((key) => key !== '(none)').length,
    },
    stats: state.stats,
    legend: state.legend,
    schedule: state.schedule,
    byGroup,
    addresses,
  }
}

async function exportResult(state) {
  const payload = buildExport(state)
  await mkdir(DATA_DIR, { recursive: true })
  const out = resultPath()
  await writeFile(out, JSON.stringify(payload, null, 2))
  console.log(
    `wrote ${out} (groups=${payload.meta.groupsCount}, houses=${payload.meta.housesCount}, today=${payload.schedule?.today ?? '?'})`,
  )
  return out
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const wantsStatus = opts.phase === 'status'
  const wantsHouses = opts.phase === 'all' || opts.phase === 'houses'
  const wantsPage = opts.phase === 'all' || opts.phase === 'houses' || opts.phase === 'schedule'

  await mkdir(DATA_DIR, { recursive: true })
  let state = (await loadCheckpoint()) || emptyState()
  state.stats ??= { requests: 0, streetQueries: 0, errors: 0 }

  // Config places unless --city=… (ad-hoc substring outside the registry).
  const usingConfig = !opts.city
  const selectedPlaces = usingConfig
    ? resolvePlaces(opts.place || 'all')
    : []

  if (wantsStatus) {
    printStatus(state, selectedPlaces.length ? selectedPlaces : getEnabledPlaces())
    return
  }

  applyReset(state, opts.reset)
  if (opts.redo) {
    if (!usingConfig || !selectedPlaces.length) {
      throw new Error('--redo needs config places (omit --city, use --place=… or default all)')
    }
    redoPlaces(state, selectedPlaces)
    await saveCheckpoint(state)
  }

  let session = null
  let fetchStatus = { ok: false, blocked: false, reason: null }
  try {
    if (wantsPage) {
      let opened
      try {
        opened = await openSession(opts.delayMs, state.stats, {
          scheduleOnly: opts.phase === 'schedule',
        })
      } catch (error) {
        const blocked = isBlockedError(error)
        fetchStatus = {
          ok: false,
          blocked,
          reason: error.message,
        }
        // phase=schedule must fail visibly (missing/stale cookies, WAF) — never ok/unchanged on cache.
        if (
          opts.phase === 'schedule' ||
          wantsHouses ||
          !hasCachedSchedule(state) ||
          !Object.keys(state.streetsByCity || {}).length
        ) {
          writeFetchStatus(fetchStatus)
          if (opts.phase === 'schedule' && blocked) {
            throw new Error(
              `schedule: куки скисли / WAF — ${error.message}`,
            )
          }
          throw error
        }
        console.warn(
          `http: live session failed (${error.message}); keeping sqlite schedule ${state.schedule.updatedAt}`,
        )
        opened = null
      }
      if (opened) {
        session = opened.session
        rememberPage(state, opened.assigned)
        if (opened.assigned.fact && factHasScheduleData(opened.assigned.fact)) {
          fetchStatus = { ok: true, blocked: false, reason: null }
        } else if (opened.assigned.emptyFact) {
          fetchStatus = {
            ok: false,
            blocked: false,
            reason: 'fact without slots',
          }
          if (opts.phase === 'schedule' || !hasCachedSchedule(state)) {
            writeFetchStatus(fetchStatus)
            throw new Error(
              opts.phase === 'schedule'
                ? 'schedule: live fact без слотів (куки/сесія?)'
                : 'http: live fact has no slots and sqlite has none',
            )
          }
          console.warn(
            `http: fact without slots; keeping sqlite schedule ${state.schedule.updatedAt}`,
          )
        } else if (!opened.assigned.fact) {
          fetchStatus = {
            ok: false,
            blocked: false,
            reason: 'no live fact',
          }
          if (opts.phase === 'schedule' || !hasCachedSchedule(state)) {
            writeFetchStatus(fetchStatus)
            throw new Error(
              opts.phase === 'schedule'
                ? 'schedule: не отримано live fact — перевірте куки на /admin/cookies'
                : 'http: no live schedule and sqlite has none',
            )
          }
          console.warn(
            `http: no live fact from probe; keeping sqlite schedule ${state.schedule.updatedAt}`,
          )
        }
        await saveCheckpoint(state)
      }
      if (opts.phase === 'schedule' && !fetchStatus.ok) {
        writeFetchStatus(fetchStatus)
        throw new Error(
          fetchStatus.blocked
            ? `schedule: куки скисли / WAF (${fetchStatus.reason})`
            : `schedule: не вдалося оновити графік (${fetchStatus.reason || 'unknown'})`,
        )
      }
      writeFetchStatus(fetchStatus)
      const cityCount = Object.keys(state.streetsByCity).length
      const streetCount = Object.values(state.streetsByCity).reduce(
        (n, list) => n + list.length,
        0,
      )
      console.log(
        `http: cities=${cityCount}, streets=${streetCount}, today=${state.schedule.today}, schedule=${state.schedule.updatedAt}` +
          `${fetchStatus.blocked ? ' (blocked)' : fetchStatus.ok ? '' : ' (no fresh fact)'}`,
      )

      if (wantsHouses) {
        let cities = []
        let placesForDump = selectedPlaces

        if (usingConfig) {
          const coverage = printStatus(state, selectedPlaces)
          // Default: only incomplete places. --redo / --reset=houses already cleared done → all selected pending.
          placesForDump = opts.redo || opts.reset === 'houses' || opts.reset === 'all'
            ? selectedPlaces
            : coverage.pending.map((row) => row.place)

          if (!placesForDump.length) {
            console.log('nothing to dump: all selected places are complete (use --redo to re-walk)')
          } else {
            console.log(
              `dump places: ${placesForDump.map((place) => place.id).join(', ')} (from ${PLACES_CONFIG_PATH})`,
            )
            const { matched, missing } = dtekCitiesForPlaces(state.streetsByCity, placesForDump)
            if (missing.length) {
              console.warn(`place: no DTEK names found for ${missing.join(', ')}`)
            }
            cities = matched
          }
        } else {
          cities = selectCities(state.streetsByCity, opts.city)
        }

        if (placesForDump.length || !usingConfig) {
          if (!cities.length) {
            throw new Error(
              usingConfig
                ? `no DTEK cities for places ${placesForDump.map((place) => place.id).join(',') || '(none)'}`
                : `no city matched ${JSON.stringify(opts.city)}`,
            )
          }
          const queued = cities.reduce(
            (n, city) => n + (state.streetsByCity[city]?.length ?? 0),
            0,
          )
          console.log(
            `match ${cities.length} ${cities.length === 1 ? 'city' : 'cities'} (${queued} streets): ${cities.join(', ')}`,
          )
          await dumpHouses(state, session, cities, opts)
        }
      }
    }

    if (opts.phase === 'export') {
      await exportResult(state)
    }
    if (usingConfig && wantsHouses) {
      printStatus(state, selectedPlaces.length ? selectedPlaces : getEnabledPlaces())
    }
    console.log('stats', state.stats)
  } finally {
    await session?.close()
  }

}

const isDirectRun =
  Boolean(process.argv[1]) && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1])

if (isDirectRun) {
  main().catch((error) => {
    console.error(error)
    process.exit(1)
  })
}
