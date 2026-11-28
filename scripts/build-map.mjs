#!/usr/bin/env node
/**
 * Join data/dtek-dnem.json with OSM buildings → data/map-kamianske.json
 *
 *   node scripts/build-map.mjs
 *   node scripts/build-map.mjs --osm=data/osm-kamianske.json --dump=data/dtek-dnem.json
 *
 * OSM file is Overpass JSON (`out geom`) for ways with addr:housenumber.
 * If it is missing, the script downloads Kamianske buildings first.
 */

import { access, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://lz4.overpass-api.de/api/interpreter',
  'https://z.overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
]
const KAMIANSKE_QUERY =
  '[out:json][timeout:180];area(3602238215)->.a;(way["building"]["addr:housenumber"](area.a););out geom;'
const OVERPASS_RETRIES = 4
const OVERPASS_RETRY_STATUSES = new Set([429, 502, 503, 504])

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function fetchOverpass(query) {
  const body = new URLSearchParams({ data: query })
  let lastError
  for (let attempt = 0; attempt < OVERPASS_RETRIES; attempt += 1) {
    const endpoint = OVERPASS_ENDPOINTS[attempt % OVERPASS_ENDPOINTS.length]
    const host = new URL(endpoint).host
    if (attempt > 0) {
      const delayMs = Math.min(60_000, 2_000 * 2 ** (attempt - 1))
      console.log(`osm: retry ${attempt}/${OVERPASS_RETRIES - 1} via ${host} in ${delayMs}ms`)
      await sleep(delayMs)
    } else {
      console.log(`osm: querying ${host}`)
    }
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
          'User-Agent': 'map-yasno/0.1 (local map build)',
        },
        body,
        signal: AbortSignal.timeout(200_000),
      })
      const text = await response.text()
      if (!response.ok) {
        const snippet = text.replace(/\s+/g, ' ').slice(0, 160)
        const error = new Error(`Overpass HTTP ${response.status} (${host}): ${snippet}`)
        error.status = response.status
        if (!OVERPASS_RETRY_STATUSES.has(response.status)) throw error
        lastError = error
        console.warn(`osm: ${error.message}`)
        continue
      }
      let parsed
      try {
        parsed = JSON.parse(text)
      } catch {
        throw new Error(`Overpass did not return JSON (${host}): ${text.slice(0, 160)}`)
      }
      if (!Array.isArray(parsed.elements) || parsed.elements.length === 0) {
        throw new Error(parsed.remark || `Overpass returned no buildings (${host})`)
      }
      return { text, parsed, host }
    } catch (error) {
      lastError = error
      const retryable =
        error.status == null ||
        OVERPASS_RETRY_STATUSES.has(error.status) ||
        error.name === 'TimeoutError' ||
        error.name === 'AbortError' ||
        error.code === 'ECONNRESET' ||
        error.code === 'ETIMEDOUT'
      console.warn(`osm: ${error.message || error}`)
      if (!retryable) throw error
    }
  }
  throw lastError || new Error('Overpass download failed')
}

const PALETTE = [
  '#d62828',
  '#f77f00',
  '#fcbf49',
  '#90be6d',
  '#43aa8b',
  '#2a9d8f',
  '#0077b6',
  '#023e8a',
  '#6a4c93',
  '#9b2226',
  '#bb3e03',
  '#ae2012',
  '#ee9b00',
  '#ca6702',
  '#0a9396',
  '#005f73',
  '#9b5de5',
  '#f15bb5',
]

const STREET_TYPES = new Set([
  'вулиця',
  'вул',
  'проспект',
  'просп',
  'провулок',
  'пров',
  'бульвар',
  'бул',
  'площа',
  'пл',
  'майдан',
  'шосе',
  'набережна',
  'наб',
  'узвіз',
  'узв',
  'тупик',
  'туп',
  'проїзд',
  'алея',
  'квартал',
])

function arg(name, fallback) {
  const hit = process.argv.find((item) => item.startsWith(`--${name}=`))
  return hit ? hit.slice(name.length + 3) : fallback
}

function normStreet(value) {
  const words = String(value)
    .toLowerCase()
    .replace(/['’ʼ`]/g, "'")
    .replace(/[-./]+/g, ' ')
    .replace(/[^\p{L}\p{N}\s']/gu, ' ')
    .split(/\s+/)
    .map((word) => word.replace(/'/g, ''))
    .filter((word) => word && !STREET_TYPES.has(word) && word !== 'ім' && word !== 'імені')
  words.sort((a, b) => a.localeCompare(b, 'uk'))
  return words.join(' ')
}

function normHouse(value) {
  return String(value)
    .toUpperCase()
    .replace(/\s+/g, '')
    .replace(/[.\-_/]/g, '')
    .replace(/A/g, 'А')
    .replace(/B/g, 'В')
    .replace(/C/g, 'С')
    .replace(/E/g, 'Е')
    .replace(/H/g, 'Н')
    .replace(/I/g, 'І')
    .replace(/K/g, 'К')
    .replace(/M/g, 'М')
    .replace(/O/g, 'О')
    .replace(/P/g, 'Р')
    .replace(/T/g, 'Т')
    .replace(/X/g, 'Х')
    .replace(/Y/g, 'У')
}

function ringFromGeometry(geometry) {
  if (!Array.isArray(geometry) || geometry.length < 3) return null
  const ring = geometry.map((point) => [point.lon, point.lat])
  const first = ring[0]
  const last = ring[ring.length - 1]
  if (first[0] !== last[0] || first[1] !== last[1]) ring.push([first[0], first[1]])
  if (ring.length < 4) return null
  return ring
}

async function ensureOsm(osmPath) {
  try {
    await access(osmPath)
    return
  } catch {
    // file is not there yet
  }
  await mkdir(path.dirname(osmPath), { recursive: true })
  console.log(`osm: downloading Kamianske buildings → ${path.relative(ROOT, osmPath)}`)
  const { text, parsed, host } = await fetchOverpass(KAMIANSKE_QUERY)
  const partial = `${osmPath}.part`
  await writeFile(partial, text)
  await rename(partial, osmPath)
  console.log(`osm: wrote ${parsed.elements.length} buildings from ${host}`)
}

function indexAddresses(addresses) {
  const index = new Map()
  for (const row of addresses) {
    const street = normStreet(row.street)
    const house = normHouse(row.house)
    if (!street || !house) continue
    const key = `${street}\n${house}`
    let bucket = index.get(key)
    if (!bucket) {
      bucket = {
        street: row.street,
        house: row.house,
        groups: new Set(),
      }
      index.set(key, bucket)
    }
    for (const group of row.groups?.length ? row.groups : [row.group].filter(Boolean)) {
      bucket.groups.add(group)
    }
  }
  return index
}

async function main() {
  const dumpPath = path.resolve(ROOT, arg('dump', 'data/dtek-dnem.json'))
  const osmPath = path.resolve(ROOT, arg('osm', 'data/osm-kamianske.json'))
  const outPath = path.resolve(ROOT, arg('out', 'data/map-kamianske.json'))

  await ensureOsm(osmPath)
  const dump = JSON.parse(await readFile(dumpPath, 'utf8'))
  const osm = JSON.parse(await readFile(osmPath, 'utf8'))
  const index = indexAddresses(dump.addresses || [])
  const elements = osm.elements || []

  const features = []
  const onMap = new Map()
  let osmWithAddress = 0
  const matchedKeys = new Set()

  for (const element of elements) {
    const tags = element.tags || {}
    const streetName = tags['addr:street']
    const houseName = tags['addr:housenumber']
    if (!streetName || !houseName) continue
    osmWithAddress += 1
    const hit = index.get(`${normStreet(streetName)}\n${normHouse(houseName)}`)
    if (!hit) continue
    const ring = ringFromGeometry(element.geometry)
    if (!ring) continue
    const groups = [...hit.groups].sort((a, b) => a.localeCompare(b, 'uk', { numeric: true }))
    matchedKeys.add(`${normStreet(streetName)}\n${normHouse(houseName)}`)
    for (const group of groups) onMap.set(group, (onMap.get(group) || 0) + 1)
    features.push({
      type: 'Feature',
      geometry: { type: 'Polygon', coordinates: [ring] },
      properties: {
        group: groups[0] ?? null,
        groups: groups.join('|'),
        street: hit.street,
        house: hit.house,
        multi: groups.length > 1,
      },
    })
  }

  const schedule = dump.schedule || {}
  const today = schedule.today
  const day = today ? schedule.days?.[today] || {} : {}
  const houseCounts = new Map(Object.keys(day).map((id) => [id, 0]))
  for (const row of dump.addresses || []) {
    const ids = row.groups?.length ? row.groups : [row.group].filter(Boolean)
    for (const id of new Set(ids)) houseCounts.set(id, (houseCounts.get(id) || 0) + 1)
  }
  const groupOrder = (id) => {
    const match = String(id).match(/(\d+)(?:\.(\d+))?/)
    return match ? [Number(match[1]), Number(match[2] || 0)] : [999, 999]
  }
  const ids = [...houseCounts.keys()].sort((a, b) => {
    const byHouses = (houseCounts.get(b) || 0) - (houseCounts.get(a) || 0)
    if (byHouses) return byHouses
    const [am, asub] = groupOrder(a)
    const [bm, bsub] = groupOrder(b)
    return am - bm || asub - bsub
  })

  const groups = ids.map((id) => {
    const match = String(id).match(/(\d+)/)
    const index = match ? Number(match[1]) - 1 : 0
    return {
      id,
      color: PALETTE[index % PALETTE.length],
      houses: houseCounts.get(id) || 0,
      onMap: onMap.get(id) || 0,
      slots: day[id]?.slots || [],
    }
  })

  const payload = {
    city: "Кам'янське",
    today,
    updatedAt: schedule.updatedAt || dump.meta?.scheduleUpdatedAt || null,
    legend: dump.legend || {},
    dtekHouses: dump.addresses?.length || 0,
    dtekStreets: dump.meta?.streetsCount || null,
    osmBuildings: osmWithAddress,
    matchedBuildings: features.length,
    matchedAddresses: matchedKeys.size,
    groups,
    type: 'FeatureCollection',
    features,
  }

  await writeFile(outPath, JSON.stringify(payload))
  console.log(
    `wrote ${outPath} buildings=${features.length} matchedAddresses=${matchedKeys.size} osm=${osmWithAddress} dtek=${payload.dtekHouses}`,
  )
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
