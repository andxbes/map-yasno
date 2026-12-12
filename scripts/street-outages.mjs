/**
 * Live per-street outages from DTEK getHomeNum, for the map click proxy.
 * Prefers one street-book alias (word-order twin only if needed).
 * In-memory cache + in-flight coalesce (default 10 min) so many clients share one DTEK hit.
 *
 * One shared DtekSession: all upstream posts are serialized (parallel clicks otherwise
 * race the cookie jar → first OK, next WAF).
 */
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { getDb, getOutageCache, loadStateFromDb, setOutageCache } from '../lib/db/index.ts'
import { loadProjectEnvSync } from '../lib/env.ts'
import { ENV_LOCAL_PATH, resolveSqlitePath } from '../lib/paths.ts'
import { dtekHttpsRequest } from './dtek-http.mjs'
import { classifyDtekBlock, dtekBlockedError, looksLikeWafBody } from './dtek-waf.mjs'
import { PLACES } from './places.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SERVE_ENV_PATH = ENV_LOCAL_PATH
loadProjectEnvSync()

const PAGE = 'https://www.dtek-dnem.com.ua/ua/shutdowns'
const AJAX = 'https://www.dtek-dnem.com.ua/ua/ajax'
const HTTP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
const COOKIE_FILE = path.join(ROOT, 'config', 'dtek.cookies')

const CACHE_MS = Math.max(
  60_000,
  Number(process.env.STREET_OUTAGE_CACHE_MS || 10 * 60_000),
)
/** How long to remember failures / WAF so clients cannot retry-storm upstream. */
const NEGATIVE_CACHE_MS = Math.max(
  15_000,
  Number(process.env.STREET_OUTAGE_NEGATIVE_CACHE_MS || 60_000),
)
/**
 * Parallel getHomeNum slots. Default 1 — one Imperva jar; >1 without a mutex
 * used to race cookies (first click OK, next WAF). Mutex still serializes posts.
 */
const MAX_UPSTREAM = Math.max(1, Number(process.env.STREET_OUTAGE_MAX_UPSTREAM || 1))
const MAX_ALIASES = Math.max(1, Number(process.env.STREET_OUTAGE_MAX_ALIASES || 4))
const MAX_CACHE_ENTRIES = Math.max(50, Number(process.env.STREET_OUTAGE_MAX_CACHE || 400))

const STREET_TYPE_CANON = {
  вулиця: 'вул',
  вул: 'вул',
  проспект: 'просп',
  просп: 'просп',
  провулок: 'пров',
  пров: 'пров',
  бульвар: 'бул',
  бул: 'бул',
  площа: 'пл',
  пл: 'пл',
  майдан: 'пл',
  шосе: 'шосе',
  набережна: 'наб',
  наб: 'наб',
  узвіз: 'узв',
  узв: 'узв',
  тупик: 'туп',
  туп: 'туп',
  проїзд: 'проїзд',
  алея: 'алея',
  квартал: 'квартал',
}

/** @type {Map<string, { at: number, ttl: number, payload?: object, error?: Error }>} */
const cache = new Map()
/** @type {Map<string, Promise<object>>} */
const inflight = new Map()

/** @type {DtekSession | null} */
let session = null
/** @type {{ at: number, streetsByCity: Record<string, string[]> } | null} */
let streetBook = null

/** Serialize all DTEK session I/O (shared jar). */
let sessionChain = Promise.resolve()

function withSessionLock(fn) {
  const run = sessionChain.then(fn, fn)
  sessionChain = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

let upstreamActive = 0
/** @type {(() => void)[]} */
const upstreamWait = []

function acquireUpstream() {
  if (upstreamActive < MAX_UPSTREAM) {
    upstreamActive += 1
    return Promise.resolve()
  }
  return new Promise((resolve) => {
    upstreamWait.push(() => {
      upstreamActive += 1
      resolve()
    })
  })
}

function releaseUpstream() {
  upstreamActive = Math.max(0, upstreamActive - 1)
  const next = upstreamWait.shift()
  if (next) next()
}

function pruneCache(now = Date.now()) {
  for (const [key, entry] of cache) {
    if (now - entry.at >= entry.ttl) cache.delete(key)
  }
  if (cache.size <= MAX_CACHE_ENTRIES) return
  const oldest = [...cache.entries()].sort((a, b) => a[1].at - b[1].at)
  for (const [key] of oldest.slice(0, cache.size - MAX_CACHE_ENTRIES)) {
    cache.delete(key)
  }
}

function rememberOk(key, payload) {
  pruneCache()
  cache.set(key, { at: Date.now(), ttl: CACHE_MS, payload })
  try {
    setOutageCache(key, payload, { ok: true, ttlMs: CACHE_MS }, getDb(resolveSqlitePath()))
  } catch {
    // optional persistence
  }
}

function rememberErr(key, error) {
  pruneCache()
  cache.set(key, { at: Date.now(), ttl: NEGATIVE_CACHE_MS, error })
  try {
    setOutageCache(
      key,
      { message: error?.message || String(error) },
      { ok: false, ttlMs: NEGATIVE_CACHE_MS },
      getDb(resolveSqlitePath()),
    )
  } catch {
    // optional
  }
}

function readPersistentCache(key) {
  try {
    const hit = getOutageCache(key, getDb(resolveSqlitePath()))
    if (!hit) return null
    if (!hit.ok) {
      return { at: Date.now(), ttl: NEGATIVE_CACHE_MS, error: new Error(hit.payload?.message || 'cached error') }
    }
    return { at: Date.now(), ttl: CACHE_MS, payload: hit.payload }
  } catch {
    return null
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

function normName(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/['’ʼ`]/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
}

function streetParts(value) {
  let text = String(value || '')
    .toLowerCase()
    .replace(/['’ʼ`]/g, "'")
  text = text.replace(/(\d+)\s*-\s*([йяєї])/gu, '$1$2')
  text = text.replace(/[-./]+/g, ' ')
  text = text.replace(/[^\p{L}\p{N}\s']/gu, ' ')
  const raw = text
    .split(/\s+/)
    .map((word) => word.replace(/'/g, ''))
    .filter(Boolean)

  let type = ''
  const words = []
  for (const word of raw) {
    if (STREET_TYPE_CANON[word]) {
      if (!type) type = STREET_TYPE_CANON[word]
      continue
    }
    if (word === 'ім' || word === 'імені') continue
    words.push(word)
  }

  const ordinals = words
    .filter((word) => /^\d+[йяєї]?$/u.test(word))
    .map((word) => word.replace(/[яєї]/u, 'й'))
    .sort()
    .join('|')
  const stems = [
    ...new Set(
      words
        .filter((word) => !/^\d+[йяєї]?$/u.test(word))
        .map((word) =>
          word
            .replace(/(ського|ському|ською|ський|ська|ське)$/u, 'ськ')
            .replace(/(цького|цькому|цькою|цький|цька|цьке)$/u, 'цьк')
            .replace(/(ого|ому|ою|ої|ий|ій|а|я|е|у|і)$/u, ''),
        )
        .filter((word) => word.length >= 3),
    ),
  ].sort((a, b) => a.localeCompare(b, 'uk'))

  return { type, ordinals, stems }
}

function streetsCompatible(a, b) {
  if (a.ordinals !== b.ordinals) return false
  if (!a.stems.length || !b.stems.length) return false
  if (a.type && b.type && a.type !== b.type) return false
  const [small, big] = a.stems.length <= b.stems.length ? [a.stems, b.stems] : [b.stems, a.stems]
  const bigSet = new Set(big)
  return small.every((stem) => bigSet.has(stem))
}

function normStreet(value) {
  const { type, ordinals, stems } = streetParts(value)
  return [type, ordinals, ...stems].filter(Boolean).join(' ')
}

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

/** Always prefer fresh DTEK_COOKIE from serve.env (dump:cookies without map restart). */
function readDtekCookieFromServeEnvFile() {
  if (!existsSync(SERVE_ENV_PATH)) return ''
  try {
    const text = readFileSync(SERVE_ENV_PATH, 'utf8')
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed.startsWith('DTEK_COOKIE=') || trimmed.startsWith('#')) continue
      let value = trimmed.slice('DTEK_COOKIE='.length).trim()
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1)
      }
      return value.trim()
    }
  } catch {
    // optional
  }
  return ''
}

async function loadBrowserCookieHeader() {
  const fromFile = readDtekCookieFromServeEnvFile()
  if (fromFile) {
    process.env.DTEK_COOKIE = fromFile
    return { source: 'DTEK_COOKIE', header: fromFile }
  }
  const fromEnv = String(process.env.DTEK_COOKIE || '').trim()
  if (fromEnv) return { source: 'DTEK_COOKIE', header: fromEnv }
  try {
    const lines = (await readFile(COOKIE_FILE, 'utf8'))
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'))
    const header = lines.join('; ').trim()
    if (header) return { source: path.relative(ROOT, COOKIE_FILE), header }
  } catch {
    // optional
  }
  return null
}

function extractYiiCsrf(cookieValue) {
  const match = /i:1;s:\d+:"([^"]+)"/.exec(decodeURIComponent(cookieValue || ''))
  return match?.[1] || null
}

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

class DtekSession {
  constructor() {
    this.jar = new Map()
    this.csrfRaw = null
    this.ready = false
  }

  reset() {
    this.jar.clear()
    this.csrfRaw = null
    this.ready = false
  }

  async seedFromEnv() {
    this.reset()
    const seeded = await loadBrowserCookieHeader()
    if (!seeded) return null
    for (const [name, value] of parseCookieHeader(seeded.header)) {
      this.jar.set(name, value)
    }
    this.syncCsrfFromJar()
    return seeded
  }

  async ensure() {
    if (this.ready && this.csrfRaw) return
    await this.seedFromEnv()
    await this.bootstrapCsrf()
    this.ready = true
  }

  syncCsrfFromJar() {
    const csrfCookie = [...this.jar.entries()].find(([name]) => name.startsWith('_csrf'))
    if (!csrfCookie) return
    const extracted = extractYiiCsrf(csrfCookie[1])
    if (extracted) this.csrfRaw = extracted
  }

  /**
   * Skip WAF bodies. Keep app cookies (_csrf etc.) from clean Set-Cookie.
   * Never absorb Node-issued Imperva crumbs (unsolved → 403), but do not
   * delete browser-seeded incap_ses / visid_incap from DTEK_COOKIE — street
   * live and dump:schedule both need those.
   */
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

  async bootstrapCsrf({ maxAttempts = 10 } = {}) {
    // Imperva may 403 a few times on OpenSSL TLS — retry.
    // Yii often answers the first getStreets with HTTP 400 + Set-Cookie _csrf
    // (no token yet) — that is success for cookie bootstrap, not a hard fail.
    // Keep browser-seeded incap_* / visid_* cookies: stripping them → instant 403
    // on hosts where only a real Chrome session clears Imperva (this machine).
    // absorbCookies already refuses Node-issued Imperva crumbs.
    const attempts = Math.max(1, Math.min(10, Number(maxAttempts) || 10))
    let lastBlocked = null
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      if (attempt > 1) {
        // Refresh seed in case a failed attempt cleared csrf; keep Imperva jar.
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
      const text = res.text
      if (process.env.DTEK_DEBUG) {
        console.error(
          `csrf attempt ${attempt}: HTTP ${res.status}` +
            ` waf=${looksLikeWafBody(text)}` +
            ` set=${res.setCookies.map((c) => c.split('=')[0]).join(',')}`,
        )
      }
      const bootBlock = classifyDtekBlock(text, res.status)
      if (bootBlock.waf) {
        lastBlocked = dtekBlockedError(
          bootBlock.geo
            ? `dtek geo/IP block Error 15 during CSRF (HTTP ${res.status})`
            : `dtek blocked during CSRF (HTTP ${res.status})`,
          { geo: bootBlock.geo },
        )
        await sleep(150 + Math.floor(Math.random() * 200))
        continue
      }
      this.absorbCookies(res.setCookies, { status: res.status, body: text })
      if (!this.csrfRaw) {
        throw dtekBlockedError('dtek CSRF cookie missing after bootstrap')
      }
      let json = null
      try {
        json = JSON.parse(text)
      } catch {
        json = null
      }
      if (json?.streets && typeof json.streets === 'object') {
        streetBook = { at: Date.now(), streetsByCity: json.streets }
        return
      }
      // Got _csrf via 400/HTML — confirm immediately (any pause → Imperva 403).
      const confirmed = await this.rawPost('getStreets', [])
      if (process.env.DTEK_DEBUG) {
        console.error(
          `csrf confirm: HTTP ${confirmed.status}` +
            ` waf=${looksLikeWafBody(confirmed.text)}` +
            ` result=${Boolean(confirmed.json?.result)}`,
        )
      }
      const confirmBlock = classifyDtekBlock(confirmed.text, confirmed.status)
      if (confirmBlock.waf) {
        lastBlocked = dtekBlockedError(
          confirmBlock.geo
            ? `dtek geo/IP block Error 15 during CSRF confirm (HTTP ${confirmed.status})`
            : `dtek blocked during CSRF confirm (HTTP ${confirmed.status})`,
          { geo: confirmBlock.geo },
        )
        this.csrfRaw = null
        continue
      }
      if (confirmed.json?.streets && typeof confirmed.json.streets === 'object') {
        streetBook = { at: Date.now(), streetsByCity: confirmed.json.streets }
      }
      return
    }
    throw lastBlocked || new Error('dtek blocked during CSRF')
  }

  async rawPost(method, fields) {
    const token = this.csrfRaw ? maskYiiCsrf(this.csrfRaw) : null
    if (!token) throw new Error('dtek: no CSRF token')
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
    const text = res.text
    this.absorbCookies(res.setCookies, { status: res.status, body: text })
    let json = null
    try {
      json = JSON.parse(text)
    } catch {
      json = null
    }
    return {
      status: res.status,
      json,
      // Keep enough prefix for WAF detection (_Incapsula_Resource is past ~200 chars).
      text: json ? '' : text.slice(0, 400),
      waf: res.status === 403 || looksLikeWafBody(text),
    }
  }

  async refreshCsrf() {
    this.reset()
    const seeded = await loadBrowserCookieHeader()
    if (seeded) {
      for (const [name, value] of parseCookieHeader(seeded.header)) {
        this.jar.set(name, value)
      }
      this.syncCsrfFromJar()
    }
    // Fail-fast recovery — a 10× CSRF hammer after one 403 burns the Imperva session.
    await this.bootstrapCsrf({ maxAttempts: 2 })
    this.ready = true
  }

  async post(method, fields, { allowFail = false } = {}) {
    // Keep upstream pacing light — long gaps after CSRF make Imperva re-challenge.
    await sleep(80)
    let answer = await this.rawPost(method, fields)
    const softFail =
      answer.status === 400 || answer.status === 403 || looksLikeWafBody(answer.text)
    if (softFail) {
      const wasWaf = answer.status === 403 || looksLikeWafBody(answer.text)
      await this.refreshCsrf()
      answer = await this.rawPost(method, fields)
      const block = classifyDtekBlock(answer.text, answer.status)
      if (block.waf) {
        this.reset()
        throw dtekBlockedError(
          block.geo
            ? `dtek geo/IP block Error 15 on ${method} (HTTP ${answer.status})`
            : `dtek blocked on ${method} (HTTP ${answer.status})`,
          { geo: block.geo },
        )
      }
      // CSRF 400 that survived refresh — do not treat as hard WAF for allowFail.
      if (wasWaf && (answer.status === 403 || looksLikeWafBody(answer.text))) {
        this.reset()
        throw dtekBlockedError(`dtek blocked on ${method} (HTTP ${answer.status})`)
      }
    }
    if (!answer?.json?.result) {
      if (allowFail) return null
      const detail = answer?.json ? JSON.stringify(answer.json).slice(0, 180) : answer?.text
      const error = new Error(`ajax ${method} HTTP ${answer?.status} ${detail}`)
      error.status = answer?.status
      throw error
    }
    return answer.json
  }
}

async function getSession() {
  if (!session) session = new DtekSession()
  try {
    await session.ensure()
  } catch (error) {
    session.reset()
    throw error
  }
  return session
}

async function loadStreetBook() {
  if (streetBook && Date.now() - streetBook.at < CACHE_MS) return streetBook.streetsByCity
  try {
    const state = loadStateFromDb(getDb(resolveSqlitePath()))
    if (state?.streetsByCity && typeof state.streetsByCity === 'object') {
      streetBook = { at: Date.now(), streetsByCity: state.streetsByCity }
      return streetBook.streetsByCity
    }
  } catch {
    // fall through to live getStreets
  }
  const s = await getSession()
  // bootstrapCsrf may already have filled streetBook via tokenized getStreets.
  if (streetBook?.streetsByCity && Date.now() - streetBook.at < CACHE_MS) {
    return streetBook.streetsByCity
  }
  const answer = await s.post('getStreets', [])
  const streets = answer?.streets
  if (!streets || typeof streets !== 'object') {
    throw new Error('dtek getStreets returned no street book')
  }
  streetBook = { at: Date.now(), streetsByCity: streets }
  return streets
}

/**
 * Map popups send place.label («Курилівка»), while DTEK streets live under
 * «смт …» / «с-ще …». Shortest loose match used to win and miss the street book.
 * Prefer place.dtekCities (+ streetDtekCities), then exact, then loose by size.
 */
function resolveCityKeys(streetsByCity, city) {
  const needle = normName(city)
  if (!needle) return []
  const names = Object.keys(streetsByCity)
  const known = new Set(names)
  /** @type {string[]} */
  const out = []
  const push = (name) => {
    if (!name || !known.has(name) || out.includes(name)) return
    out.push(name)
  }

  for (const place of PLACES) {
    if (normName(place.label) !== needle && place.id !== city) continue
    for (const name of place.dtekCities || []) push(name)
    for (const name of place.streetDtekCities || []) push(name)
  }

  for (const name of names) {
    if (normName(name) === needle) push(name)
  }

  const loose = names
    .filter((name) => {
      const n = normName(name)
      return n.includes(needle) || needle.includes(n)
    })
    .sort((a, b) => (streetsByCity[b]?.length || 0) - (streetsByCity[a]?.length || 0))
  for (const name of loose) push(name)

  return out
}

/** First city key that has a compatible street name in the DTEK book. */
function resolveCityAndStreet(streetsByCity, city, street) {
  const cityKeys = resolveCityKeys(streetsByCity, city)
  for (const cityKey of cityKeys) {
    const cityStreets = Array.isArray(streetsByCity[cityKey]) ? streetsByCity[cityKey] : []
    const aliases = resolveStreetAliases(cityStreets, street)
    if (aliases.length) return { cityKey, aliases, cityKeys }
  }
  return { cityKey: cityKeys[0] || null, aliases: [], cityKeys }
}

function resolveStreetAliases(cityStreets, street) {
  const wanted = streetParts(street)
  const exact = cityStreets.filter((name) => normName(name) === normName(street))
  const compatible = cityStreets.filter((name) => streetsCompatible(wanted, streetParts(name)))
  // Only names from DTEK street book — never free-form upstream probes.
  return [...new Set([...exact, ...compatible])].slice(0, MAX_ALIASES)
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
    const subType = row.sub_type || ''
    const start = row.start_date || ''
    const end = row.end_date || ''
    return {
      house: String(house),
      groups,
      subType: subType || null,
      start: start || null,
      end: end || null,
      type: row.type || null,
      active: Boolean(subType || start || end),
    }
  })
}

function mergeHouse(prev, next) {
  if (!prev) return next
  // Prefer the row that carries a live outage banner.
  if (next.active && !prev.active) return next
  if (prev.active && !next.active) return prev
  // Prefer richer group list.
  if ((next.groups?.length || 0) > (prev.groups?.length || 0)) return next
  return prev
}

async function fetchLiveStreet(cityKey, streetName) {
  await acquireUpstream()
  try {
    return await withSessionLock(async () => {
      const s = await getSession()
      const answer = await s.post(
        'getHomeNum',
        [
          { name: 'city', value: cityKey },
          { name: 'street', value: streetName },
          { name: 'house_num', value: '' },
          { name: 'updateFact', value: '' },
        ],
        { allowFail: true },
      )
      if (!answer) return { houses: [], updateTimestamp: null }
      return {
        houses: housesFromAnswer(answer),
        updateTimestamp: answer.updateTimestamp || null,
      }
    })
  } finally {
    releaseUpstream()
  }
}

function cacheKey(city, street) {
  return `${normName(city)}\n${normStreet(street)}`
}

/**
 * @param {string} city DTEK city label (e.g. м. Кам’янське)
 * @param {string} street street as on the map / DTEK
 */
export async function getStreetOutages(city, street) {
  const cityIn = String(city || '').trim()
  const streetIn = String(street || '').trim()
  if (!cityIn || !streetIn) {
    const error = new Error('city and street are required')
    error.status = 400
    throw error
  }

  const key = cacheKey(cityIn, streetIn)
  let hit = cache.get(key)
  if (!hit || Date.now() - hit.at >= hit.ttl) {
    const persisted = readPersistentCache(key)
    if (persisted) {
      hit = persisted
      cache.set(key, persisted)
    }
  }
  if (hit && Date.now() - hit.at < hit.ttl) {
    if (hit.error) throw hit.error
    return {
      ...hit.payload,
      cached: true,
      cacheAgeSec: Math.round((Date.now() - hit.at) / 1000),
      cacheTtlSec: Math.round(hit.ttl / 1000),
    }
  }

  if (inflight.has(key)) return inflight.get(key)

  const job = (async () => {
    try {
      const streetsByCity = await loadStreetBook()
      const { cityKey, aliases, cityKeys } = resolveCityAndStreet(
        streetsByCity,
        cityIn,
        streetIn,
      )
      if (!cityKey) {
        const error = new Error(`unknown city: ${cityIn}`)
        error.status = 404
        rememberErr(key, error)
        throw error
      }
      if (!aliases.length) {
        const tried = cityKeys.length ? ` (tried ${cityKeys.join(', ')})` : ''
        const error = new Error(`unknown street in city: ${streetIn}${tried}`)
        error.status = 404
        rememberErr(key, error)
        throw error
      }

      /** @type {Map<string, object>} */
      const byHouse = new Map()
      let updateTimestamp = null
      const queried = []
      for (const alias of aliases) {
        try {
          const live = await fetchLiveStreet(cityKey, alias)
          queried.push(alias)
          if (live.updateTimestamp) updateTimestamp = live.updateTimestamp
          for (const row of live.houses) {
            byHouse.set(row.house, mergeHouse(byHouse.get(row.house), row))
          }
        } catch (error) {
          // Word-order twins are separate DTEK rows — keep partial if WAF hits mid-loop.
          if (error?.code === 'DTEK_BLOCKED' && byHouse.size > 0) break
          throw error
        }
      }

      const houses = Object.fromEntries(
        [...byHouse.entries()].sort((a, b) =>
          a[0].localeCompare(b[0], 'uk', { numeric: true }),
        ),
      )
      const activeCount = Object.values(houses).filter((row) => row.active).length
      const payload = {
        ok: true,
        city: cityKey,
        street: streetIn,
        aliases: queried,
        updateTimestamp,
        fetchedAt: new Date().toISOString(),
        houseCount: Object.keys(houses).length,
        activeCount,
        houses,
        cacheTtlSec: Math.round(CACHE_MS / 1000),
      }
      rememberOk(key, payload)
      return { ...payload, cached: false, cacheAgeSec: 0 }
    } catch (error) {
      if (error?.code === 'DTEK_BLOCKED' || error?.status >= 500) {
        rememberErr(key, error)
      }
      throw error
    }
  })()

  inflight.set(key, job)
  try {
    return await job
  } finally {
    inflight.delete(key)
  }
}

export function streetOutageCacheInfo() {
  return {
    entries: cache.size,
    ttlMs: CACHE_MS,
    negativeTtlMs: NEGATIVE_CACHE_MS,
    maxUpstream: MAX_UPSTREAM,
  }
}
