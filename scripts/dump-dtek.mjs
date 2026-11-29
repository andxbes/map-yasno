#!/usr/bin/env node
/**
 * Dump DTEK Dnipro grids (dtek-dnem) address → group, plus today's outage schedule.
 *
 * Settlements to collect come from config/places.json (via scripts/places.mjs).
 *
 * Usage:
 *   npm run dump:dtek                         # only places not fully loaded yet
 *   npm run dump:dtek -- --place=auly         # one place (still skips done streets)
 *   npm run dump:dtek -- --place=auly --redo  # re-walk that place
 *   npm run dump:dtek -- --redo               # re-walk every enabled place
 *   npm run dump:status                       # coverage from checkpoint
 *   npm run dump:houses                           # --phase=houses --redo (refresh groups)
 *   npm run dump:dtek -- --phase=schedule
 *   npm run dump:dtek -- --city="м. Кам’янське"   # ad-hoc substring (no config)
 *
 * Default: only pending streets for incomplete places in the config.
 * Address → group comes from getHomeNum (sub_type_reason) and stays until
 * --redo / dump:houses / --reset=houses. phase=schedule only refreshes slots.
 *
 * The site sits behind Incapsula, so the script opens it in headless Chrome
 * (google-chrome-stable, or CHROME_PATH) and talks to the page from there.
 *
 * Checkpoint: data/checkpoint-dtek-dnem.json
 * Result:     data/dtek-dnem.json
 */

import { execFileSync, spawn } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  coverageForPlaces,
  dtekCitiesForPlaces,
  ENABLED_PLACES,
  formatCoverageLine,
  PLACES_CONFIG_PATH,
  resolvePlaces,
} from './places.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const DATA_DIR = path.join(ROOT, 'data')

const PAGE = 'https://www.dtek-dnem.com.ua/ua/shutdowns'

function parseArgs(argv) {
  const out = {
    city: '',
    place: '', // empty = all enabled from config
    delayMs: 400,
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

function writeStatus(line) {
  if (!process.stdout.isTTY) return
  const cols = Math.max(40, (process.stdout.columns || 120) - 1)
  const text = line.length > cols ? `${line.slice(0, cols - 1)}…` : line
  process.stdout.write(`\r\x1b[K${text}`)
  statusActive = true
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

function checkpointPath() {
  return path.join(DATA_DIR, 'checkpoint-dtek-dnem.json')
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
    schedule: {}, // date -> group -> { hours, slots }
    streetsByCity: {},
    housesByStreet: {}, // "city\nstreet" -> house records
    doneStreets: [],
  }
}

async function loadCheckpoint() {
  try {
    return JSON.parse(await readFile(checkpointPath(), 'utf8'))
  } catch {
    return null
  }
}

async function saveCheckpoint(state) {
  await mkdir(DATA_DIR, { recursive: true })
  const tmp = checkpointPath() + '.tmp'
  await writeFile(tmp, JSON.stringify(state))
  await writeFile(checkpointPath(), await readFile(tmp))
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
  console.log(`checkpoint streetsByCity=${Object.keys(state.streetsByCity || {}).length}`)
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

function csvEscape(value) {
  const text = String(value ?? '')
  if (/[",\n\r]/.test(text)) return `"${text.replace(/"/g, '""')}"`
  return text
}

/**
 * Compare previous checkpoint rows with a fresh getHomeNum answer.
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

async function writeGroupDriftCsv(rows) {
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
  const outPath = path.join(DATA_DIR, `group-drift-${stamp}.csv`)
  const lines = [
    'city,street,house,groups_was,groups_now',
    ...rows.map((row) =>
      [row.city, row.street, row.house, row.groupsWas, row.groupsNow]
        .map(csvEscape)
        .join(','),
    ),
  ]
  await writeFile(outPath, `${lines.join('\n')}\n`, 'utf8')
  return outPath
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

function chromeBin() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH
  for (const name of ['google-chrome-stable', 'google-chrome', 'chromium', 'chromium-browser']) {
    try {
      const found = execFileSync('which', [name], { encoding: 'utf8' }).trim()
      if (found) return found
    } catch {
      // try the next name
    }
  }
  throw new Error('Google Chrome not found. Install google-chrome-stable or set CHROME_PATH.')
}

class Session {
  constructor(delayMs, stats) {
    this.delayMs = delayMs
    this.stats = stats
    this.chrome = null
    this.ws = null
    this.dir = null
    this.id = 0
    this.pending = new Map()
  }

  async start() {
    if (typeof WebSocket !== 'function') {
      throw new Error('Need Node 22+ (global WebSocket) to drive Chrome')
    }
    this.dir = await mkdtemp(path.join(tmpdir(), 'dtek-chrome-'))
    const port = 20000 + Math.floor(Math.random() * 20000)
    const bin = chromeBin()
    this.chrome = spawn(
      bin,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-dev-shm-usage',
        `--user-data-dir=${this.dir}`,
        `--remote-debugging-port=${port}`,
        'about:blank',
      ],
      { stdio: 'ignore' },
    )
    const deadline = Date.now() + 15000
    let tab = null
    while (Date.now() < deadline) {
      try {
        await fetch(`http://127.0.0.1:${port}/json/version`)
        tab = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, {
          method: 'PUT',
        }).then((res) => res.json())
        break
      } catch {
        await sleep(200)
      }
    }
    if (!tab?.webSocketDebuggerUrl) throw new Error(`Chrome did not start (${bin})`)
    this.ws = new WebSocket(tab.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true })
      this.ws.addEventListener('error', () => reject(new Error('Chrome DevTools socket failed')), {
        once: true,
      })
    })
    this.ws.addEventListener('message', (event) => {
      const raw = typeof event.data === 'string' ? event.data : String(event.data)
      const msg = JSON.parse(raw)
      const waiter = msg.id && this.pending.get(msg.id)
      if (!waiter) return
      this.pending.delete(msg.id)
      clearTimeout(waiter.timer)
      if (msg.error) waiter.reject(new Error(msg.error.message || 'CDP error'))
      else waiter.resolve(msg.result)
    })
    await this.send('Page.enable')
  }

  send(method, params = {}) {
    const id = ++this.id
    this.ws.send(JSON.stringify({ id, method, params }))
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return
        this.pending.delete(id)
        reject(new Error(`Chrome timed out on ${method}`))
      }, 60000)
      this.pending.set(id, { resolve, reject, timer })
    })
  }

  async eval(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })
    if (result.exceptionDetails) {
      const text =
        result.exceptionDetails.exception?.description || result.exceptionDetails.text
      throw new Error(text || 'page script failed')
    }
    return result.result?.value
  }

  async openPage() {
    await this.send('Page.navigate', { url: PAGE })
    const deadline = Date.now() + 30000
    let ready = false
    while (Date.now() < deadline) {
      ready = await this.eval(
        `!!document.documentElement && document.documentElement.outerHTML.includes('DisconSchedule.streets')`,
      )
      if (ready) break
      await sleep(400)
    }
    if (!ready) throw new Error('page did not load the street book')
    this.stats.requests += 1
    return this.eval(`(() => {
      const text = [...document.scripts].map((s) => s.textContent).find((t) => t.includes('DisconSchedule.streets'))
      const parts = text.split(/DisconSchedule\\.(\\w+)\\s*=\\s*/)
      const out = {}
      for (let i = 1; i < parts.length; i += 2) {
        const raw = parts[i + 1].trim().replace(/;\\s*$/, '')
        out[parts[i]] = JSON.parse(raw)
      }
      return { streets: out.streets, fact: out.fact, preset: { time_type: out.preset && out.preset.time_type } }
    })()`)
  }

  async post(method, fields) {
    await sleep(this.delayMs)
    const payload = JSON.stringify({ method, fields })
    const answer = await this.eval(`(async () => {
      const job = ${payload}
      const token = document.querySelector('meta[name="csrf-token"]').content
      const param = document.querySelector('meta[name="csrf-param"]').content
      const body = new URLSearchParams()
      body.set('method', job.method)
      body.set(param, token)
      job.fields.forEach((field, i) => {
        body.append('data[' + i + '][name]', field.name)
        body.append('data[' + i + '][value]', field.value ?? '')
      })
      const res = await fetch('/ua/ajax', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          Accept: 'application/json, text/javascript, */*; q=0.01',
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'X-Requested-With': 'XMLHttpRequest',
          'X-CSRF-Token': token,
        },
        body,
      })
      const text = await res.text()
      let json = null
      try { json = JSON.parse(text) } catch { json = null }
      return { status: res.status, json, text: json ? '' : text.slice(0, 180) }
    })()`)
    this.stats.requests += 1
    if (!answer?.json?.result) {
      this.stats.errors += 1
      const detail = answer?.json ? JSON.stringify(answer.json).slice(0, 180) : answer?.text
      const error = new Error(`ajax ${method} HTTP ${answer?.status} ${detail}`)
      error.status = answer?.status
      throw error
    }
    return answer.json
  }

  async close() {
    try {
      this.ws?.close()
    } catch {
      // already gone
    }
    if (this.chrome?.pid) this.chrome.kill('SIGTERM')
    this.chrome = null
    if (this.dir) {
      await rm(this.dir, { recursive: true, force: true }).catch(() => {})
      this.dir = null
    }
  }
}

function rememberPage(state, assigned) {
  const streets = assigned.streets
  if (!streets || typeof streets !== 'object') {
    throw new Error('street book missing on the page')
  }
  state.streetsByCity = streets
  state.legend = assigned.preset?.time_type ?? {}
  state.schedule = buildSchedule(assigned.fact)
  state.meta.scheduleUpdatedAt = state.schedule.updatedAt
  state.meta.today = state.schedule.today
  state.meta.updatedAt = new Date().toISOString()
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
      answer = await session.post('getHomeNum', fields)
    } catch (error) {
      if (error.status === 400 || error.status === 403) {
        statusWarn(`dtek session expired, reopening page (${error.message})`)
        const assigned = await session.openPage()
        rememberPage(state, assigned)
        try {
          answer = await session.post('getHomeNum', fields)
        } catch (again) {
          statusWarn(`dtek ${label}: ${again.message}`)
          continue
        }
      } else {
        statusWarn(`dtek ${label}: ${error.message}`)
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
  finishStatus(`dtek houses done: ${finished}/${total} streets, houses=${countHouses(state)}`)

  if (!driftRows.length) {
    console.log('group-drift: no set changes (multi-group reorders ignored)')
    return
  }
  const summary = summarizeGroupDrift(driftRows)
  const csvPath = await writeGroupDriftCsv(driftRows)
  console.log(
    `group-drift: ${driftRows.length} house(s) on ${summary.streetCount} street(s) → ${path.relative(ROOT, csvPath)}`,
  )
  for (const [key, count] of summary.streets.slice(0, 40)) {
    const [city, street] = key.split('\n')
    console.log(`  ${city} · ${street || '(без вулиці)'}: ${count}`)
  }
  if (summary.streets.length > 40) {
    console.log(`  … +${summary.streets.length - 40} more streets`)
  }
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
    printStatus(state, selectedPlaces.length ? selectedPlaces : ENABLED_PLACES)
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
  try {
    if (wantsPage) {
      session = new Session(opts.delayMs, state.stats)
      await session.start()
      const assigned = await session.openPage()
      rememberPage(state, assigned)
      await saveCheckpoint(state)
      const cityCount = Object.keys(state.streetsByCity).length
      const streetCount = Object.values(state.streetsByCity).reduce(
        (n, list) => n + list.length,
        0,
      )
      console.log(
        `page: cities=${cityCount}, streets=${streetCount}, today=${state.schedule.today}, schedule=${state.schedule.updatedAt}`,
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
              `dump places: ${placesForDump.map((place) => place.id).join(', ')} (from ${path.relative(ROOT, PLACES_CONFIG_PATH)})`,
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

    if (
      opts.phase === 'all' ||
      opts.phase === 'export' ||
      opts.phase === 'schedule' ||
      opts.phase === 'houses'
    ) {
      await exportResult(state)
    }
    if (usingConfig && wantsHouses) {
      printStatus(state, selectedPlaces.length ? selectedPlaces : ENABLED_PLACES)
    }
    console.log('stats', state.stats)
  } finally {
    await session?.close()
  }

}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
