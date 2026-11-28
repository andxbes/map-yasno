#!/usr/bin/env node
/**
 * Dump Yasno address book for one city → JSON grouped by outage group.
 *
 * Usage:
 *   npm run dump:city -- --cityId=8
 *   npm run dump:city -- --regionId=3 --dsoId=301 --cityId=8 --delayMs=400
 *   npm run dump:city -- --cityId=8 --seed=smart      # быстрее, может не добрать редкие улицы
 *   npm run dump:city -- --cityId=8 --seed=full       # полный обход (медленно, но полнее)
 *   npm run dump:city -- --cityId=8 --phase=streets
 *   npm run dump:city -- --cityId=8 --phase=houses
 *   npm run dump:city -- --cityId=8 --phase=groups
 *
 * Checkpoint/resume: data/checkpoint-{region}-{dso}-{city}.json
 * Result:           data/city-{region}-{dso}-{city}.json
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const DATA_DIR = path.join(ROOT, 'data')

const BASE =
  'https://app.yasno.ua/api/blackout-service/public/shutdowns/addresses/v2'

/** Ukrainian letters + digits */
const LETTERS = [...'абвгґдеєжзиіїйклмнопрстуфхцчшщьюя']
const DIGITS = [...'0123456789']
/**
 * Chars appended when a page hits cap=20.
 * Space and `.` FIRST — Yasno names look like «вул. Шевченка»;
 * letter-first deepen (`вул.а`) almost never matches (`вул. а` does).
 */
const DEEPEN_CHARS = [
  ' ',
  '.',
  '-',
  '/',
  ...LETTERS,
  ...DIGITS,
  "'",
  'ʼ',
]
const STREET_CHARS = [...LETTERS, ...DIGITS]
const HOUSE_CHARS = [...DIGITS, ...LETTERS, '/', '-', ' ']

/**
 * Smart seeds: prefer «тип. » — на Кам’янському один проход
 * вул./пров./просп.… даёт ~590 улиц (~600 в городе).
 */
const SMART_SEEDS = [
  'вул. ',
  'пров. ',
  'просп. ',
  'пер. ',
  'пл. ',
  'бул. ',
  'наб. ',
  'туп. ',
  'узв. ',
  'майд. ',
  'алея ',
  'шосе ',
  'вул.',
  'пров.',
  'просп.',
  'вул',
  'пров',
  'просп',
  'про',
  'пер',
  'пл.',
  'бул',
  'наб',
]

const MIN_QUERY = 3
const PAGE_CAP = 20

function parseArgs(argv) {
  const out = {
    regionId: 3,
    dsoId: 301,
    cityId: null,
    delayMs: 400,
    phase: 'all', // streets | houses | groups | all | export
    seed: 'smart', // smart | letters | full
    maxStreetQueries: 0, // 0 = unlimited
    reset: null, // streets | houses | groups | all
  }
  for (const raw of argv) {
    if (!raw.startsWith('--')) continue
    const [k, v] = raw.slice(2).split('=')
    if (k === 'regionId') out.regionId = Number(v)
    else if (k === 'dsoId') out.dsoId = Number(v)
    else if (k === 'cityId') out.cityId = Number(v)
    else if (k === 'delayMs') out.delayMs = Number(v)
    else if (k === 'phase') out.phase = v
    else if (k === 'seed') out.seed = v
    else if (k === 'maxStreetQueries') out.maxStreetQueries = Number(v)
    else if (k === 'reset') out.reset = v
  }
  return out
}

function applyReset(state, reset) {
  if (!reset) return state
  if (reset === 'all' || reset === 'streets') {
    state.streets = {}
    state.streetQueryDone = []
    state.housesByStreet = {}
    state.housesDoneStreets = []
    state.groups = {}
    state.groupsDoneHouses = []
    state.stats.streetQueries = 0
    state.stats.houseQueries = 0
    state.stats.groupQueries = 0
    console.log('reset: streets (+ houses/groups dependent)')
  } else if (reset === 'houses') {
    state.housesByStreet = {}
    state.housesDoneStreets = []
    state.groups = {}
    state.groupsDoneHouses = []
    state.stats.houseQueries = 0
    state.stats.groupQueries = 0
    console.log('reset: houses (+ groups dependent)')
  } else if (reset === 'groups') {
    state.groups = {}
    state.groupsDoneHouses = []
    state.stats.groupQueries = 0
    console.log('reset: groups')
  } else {
    console.warn(`unknown --reset=${reset}, ignored`)
  }
  return state
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

/** One live line in a TTY (`\r` + clear-to-end). Piped logs stay on newlines. */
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

function countHouses(state) {
  let n = 0
  for (const list of Object.values(state.housesByStreet)) n += list.length
  return n
}

function checkpointPath(meta) {
  return path.join(
    DATA_DIR,
    `checkpoint-${meta.regionId}-${meta.dsoId}-${meta.cityId}.json`,
  )
}

function resultPath(meta) {
  return path.join(
    DATA_DIR,
    `city-${meta.regionId}-${meta.dsoId}-${meta.cityId}.json`,
  )
}

async function loadCheckpoint(meta) {
  try {
    const raw = await readFile(checkpointPath(meta), 'utf8')
    return JSON.parse(raw)
  } catch {
    return null
  }
}

async function saveCheckpoint(state) {
  await mkdir(DATA_DIR, { recursive: true })
  const tmp = checkpointPath(state.meta) + '.tmp'
  await writeFile(tmp, JSON.stringify(state, null, 2))
  await writeFile(checkpointPath(state.meta), await readFile(tmp))
}

function emptyState(meta) {
  return {
    meta: {
      ...meta,
      cityName: null,
      startedAt: new Date().toISOString(),
      updatedAt: null,
    },
    stats: {
      requests: 0,
      streetQueries: 0,
      houseQueries: 0,
      groupQueries: 0,
      errors: 0,
    },
    streets: {}, // id -> { id, value }
    streetQueryDone: [], // prefixes already queried
    housesByStreet: {}, // streetId -> { id, value }[]
    housesDoneStreets: [], // streetIds fully enumerated
    groups: {}, // houseId -> { group, subgroup, key, streetId, house }
    groupsDoneHouses: [], // houseIds
  }
}

class RateLimitedClient {
  constructor(delayMs, stats) {
    this.delayMs = delayMs
    this.stats = stats
    this._chain = Promise.resolve()
  }

  async get(urlPath, params) {
    const run = async () => {
      await sleep(this.delayMs)
      const qs = new URLSearchParams(
        Object.entries(params)
          .filter(([, v]) => v !== undefined && v !== null)
          .map(([k, v]) => [k, String(v)]),
      )
      const url = `${BASE}/${urlPath}?${qs}`
      this.stats.requests += 1
      const res = await fetch(url, {
        headers: {
          Accept: 'application/json',
          'User-Agent': 'map-yasno-dump/0.1 (local research; polite delay)',
        },
      })
      if (!res.ok) {
        this.stats.errors += 1
        const body = await res.text().catch(() => '')
        throw new Error(`HTTP ${res.status} ${url} ${body.slice(0, 200)}`)
      }
      return res.json()
    }
    const p = this._chain.then(run, run)
    // keep chain alive even on errors
    this._chain = p.catch(() => {})
    return p
  }
}

async function resolveCityName(client, meta) {
  const cities = await client.get('cities', {
    regionId: meta.regionId,
    dsoId: meta.dsoId,
  })
  const hit = cities.find((c) => c.id === meta.cityId)
  return hit?.value ?? null
}

/**
 * Adaptive substring crawl: query length>=3; if page is full (20), deepen by one char.
 * Dedup by id. Resume via streetQueryDone set.
 */
async function dumpStreets(state, client, opts) {
  const { regionId, dsoId, cityId } = state.meta
  const done = new Set(state.streetQueryDone)
  const queue = []

  const enqueue = (q) => {
    if (q.length < MIN_QUERY) return
    if (done.has(q)) return
    queue.push(q)
  }

  // Rebuild queue from seeds; skip queries already in `done` (resume-safe).
  // smart  — типи вулиць + deepen при cap=20 (швидко, покриває більшість назв з «вул.»/«просп.»…)
  // letters — усі 3-грами з літер (повільніше, повніше)
  // full    — літери + цифри (найповільніше)
  if (opts.seed === 'full' || opts.seed === 'letters') {
    const alphabet = opts.seed === 'full' ? STREET_CHARS : LETTERS
    for (const a of alphabet) {
      for (const b of alphabet) {
        for (const c of alphabet) enqueue(a + b + c)
      }
    }
  }
  for (const s of SMART_SEEDS) enqueue(s)

  console.log(
    `streets: seed=${opts.seed}, queue≈${queue.length}, doneQueries=${done.size}, knownStreets=${Object.keys(state.streets).length}`,
  )

  let processed = 0
  while (queue.length) {
    if (opts.maxStreetQueries && state.stats.streetQueries >= opts.maxStreetQueries) {
      clearStatus()
      console.log('streets: maxStreetQueries reached, stopping early')
      break
    }

    const q = queue.shift()
    if (done.has(q)) continue
    done.add(q)
    state.streetQueryDone = [...done]

    const knownNow = Object.keys(state.streets).length
    writeStatus(
      `streets ${processed} queries · known=${knownNow} · queue=${queue.length} · q=${JSON.stringify(q)}`,
    )

    let rows = []
    try {
      rows = await client.get('streets', {
        regionId,
        dsoId,
        cityId,
        query: q,
      })
      state.stats.streetQueries += 1
    } catch (e) {
      statusWarn(`streets query=${JSON.stringify(q)} failed: ${e.message}`)
      // keep going; do not mark as successful deepen
      done.delete(q)
      state.streetQueryDone = [...done]
      await sleep(client.delayMs * 2)
      continue
    }

    if (!Array.isArray(rows)) rows = []

    for (const row of rows) {
      state.streets[row.id] = { id: row.id, value: row.value }
    }

    if (rows.length >= PAGE_CAP) {
      for (const ch of DEEPEN_CHARS) enqueue(q + ch)
    }

    processed += 1
    const known = Object.keys(state.streets).length
    writeStatus(
      `streets ${processed} queries · known=${known} · queue=${queue.length} · q=${JSON.stringify(q)}`,
    )
    if (processed % 50 === 0) {
      state.meta.updatedAt = new Date().toISOString()
      await saveCheckpoint(state)
      if (!process.stdout.isTTY) {
        console.log(
          `streets: +${processed} queries this run, total streets=${known}, queue=${queue.length}`,
        )
      }
    }
  }

  state.streetQueryDone = [...done]
  state.meta.updatedAt = new Date().toISOString()
  await saveCheckpoint(state)
  finishStatus(`streets done: ${Object.keys(state.streets).length}`)
}

async function dumpHousesForStreet(state, client, streetId, onTick) {
  const { regionId, dsoId, cityId } = state.meta
  const found = new Map()

  const fetchHouses = async (query) => {
    const rows = await client.get('houses', {
      regionId,
      dsoId,
      cityId,
      streetId,
      query,
    })
    state.stats.houseQueries += 1
    return Array.isArray(rows) ? rows : []
  }

  const tick = (query, queueLen) => {
    onTick?.({ found: found.size, query, queue: queueLen })
  }

  tick('', 0)
  const root = await fetchHouses('')
  for (const h of root) found.set(h.id, h)
  tick('', 0)

  if (root.length >= PAGE_CAP) {
    const done = new Set([''])
    const queue = HOUSE_CHARS.map(String)

    while (queue.length) {
      const q = queue.shift()
      if (done.has(q)) continue
      done.add(q)
      tick(q, queue.length)
      let rows = []
      try {
        rows = await fetchHouses(q)
      } catch (e) {
        statusWarn(`houses street=${streetId} query=${JSON.stringify(q)}: ${e.message}`)
        await sleep(client.delayMs * 2)
        continue
      }
      for (const h of rows) found.set(h.id, h)
      if (rows.length >= PAGE_CAP && q.length < 8) {
        for (const ch of HOUSE_CHARS) queue.push(q + ch)
      }
      tick(q, queue.length)
    }
  }

  state.housesByStreet[streetId] = [...found.values()].sort((a, b) =>
    String(a.value).localeCompare(String(b.value), 'uk'),
  )
}

async function dumpHouses(state, client) {
  const done = new Set(state.housesDoneStreets.map(Number))
  const streetIds = Object.keys(state.streets).map(Number).sort((a, b) => a - b)
  const todo = streetIds.filter((id) => !done.has(id))
  let housesBefore = countHouses(state)
  console.log(
    `houses: ${streetIds.length} streets, already done=${done.size}, todo=${todo.length}, houses=${housesBefore}`,
  )

  const render = (index, streetId, tick) => {
    const name = state.streets[streetId]?.value ?? String(streetId)
    const onStreet = tick?.found ?? 0
    const total = housesBefore + onStreet
    const scanning = tick
      ? ` · q=${JSON.stringify(tick.query)} queue=${tick.queue} onStreet=${onStreet}`
      : ''
    writeStatus(
      `houses ${index}/${streetIds.length} · ${name} · houses=${total}${scanning}`,
    )
  }

  let i = done.size
  for (const streetId of todo) {
    i += 1
    render(i, streetId, { found: 0, query: '', queue: 0 })
    try {
      await dumpHousesForStreet(state, client, streetId, (tick) => {
        render(i, streetId, tick)
      })
      done.add(streetId)
      state.housesDoneStreets = [...done]
      housesBefore = countHouses(state)
      render(i, streetId, null)
    } catch (e) {
      statusWarn(`houses street=${streetId} failed: ${e.message}`)
      await sleep(client.delayMs * 3)
      continue
    }

    if (i % 10 === 0) {
      state.meta.updatedAt = new Date().toISOString()
      await saveCheckpoint(state)
      if (!process.stdout.isTTY) {
        console.log(`houses: processed ${i}/${streetIds.length}, total houses≈${housesBefore}`)
      }
    }
  }

  state.housesDoneStreets = [...done]
  state.meta.updatedAt = new Date().toISOString()
  await saveCheckpoint(state)
  finishStatus(`houses done: ${done.size}/${streetIds.length} streets, houses=${countHouses(state)}`)
}

async function dumpGroups(state, client) {
  const done = new Set(state.groupsDoneHouses.map(Number))
  const jobs = []
  for (const [streetId, houses] of Object.entries(state.housesByStreet)) {
    for (const house of houses) {
      jobs.push({ streetId: Number(streetId), house })
    }
  }
  console.log(`groups: ${jobs.length} houses, already done=${done.size}`)

  const { regionId, dsoId, cityId } = state.meta
  let i = 0
  for (const { streetId, house } of jobs) {
    if (done.has(house.id)) continue
    i += 1
    const streetName = state.streets[streetId]?.value ?? String(streetId)
    writeStatus(
      `groups ${done.size + 1}/${jobs.length} · ${streetName} ${house.value} · mapped=${Object.keys(state.groups).length}`,
    )
    try {
      const g = await client.get('group', {
        regionId,
        dsoId,
        cityId,
        streetId,
        houseId: house.id,
      })
      state.stats.groupQueries += 1
      const group = g.group
      const subgroup = g.subgroup
      state.groups[house.id] = {
        group,
        subgroup,
        key: `${group}.${subgroup}`,
        streetId,
        houseId: house.id,
        house: house.value,
      }
      done.add(house.id)
      state.groupsDoneHouses = [...done]
    } catch (e) {
      statusWarn(`group house=${house.id}: ${e.message}`)
      await sleep(client.delayMs * 3)
      continue
    }

    const mapped = Object.keys(state.groups).length
    writeStatus(
      `groups ${done.size}/${jobs.length} · ${streetName} ${house.value} · mapped=${mapped}`,
    )
    if (i % 25 === 0) {
      state.meta.updatedAt = new Date().toISOString()
      await saveCheckpoint(state)
      if (!process.stdout.isTTY) {
        console.log(`groups: +${i}, mapped=${mapped}`)
      }
    }
  }

  state.groupsDoneHouses = [...done]
  state.meta.updatedAt = new Date().toISOString()
  await saveCheckpoint(state)
  finishStatus(`groups done: ${Object.keys(state.groups).length}/${jobs.length}`)
}

function buildExport(state) {
  const byGroup = {}
  const flat = []

  for (const [houseId, g] of Object.entries(state.groups)) {
    const street = state.streets[g.streetId]
    const row = {
      streetId: g.streetId,
      street: street?.value ?? null,
      houseId: Number(houseId),
      house: g.house,
      group: g.group,
      subgroup: g.subgroup,
      key: g.key,
    }
    flat.push(row)
    if (!byGroup[g.key]) {
      byGroup[g.key] = {
        group: g.group,
        subgroup: g.subgroup,
        key: g.key,
        housesCount: 0,
        streets: {},
      }
    }
    const bucket = byGroup[g.key]
    bucket.housesCount += 1
    if (!bucket.streets[g.streetId]) {
      bucket.streets[g.streetId] = {
        id: g.streetId,
        name: street?.value ?? null,
        houses: [],
      }
    }
    bucket.streets[g.streetId].houses.push({
      id: Number(houseId),
      value: g.house,
    })
  }

  // stable sort houses inside streets
  for (const g of Object.values(byGroup)) {
    for (const s of Object.values(g.streets)) {
      s.houses.sort((a, b) => String(a.value).localeCompare(String(b.value), 'uk'))
    }
  }

  flat.sort((a, b) =>
    a.key !== b.key
      ? a.key.localeCompare(b.key, 'uk', { numeric: true })
      : String(a.street).localeCompare(String(b.street), 'uk') ||
        String(a.house).localeCompare(String(b.house), 'uk'),
  )

  return {
    meta: {
      ...state.meta,
      exportedAt: new Date().toISOString(),
      streetsCount: Object.keys(state.streets).length,
      housesCount: flat.length,
      groupsCount: Object.keys(byGroup).length,
    },
    stats: state.stats,
    byGroup,
    addresses: flat,
  }
}

async function exportResult(state) {
  const payload = buildExport(state)
  await mkdir(DATA_DIR, { recursive: true })
  const out = resultPath(state.meta)
  await writeFile(out, JSON.stringify(payload, null, 2))
  console.log(
    `wrote ${out} (groups=${payload.meta.groupsCount}, houses=${payload.meta.housesCount})`,
  )
  return out
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (!opts.cityId) {
    console.error(
      'Need --cityId=…  Example: npm run dump:city -- --cityId=8 --delayMs=400',
    )
    process.exit(1)
  }

  await mkdir(DATA_DIR, { recursive: true })

  const meta = {
    regionId: opts.regionId,
    dsoId: opts.dsoId,
    cityId: opts.cityId,
    delayMs: opts.delayMs,
  }

  let state = (await loadCheckpoint(meta)) || emptyState(meta)
  state.meta = { ...state.meta, ...meta }
  applyReset(state, opts.reset)
  if (opts.reset) {
    state.meta.updatedAt = new Date().toISOString()
    await saveCheckpoint(state)
  }

  const client = new RateLimitedClient(opts.delayMs, state.stats)

  if (!state.meta.cityName) {
    try {
      state.meta.cityName = await resolveCityName(client, meta)
      console.log(`city: ${state.meta.cityName ?? '(unknown)'} id=${meta.cityId}`)
      await saveCheckpoint(state)
    } catch (e) {
      console.warn('could not resolve city name:', e.message)
    }
  } else {
    console.log(`resume city: ${state.meta.cityName} id=${meta.cityId}`)
  }

  const phase = opts.phase
  if (phase === 'streets' || phase === 'all') await dumpStreets(state, client, opts)
  if (phase === 'houses' || phase === 'all') await dumpHouses(state, client)
  if (phase === 'groups' || phase === 'all') await dumpGroups(state, client)
  if (phase === 'export' || phase === 'all' || phase === 'groups') {
    await exportResult(state)
  }

  console.log('stats', state.stats)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
