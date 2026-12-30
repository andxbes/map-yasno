#!/usr/bin/env node
/**
 * Hybrid map: DTEK addresses × OSM buildings + OSM named highways → data/map.json
 *
 *   node scripts/build-map.js
 *   node scripts/build-map.js --place=auly,yelyzavetivka
 *   node scripts/build-map.js --schedule-only   # rewrite map.json slots; keep places/*.json
 *   node scripts/build-map.js --after-schedule  # schedule-only unless groups dirty / map missing
 *
 * Buildings (polygons) where OSM has addr:*; streets (lines) where OSM has
 * highway+name matched to DTEK street names — covers villages with few footprints.
 */

import { access, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  getDb,
  getHousesRevision,
  getScheduleBundle,
  housesMapIsDirty,
  listAddresses,
  setMapHousesRevision,
} from '@/lib/db/index.ts'
import { loadProjectEnvSync } from '@/lib/env.ts'
import { colorForGroupId } from '@/lib/map/schedule.ts'
import { resolveSqlitePath } from '@/lib/paths.ts'
import {
  getEnabledPlaces,
  osmBuildingsFile,
  osmStreetsFile,
  resolvePlaces,
} from './places.js'
import { ensureOsmPbf, extractPlaceFromPbf } from './osm-pbf.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
loadProjectEnvSync()

/** Lines picked up by admin jobs as live progress (PROGRESS …). */
let progressCtx = ''
function progress(line) {
  progressCtx = String(line || '').trim()
  console.log(`PROGRESS ${progressCtx}`)
}
/** Keep place/step context while waiting on Overpass (CPU often ~0 — normal). */
function progressDetail(detail) {
  const bit = String(detail || '').trim()
  progress(progressCtx ? `${progressCtx} · ${bit}` : bit)
}

const OVERPASS_ENDPOINTS = [
  'https://lz4.overpass-api.de/api/interpreter',
  'https://z.overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass-api.de/api/interpreter',
]
/** Public Overpass is shared — bursty builds get 502 "queue full". Be polite. */
const OVERPASS_RETRIES = Math.max(2, Number(process.env.OVERPASS_RETRIES || 5))
const OVERPASS_RETRY_STATUSES = new Set([429, 502, 503, 504])
/** Gap between queries (default 20s). Capacity hits also arm a longer cooldown. */
const OVERPASS_GAP_MS = Number(process.env.OVERPASS_GAP_MS || 20_000)
const OVERPASS_CAPACITY_COOLDOWN_MS = Number(process.env.OVERPASS_CAPACITY_COOLDOWN_MS || 90_000)
let lastOverpassAt = 0
let overpassCoolUntil = 0
let overpassEndpointIndex = 0

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function isCapacityMessage(text) {
  return /queue is full|at capacity|too many requests|rate_limited/i.test(String(text || ''))
}

async function paceOverpass() {
  const now = Date.now()
  const coolWait = overpassCoolUntil - now
  const gapWait = lastOverpassAt + OVERPASS_GAP_MS - now
  const wait = Math.max(coolWait, gapWait, 0)
  if (wait > 0) {
    const sec = Math.round(wait / 1000)
    progressDetail(
      coolWait > 0
        ? `пауза ${sec}с (Overpass capacity)`
        : `пауза ${sec}с між запитами Overpass`,
    )
    await sleep(wait)
  }
}

function armCapacityCooldown(reason) {
  const until = Date.now() + OVERPASS_CAPACITY_COOLDOWN_MS
  if (until > overpassCoolUntil) {
    overpassCoolUntil = until
    console.warn(
      `osm: capacity signal (${reason}) — cooling ${Math.round(OVERPASS_CAPACITY_COOLDOWN_MS / 1000)}s before next Overpass hit`,
    )
  }
}

/** Public Overpass chokes on a whole-city dump — split large bboxes into tiles. */
const OVERPASS_TILE_DEG = Number(process.env.OVERPASS_TILE_DEG || 0.12)
const OVERPASS_TILE_MIN_DEG = 0.03
const BUILDING_SELECTOR = 'way["building"]["addr:housenumber"]'
const STREET_SELECTOR = 'way["highway"]["name"]'
const placeBboxCache = new Map()

function osmObjectFromAreaId(areaId) {
  if (areaId >= 3_600_000_000) return { type: 'rel', id: areaId - 3_600_000_000 }
  if (areaId >= 2_400_000_000) return { type: 'way', id: areaId - 2_400_000_000 }
  return { type: 'rel', id: areaId }
}

function bboxSpanDeg(bbox) {
  return Math.max(bbox[2] - bbox[0], bbox[3] - bbox[1])
}

function splitBboxGrid(bbox, maxSpan) {
  const [west, south, east, north] = bbox
  const cols = Math.max(1, Math.ceil((east - west) / maxSpan))
  const rows = Math.max(1, Math.ceil((north - south) / maxSpan))
  const tiles = []
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      tiles.push([
        west + ((east - west) * col) / cols,
        south + ((north - south) * row) / rows,
        west + ((east - west) * (col + 1)) / cols,
        south + ((north - south) * (row + 1)) / rows,
      ])
    }
  }
  return tiles
}

function quarterBbox(bbox) {
  const [west, south, east, north] = bbox
  const midX = (west + east) / 2
  const midY = (south + north) / 2
  return [
    [west, south, midX, midY],
    [midX, south, east, midY],
    [west, midY, midX, north],
    [midX, midY, east, north],
  ]
}

function overpassTileQuery(place, selector, bbox) {
  const [west, south, east, north] = bbox
  const clip = `(${south},${west},${north},${east})`
  if (Number.isFinite(place.osm.areaId)) {
    return `[out:json][timeout:90];area(${place.osm.areaId})->.a;(${selector}(area.a)${clip};);out geom;`
  }
  return `[out:json][timeout:90];(${selector}${clip};);out geom;`
}

function mergeOsmElements(chunks) {
  const byKey = new Map()
  for (const element of chunks.flat()) {
    if (!element || element.id == null) continue
    byKey.set(`${element.type || 'way'}/${element.id}`, element)
  }
  return [...byKey.values()]
}

async function fetchNominatimBbox(place) {
  const osm = osmObjectFromAreaId(place.osm.areaId)
  const osmId = `${osm.type === 'rel' ? 'R' : osm.type === 'way' ? 'W' : 'N'}${osm.id}`
  const url = `https://nominatim.openstreetmap.org/lookup?osm_ids=${osmId}&format=json`
  progressDetail(`bbox Nominatim ${osmId}`)
  const response = await fetch(url, {
    headers: {
      'User-Agent': 'map-yasno/0.1 (local map build)',
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(30_000),
  })
  if (!response.ok) throw new Error(`Nominatim HTTP ${response.status} for ${place.id}`)
  const rows = await response.json()
  const box = rows?.[0]?.boundingbox
  if (!Array.isArray(box) || box.length < 4) {
    throw new Error(`Nominatim returned no bbox for ${place.id}`)
  }
  const south = Number(box[0])
  const north = Number(box[1])
  const west = Number(box[2])
  const east = Number(box[3])
  if (![west, south, east, north].every(Number.isFinite)) {
    throw new Error(`Nominatim bbox is invalid for ${place.id}`)
  }
  return [west, south, east, north]
}

async function resolvePlaceBbox(place) {
  if (placeBboxCache.has(place.id)) return placeBboxCache.get(place.id)
  let bbox
  if (Array.isArray(place.osm?.bbox) && place.osm.bbox.length === 4) {
    bbox = place.osm.bbox.map(Number)
  } else if (Number.isFinite(place.osm?.areaId)) {
    try {
      bbox = await fetchNominatimBbox(place)
    } catch (error) {
      console.warn(`osm: Nominatim bbox failed for ${place.id} (${error.message || error}) — Overpass`)
      const osm = osmObjectFromAreaId(place.osm.areaId)
      const query = `[out:json][timeout:30];${osm.type}(${osm.id});out bb;`
      progressDetail(`bbox ${osm.type} ${osm.id}`)
      const { parsed } = await fetchOverpass(query)
      const bounds = parsed.elements?.[0]?.bounds
      if (!bounds) throw new Error(`Overpass returned no bbox for ${place.id}`)
      bbox = [bounds.minlon, bounds.minlat, bounds.maxlon, bounds.maxlat]
    }
  } else {
    throw new Error(`place ${place.id}: need osm.areaId or osm.bbox`)
  }
  placeBboxCache.set(place.id, bbox)
  return bbox
}

async function fetchOsmTile(place, selector, bbox, kind, depth = 0) {
  const cached = await readTileCache(place, kind, bbox)
  if (cached) {
    progressDetail(`${kind} плитка з кешу ${cached.elements.length}`)
    return cached
  }
  try {
    const { parsed, host } = await fetchOverpass(overpassTileQuery(place, selector, bbox), {
      allowEmpty: true,
    })
    const elements = parsed.elements || []
    await writeTileCache(place, kind, bbox, elements, host)
    return { elements, host }
  } catch (error) {
    // 502/capacity is a busy public mirror, not a too-large tile — splitting would stampede Overpass.
    if (
      isCapacityOverpassError(error) ||
      bboxSpanDeg(bbox) <= OVERPASS_TILE_MIN_DEG ||
      depth >= 4
    ) {
      throw error
    }
    console.warn(
      `osm: ${place.id} ${kind} tile failed (${error.message || error}) — split ${bboxSpanDeg(bbox).toFixed(3)}°`,
    )
    const parts = quarterBbox(bbox)
    const chunks = []
    let host = null
    for (let i = 0; i < parts.length; i += 1) {
      progressDetail(`${kind} підплитка ${i + 1}/4`)
      const part = await fetchOsmTile(place, selector, parts[i], kind, depth + 1)
      chunks.push(part.elements)
      host = part.host || host
    }
    const elements = mergeOsmElements(chunks)
    await writeTileCache(place, kind, bbox, elements, host)
    return { elements, host }
  }
}

async function fetchOsmKind(place, selector, kind) {
  const bbox = await resolvePlaceBbox(place)
  const tiles = splitBboxGrid(bbox, OVERPASS_TILE_DEG)
  const chunks = []
  let host = null
  for (let i = 0; i < tiles.length; i += 1) {
    progressDetail(`${kind} плитка ${i + 1}/${tiles.length}`)
    const tile = await fetchOsmTile(place, selector, tiles[i], kind)
    chunks.push(tile.elements)
    host = tile.host || host
  }
  return { elements: mergeOsmElements(chunks), host, tiles: tiles.length }
}

function roundCoord(value) {
  return Math.round(Number(value) * 1e5) / 1e5
}

function isRetryableOverpassError(error) {
  return (
    error.status == null ||
    OVERPASS_RETRY_STATUSES.has(error.status) ||
    error.name === 'TimeoutError' ||
    error.name === 'AbortError' ||
    error.code === 'ECONNRESET' ||
    error.code === 'ETIMEDOUT' ||
    /did not return JSON|queue is full|Gateway Timeout|capacity|remark/i.test(String(error.message || ''))
  )
}

function isCapacityOverpassError(error) {
  const message = String(error?.message || '')
  if (/remark/i.test(message)) return false
  return (
    error?.status === 429 ||
    error?.status === 502 ||
    error?.status === 503 ||
    error?.status === 504 ||
    isCapacityMessage(message) ||
    /did not return JSON|Gateway Timeout|capacity/i.test(message)
  )
}

function tileCachePath(place, kind, bbox) {
  const key = bbox.map((value) => Number(value).toFixed(5)).join('_')
  return path.join(ROOT, 'data', 'osm-tiles', place.id, kind, `${key}.json`)
}

async function readTileCache(place, kind, bbox) {
  const full = tileCachePath(place, kind, bbox)
  try {
    const parsed = JSON.parse(await readFile(full, 'utf8'))
    if (!Array.isArray(parsed.elements) || parsed.remark) return null
    return { elements: parsed.elements, host: parsed.host || 'tile-cache' }
  } catch {
    return null
  }
}

async function writeTileCache(place, kind, bbox, elements, host) {
  const full = tileCachePath(place, kind, bbox)
  await mkdir(path.dirname(full), { recursive: true })
  const payload = JSON.stringify({ elements, host: host || null })
  const partial = `${full}.part`
  await writeFile(partial, payload)
  await rename(partial, full)
}

async function clearTileCache(place, kind) {
  await rm(path.join(ROOT, 'data', 'osm-tiles', place.id, kind), { recursive: true, force: true })
}

async function fetchOverpass(query, { allowEmpty = false } = {}) {
  const body = new URLSearchParams({ data: query })
  let lastError
  // Stick to one mirror for 2 tries before rotating — reduces cross-mirror stampede.
  for (let attempt = 0; attempt < OVERPASS_RETRIES; attempt += 1) {
    if (attempt > 0 && attempt % 2 === 0) {
      overpassEndpointIndex = (overpassEndpointIndex + 1) % OVERPASS_ENDPOINTS.length
    }
    const endpoint = OVERPASS_ENDPOINTS[overpassEndpointIndex % OVERPASS_ENDPOINTS.length]
    const host = new URL(endpoint).host
    await paceOverpass()
    if (attempt > 0) {
      // 20s, 40s, 80s… capped at 3 min on top of capacity cooldown
      const delayMs = Math.min(180_000, 20_000 * 2 ** (attempt - 1))
      const sec = Math.round(delayMs / 1000)
      progressDetail(
        `retry ${attempt}/${OVERPASS_RETRIES - 1} → ${host} через ${sec}с (чекаємо мережу, CPU≈0 — ок)`,
      )
      await sleep(delayMs)
    } else {
      progressDetail(`запит Overpass ${host} (до ~3 хв, CPU≈0 — нормально)`)
    }
    lastOverpassAt = Date.now()
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
          'User-Agent': 'map-yasno/0.1 (local map build; polite Overpass client)',
        },
        body,
        signal: AbortSignal.timeout(200_000),
      })
      const text = await response.text()
      if (!response.ok) {
        const snippet = text.replace(/\s+/g, ' ').slice(0, 160)
        const error = new Error(`Overpass HTTP ${response.status} (${host}): ${snippet}`)
        error.status = response.status
        if (isCapacityMessage(snippet) || response.status === 429 || response.status === 502) {
          armCapacityCooldown(`${response.status} ${host}`)
        }
        if (!OVERPASS_RETRY_STATUSES.has(response.status)) throw error
        lastError = error
        console.warn(`osm: ${error.message}`)
        continue
      }
      let parsed
      try {
        parsed = JSON.parse(text)
      } catch {
        const error = new Error(`Overpass did not return JSON (${host}): ${text.slice(0, 160)}`)
        error.status = 502
        armCapacityCooldown(`non-json ${host}`)
        lastError = error
        console.warn(`osm: ${error.message}`)
        continue
      }
      if (parsed.remark) {
        const error = new Error(`Overpass remark (${host}): ${parsed.remark}`)
        error.status = 502
        lastError = error
        console.warn(`osm: ${error.message}`)
        continue
      }
      if (!Array.isArray(parsed.elements)) {
        throw new Error(`Overpass returned no elements (${host})`)
      }
      if (!parsed.elements.length && !allowEmpty) {
        throw new Error(`Overpass returned no elements (${host})`)
      }
      return { text, parsed, host }
    } catch (error) {
      lastError = error
      console.warn(`osm: ${error.message || error}`)
      if (isCapacityMessage(error.message) || error.name === 'TimeoutError') {
        armCapacityCooldown(error.name || 'error')
      }
      if (!isRetryableOverpassError(error)) throw error
    }
  }
  throw lastError || new Error('Overpass download failed')
}

async function pathExists(full) {
  try {
    await access(full)
    return true
  } catch {
    return false
  }
}

async function writeOsmJson(osmPath, elements) {
  await mkdir(path.dirname(osmPath), { recursive: true })
  const payload = JSON.stringify({ elements })
  const partial = `${osmPath}.part`
  await writeFile(partial, payload)
  await rename(partial, osmPath)
}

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

function arg(name, fallback) {
  const hit = process.argv.find((item) => item.startsWith(`--${name}=`))
  return hit ? hit.slice(name.length + 3) : fallback
}

function flag(name) {
  return process.argv.includes(`--${name}`)
}

function streetParts(value) {
  let text = String(value)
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

function lineFromGeometry(geometry) {
  if (!Array.isArray(geometry) || geometry.length < 2) return null
  return geometry.map((point) => [roundCoord(point.lon), roundCoord(point.lat)])
}

/** Corridor polygon around a street centerline so villages show a visible zone, not a hairline. */
function bufferLine(coords, radiusM = 32) {
  if (!coords || coords.length < 2) return null
  const left = []
  const right = []
  for (let i = 0; i < coords.length; i += 1) {
    const prev = coords[Math.max(0, i - 1)]
    const next = coords[Math.min(coords.length - 1, i + 1)]
    const [lng, lat] = coords[i]
    const mLat = 110_540
    const mLng = 111_320 * Math.cos((lat * Math.PI) / 180)
    const ax = (next[0] - prev[0]) * mLng
    const ay = (next[1] - prev[1]) * mLat
    const alen = Math.hypot(ax, ay) || 1e-9
    const px = (-ay / alen) * radiusM
    const py = (ax / alen) * radiusM
    left.push([roundCoord(lng + px / mLng), roundCoord(lat + py / mLat)])
    right.push([roundCoord(lng - px / mLng), roundCoord(lat - py / mLat)])
  }
  const ring = [...left, ...right.reverse()]
  const first = ring[0]
  const last = ring[ring.length - 1]
  if (first[0] !== last[0] || first[1] !== last[1]) ring.push([first[0], first[1]])
  if (ring.length < 4) return null
  return ring
}

/**
 * Fill missing OSM caches. Prefer a local Dnipropetrovsk oblast PBF extract;
 * Overpass tiles stay as fallback. On failure does NOT write empty cache (so
 * the next build can retry); this run continues with in-memory empty OSM.
 */
async function ensureOsmFiles(place) {
  const buildingsPath = path.resolve(ROOT, osmBuildingsFile(place))
  const streetsPath = path.resolve(ROOT, osmStreetsFile(place))
  const needBuildings = !(await pathExists(buildingsPath))
  const needStreets = !(await pathExists(streetsPath))
  if (!needBuildings && !needStreets) {
    return { buildingsPath, streetsPath, buildingsOsm: null, streetsOsm: null }
  }

  /** @type {{ elements?: unknown[] } | null} */
  let buildingsOsm = null
  /** @type {{ elements?: unknown[] } | null} */
  let streetsOsm = null

  try {
    progressDetail('extract PBF')
    const pbfFile = await ensureOsmPbf({
      onProgress: (line) => progressDetail(line),
    })
    const bbox = await resolvePlaceBbox(place)
    const extracted = await extractPlaceFromPbf(pbfFile, bbox, {
      buildings: needBuildings,
      streets: needStreets,
      onProgress: (line) => progressDetail(line),
    })
    if (needBuildings) {
      await writeOsmJson(buildingsPath, extracted.buildings)
      await clearTileCache(place, 'buildings')
      console.log(`osm: wrote ${extracted.buildings.length} buildings from PBF`)
    }
    if (needStreets) {
      await writeOsmJson(streetsPath, extracted.streets)
      await clearTileCache(place, 'streets')
      console.log(`osm: wrote ${extracted.streets.length} streets from PBF`)
    }
    return { buildingsPath, streetsPath, buildingsOsm, streetsOsm }
  } catch (error) {
    console.warn(`osm: PBF extract failed for ${place.id} (${error.message || error}) — Overpass fallback`)
  }

  const download = async (kind, selector) => {
    progressDetail(`download ${kind}`)
    try {
      const { elements, host, tiles } = await fetchOsmKind(place, selector, kind)
      return { elements, host, tiles }
    } catch (error) {
      console.warn(
        `osm: giving up on ${place.id} ${kind} (${error.message || error}) — no cache written, retry later`,
      )
      return { elements: null, host: null, tiles: 0 }
    }
  }

  if (needBuildings) {
    const { elements, host, tiles } = await download('buildings', BUILDING_SELECTOR)
    if (elements) {
      await writeOsmJson(buildingsPath, elements)
      await clearTileCache(place, 'buildings')
      if (host) console.log(`osm: wrote ${elements.length} buildings from ${host} tiles=${tiles}`)
    } else {
      buildingsOsm = { elements: [] }
    }
  }
  if (needStreets) {
    const { elements, host, tiles } = await download('streets', STREET_SELECTOR)
    if (elements) {
      await writeOsmJson(streetsPath, elements)
      await clearTileCache(place, 'streets')
      if (host) console.log(`osm: wrote ${elements.length} streets from ${host} tiles=${tiles}`)
    } else {
      streetsOsm = { elements: [] }
    }
  }
  return { buildingsPath, streetsPath, buildingsOsm, streetsOsm }
}

async function readOsmJsonOrEmpty(full, inline) {
  if (inline) return inline
  try {
    return JSON.parse(await readFile(full, 'utf8'))
  } catch {
    return { elements: [] }
  }
}

function indexAddresses(addresses) {
  /** @type {Map<string, {street: string, house: string, city: string, parts: ReturnType<typeof streetParts>, groups: Set<string>}[]>} */
  const byHouse = new Map()
  for (const row of addresses) {
    const parts = streetParts(row.street)
    const house = normHouse(row.house)
    if (!parts.stems.length || !house) continue
    let list = byHouse.get(house)
    if (!list) {
      list = []
      byHouse.set(house, list)
    }
    let bucket = list.find(
      (item) =>
        item.parts.type === parts.type &&
        item.parts.ordinals === parts.ordinals &&
        item.parts.stems.join(' ') === parts.stems.join(' '),
    )
    if (!bucket) {
      bucket = {
        street: row.street,
        house: row.house,
        city: row.city || '',
        parts,
        groups: new Set(),
      }
      list.push(bucket)
    }
    for (const group of row.groups?.length ? row.groups : [row.group].filter(Boolean)) {
      bucket.groups.add(group)
    }
  }
  return byHouse
}

/** Aggregate DTEK houses → street-level group counts for highway matching. */
function indexStreetGroups(addresses) {
  /** @type {{ street: string, city: string, parts: ReturnType<typeof streetParts>, groupCounts: Map<string, number>, houses: number }[]} */
  const rows = []
  for (const row of addresses) {
    const parts = streetParts(row.street)
    if (!parts.stems.length) continue
    let bucket = rows.find(
      (item) =>
        item.city === (row.city || '') &&
        item.parts.type === parts.type &&
        item.parts.ordinals === parts.ordinals &&
        item.parts.stems.join(' ') === parts.stems.join(' '),
    )
    if (!bucket) {
      bucket = {
        street: row.street,
        city: row.city || '',
        parts,
        groupCounts: new Map(),
        houses: 0,
      }
      rows.push(bucket)
    }
    bucket.houses += 1
    const ids = row.groups?.length ? row.groups : [row.group].filter(Boolean)
    for (const id of ids) {
      bucket.groupCounts.set(id, (bucket.groupCounts.get(id) || 0) + 1)
    }
  }
  return rows
}

function lookupAddress(index, streetName, houseName) {
  const house = normHouse(houseName)
  const parts = streetParts(streetName)
  const list = index.get(house)
  if (!list?.length || !parts.stems.length) return null
  const hits = list.filter((item) => streetsCompatible(item.parts, parts))
  if (!hits.length) return null
  if (hits.length === 1) return hits[0]
  hits.sort((a, b) => {
    const typeScore = (item) => (parts.type && item.parts.type === parts.type ? 1 : 0)
    const stemScore = (item) => {
      const shared = item.parts.stems.filter((stem) => parts.stems.includes(stem)).length
      return shared * 2 - Math.abs(item.parts.stems.length - parts.stems.length)
    }
    return typeScore(b) - typeScore(a) || stemScore(b) - stemScore(a)
  })
  return hits[0]
}

function lookupStreet(
  index,
  streetName,
  { preferCities = null, cityDistanceKm = null, osmPartsByCity = null } = {},
) {
  const parts = streetParts(streetName)
  if (!parts.stems.length) return null
  const prefer = preferCities instanceof Set ? preferCities : null
  const dist = cityDistanceKm instanceof Map ? cityDistanceKm : null
  const osmByCity = osmPartsByCity instanceof Map ? osmPartsByCity : null

  // Skip neighbor DTEK rows when that neighbor already has the same street in OSM —
  // common names (Перемоги, Зелена) are separate streets, not "mis-tagged" ones.
  const hits = index.filter((item) => {
    if (!streetsCompatible(item.parts, parts)) return false
    if (prefer?.has(item.city)) return true
    const owned = osmByCity?.get(item.city)
    if (!owned?.length) return true
    return !owned.some((osmParts) => streetsCompatible(osmParts, parts))
  })
  if (!hits.length) return null
  hits.sort((a, b) => {
    const localScore = (item) => (prefer?.has(item.city) ? 1 : 0)
    const nearScore = (item) => dist?.get(item.city) ?? STREET_NEIGHBOR_KM
    const typeScore = (item) => (parts.type && item.parts.type === parts.type ? 1 : 0)
    const stemScore = (item) => {
      const shared = item.parts.stems.filter((stem) => parts.stems.includes(stem)).length
      return shared * 2 - Math.abs(item.parts.stems.length - parts.stems.length)
    }
    return (
      localScore(b) - localScore(a) ||
      nearScore(a) - nearScore(b) ||
      typeScore(b) - typeScore(a) ||
      stemScore(b) - stemScore(a) ||
      b.houses - a.houses
    )
  })
  return hits[0]
}

function haversineKm(a, b) {
  const toRad = (deg) => (deg * Math.PI) / 180
  const dLat = toRad(b[1] - a[1])
  const dLng = toRad(b[0] - a[0])
  const lat1 = toRad(a[1])
  const lat2 = toRad(b[1])
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2
  return 6371 * 2 * Math.asin(Math.sqrt(h))
}

/**
 * DTEK often lists a street under a neighbor settlement while OSM draws it here.
 * Auto-borrow only "orphan" neighbor rows (neighbor has DTEK name, no OSM highway
 * with that name). Known mis-tags can also be listed in place.streetDtekCities.
 */
const STREET_NEIGHBOR_KM = 25

function streetAddressesForPlace(place, allPlaces, allAddresses) {
  const extra = place.streetDtekCities || []
  const local = new Set([...place.dtekCities, ...extra])
  const neighborCities = new Set(local)
  /** @type {Map<string, number>} */
  const cityDistanceKm = new Map()
  for (const name of local) cityDistanceKm.set(name, 0)
  for (const other of allPlaces) {
    if (other.id === place.id) continue
    const km = haversineKm(place.center, other.center)
    if (km > STREET_NEIGHBOR_KM) continue
    for (const name of other.dtekCities) {
      neighborCities.add(name)
      const prev = cityDistanceKm.get(name)
      if (prev === undefined || km < prev) cityDistanceKm.set(name, km)
    }
  }
  return {
    localCities: local,
    cityDistanceKm,
    addresses: allAddresses.filter((row) => neighborCities.has(row.city)),
  }
}

function osmStreetPartsByCity(places, streetsOsmByPlaceId) {
  /** @type {Map<string, ReturnType<typeof streetParts>[]>} */
  const byCity = new Map()
  for (const place of places) {
    const osm = streetsOsmByPlaceId.get(place.id)
    const partsList = []
    for (const element of osm?.elements || []) {
      const name = element.tags?.name
      if (!name || !element.tags?.highway) continue
      const parts = streetParts(name)
      if (parts.stems.length) partsList.push(parts)
    }
    for (const city of place.dtekCities) byCity.set(city, partsList)
  }
  return byCity
}

/**
 * Full corridor paint only for groups that actually own a meaningful share of the street.
 * Otherwise one multi-house (10.1 on 1 of 27) would recolor the whole highway.
 */
function streetPaintGroups(groupCounts, houseCount) {
  const entries = [...groupCounts.entries()].sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'uk', { numeric: true }),
  )
  if (!entries.length) return { paint: [], all: [], primary: null }
  const primaryCount = entries[0][1]
  const threshold = Math.max(2, Math.ceil(houseCount * 0.15))
  const paint = []
  for (const [id, count] of entries) {
    if (!paint.length || count >= threshold || count / primaryCount >= 0.5) paint.push(id)
  }
  return { paint, all: entries.map(([id]) => id), primary: entries[0][0] }
}

function metersPerDeg(lat) {
  return { mLat: 110_540, mLng: 111_320 * Math.cos((lat * Math.PI) / 180) }
}

function distMeters(a, b) {
  const { mLat, mLng } = metersPerDeg((a[1] + b[1]) / 2)
  return Math.hypot((a[0] - b[0]) * mLng, (a[1] - b[1]) * mLat)
}

/** Sample the centerline every ~stepM so we can label stretches by nearest house. */
function densifyLine(coords, stepM = 22) {
  if (!coords || coords.length < 2) return []
  const out = [[coords[0][0], coords[0][1]]]
  for (let i = 1; i < coords.length; i += 1) {
    const a = coords[i - 1]
    const b = coords[i]
    const len = distMeters(a, b)
    const steps = Math.max(1, Math.ceil(len / stepM))
    for (let s = 1; s <= steps; s += 1) {
      const t = s / steps
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t])
    }
  }
  return out
}

/** One centroid per matched building (unique house), keyed by normalized street. */
function indexStreetAnchors(buildingFeatures, placeId) {
  /** @type {Map<string, { lng: number, lat: number, groups: string[] }[]>} */
  const byStreet = new Map()
  const seen = new Set()
  for (const feature of buildingFeatures || []) {
    const props = feature.properties || {}
    if (props.placeId !== placeId || !props.street || !props.group) continue
    const houseKey = `${props.street}\n${props.house || ''}`
    if (seen.has(houseKey)) continue
    seen.add(houseKey)
    const ring = feature.geometry?.coordinates?.[0]
    if (!Array.isArray(ring) || !ring.length) continue
    let lng = 0
    let lat = 0
    for (const point of ring) {
      lng += point[0]
      lat += point[1]
    }
    const n = ring.length
    const streetKey = normStreet(props.street)
    const groups = String(props.groups || props.group)
      .split('|')
      .filter(Boolean)
    if (!byStreet.has(streetKey)) byStreet.set(streetKey, [])
    byStreet.get(streetKey).push({ lng: lng / n, lat: lat / n, groups })
  }
  return byStreet
}

function nearestAnchor(pt, anchors, maxM = 95) {
  let best = null
  let bestD = maxM
  for (const anchor of anchors) {
    const d = distMeters(pt, [anchor.lng, anchor.lat])
    if (d < bestD) {
      best = anchor
      bestD = d
    }
  }
  return best
}

/** Paint queues on this house that are also significant for the street. */
function groupsForAnchor(anchor, paint) {
  if (!anchor) return []
  const hit = new Set(anchor.groups)
  return paint.filter((id) => hit.has(id))
}

function groupsKey(ids) {
  return ids.join('|')
}

/**
 * Cut a highway into contiguous runs by nearest building.
 * True multi houses (6.1|16.1) keep *all* matching queues on that stretch → overlays.
 * Single-queue stretches (13.1 vs 15.1) stay separate segments.
 */
function splitLineByAnchors(line, anchors, paint) {
  if (!anchors?.length || paint.length < 2) return []
  const samples = densifyLine(line, 22)
  if (samples.length < 2) return []
  const labeled = samples.map((pt) => ({
    pt,
    groups: groupsForAnchor(nearestAnchor(pt, anchors), paint),
  }))
  // Fill tiny null gaps from either neighbor so short gaps don't break runs.
  for (let i = 1; i < labeled.length - 1; i += 1) {
    if (labeled[i].groups.length) continue
    const left = groupsKey(labeled[i - 1].groups)
    const right = groupsKey(labeled[i + 1].groups)
    if (left && left === right) labeled[i].groups = [...labeled[i - 1].groups]
  }

  const runs = []
  let current = null
  for (const row of labeled) {
    if (!row.groups.length) {
      if (current?.coords.length >= 2) runs.push(current)
      current = null
      continue
    }
    const key = groupsKey(row.groups)
    if (!current || current.key !== key) {
      if (current?.coords.length >= 2) runs.push(current)
      const bridge = current ? current.coords[current.coords.length - 1] : null
      current = {
        key,
        groups: row.groups,
        coords: bridge ? [bridge, row.pt] : [row.pt],
      }
    } else {
      current.coords.push(row.pt)
    }
  }
  if (current?.coords.length >= 2) runs.push(current)

  // One corridor copy per queue on the run (overlap = multi overlay).
  const pieces = []
  for (const run of runs) {
    if (run.coords.length < 2) continue
    for (const group of run.groups) {
      pieces.push({ group, coords: run.coords })
    }
  }
  return pieces
}

function pushStreetFeature(features, onMap, {
  geometry,
  place,
  group,
  street,
  houses,
}) {
  onMap.set(group, (onMap.get(group) || 0) + 1)
  features.push({
    type: 'Feature',
    geometry,
    properties: {
      kind: 'street',
      placeId: place.id,
      city: place.label,
      // Segment label = this painted queue only (not every group on the street name).
      group,
      groups: group,
      street,
      house: null,
      houses,
      multi: false,
    },
  })
}

function joinBuildings(place, addresses, osm) {
  const index = indexAddresses(addresses)
  const features = []
  const onMap = new Map()
  let osmWithAddress = 0
  const matchedKeys = new Set()

  for (const element of osm.elements || []) {
    const tags = element.tags || {}
    const streetName = tags['addr:street']
    const houseName = tags['addr:housenumber']
    if (!streetName || !houseName) continue
    osmWithAddress += 1
    const hit = lookupAddress(index, streetName, houseName)
    if (!hit) continue
    const ring = ringFromGeometry(element.geometry)
    if (!ring) continue
    const groups = [...hit.groups].sort((a, b) => a.localeCompare(b, 'uk', { numeric: true }))
    matchedKeys.add(`${place.id}\n${normStreet(hit.street)}\n${normHouse(houseName)}`)
    const geometry = {
      type: 'Polygon',
      coordinates: [ring.map(([lng, lat]) => [roundCoord(lng), roundCoord(lat)])],
    }
    const groupsJoined = groups.join('|')
    const multi = groups.length > 1
    // One feature per queue so each group paints/filters on its own (no “hidden” twin).
    for (const group of groups) {
      onMap.set(group, (onMap.get(group) || 0) + 1)
      features.push({
        type: 'Feature',
        geometry,
        properties: {
          kind: 'building',
          placeId: place.id,
          city: hit.city || place.label,
          group,
          groups: groupsJoined,
          street: hit.street,
          house: hit.house,
          multi,
        },
      })
    }
  }

  return { features, onMap, osmWithAddress, matchedAddresses: matchedKeys.size }
}

function joinStreets(
  place,
  addresses,
  osm,
  {
    localCities = null,
    cityDistanceKm = null,
    osmPartsByCity = null,
    buildingFeatures = [],
  } = {},
) {
  const index = indexStreetGroups(addresses)
  const preferCities = localCities || new Set(addresses.map((row) => row.city))
  const anchorsByStreet = indexStreetAnchors(buildingFeatures, place.id)
  const features = []
  const onMap = new Map()
  const matchedStreetKeys = new Set()
  let osmNamed = 0
  let splitSegments = 0

  for (const element of osm.elements || []) {
    const tags = element.tags || {}
    const streetName = tags.name
    if (!streetName || !tags.highway) continue
    osmNamed += 1
    const hit = lookupStreet(index, streetName, {
      preferCities,
      cityDistanceKm,
      osmPartsByCity,
    })
    if (!hit) continue
    const line = lineFromGeometry(element.geometry)
    if (!line) continue
    let { paint } = streetPaintGroups(hit.groupCounts, hit.houses)
    if (!paint.length) continue
    matchedStreetKeys.add(`${place.id}\n${normStreet(hit.street)}`)
    const anchors = anchorsByStreet.get(normStreet(hit.street)) || []
    const runs =
      paint.length > 1 ? splitLineByAnchors(line, anchors, paint) : []

    if (runs.length) {
      for (const run of runs) {
        const ring = bufferLine(run.coords, 32)
        if (!ring) continue
        splitSegments += 1
        pushStreetFeature(features, onMap, {
          geometry: { type: 'Polygon', coordinates: [ring] },
          place,
          group: run.group,
          street: hit.street,
          houses: hit.houses,
        })
      }
      continue
    }

    // No trustworthy split: if every significant queue is a near-share twin
    // (counts within 50%), paint all of them as overlapping corridors; otherwise
    // only the leader (avoids lighting the whole street for a minority queue).
    const ring = bufferLine(line, 32)
    if (!ring) continue
    let emit = paint
    if (paint.length > 1) {
      const primaryCount = hit.groupCounts.get(paint[0]) || 0
      const nearTwins = paint.every((id) => {
        const n = hit.groupCounts.get(id) || 0
        return n / primaryCount >= 0.5
      })
      emit = nearTwins ? paint : [paint[0]]
    }
    for (const group of emit) {
      pushStreetFeature(features, onMap, {
        geometry: { type: 'Polygon', coordinates: [ring] },
        place,
        group,
        street: hit.street,
        houses: hit.houses,
      })
    }
  }

  return {
    features,
    onMap,
    osmNamed,
    matchedStreets: matchedStreetKeys.size,
    splitSegments,
  }
}

function mergeOnMap(target, source) {
  for (const [id, count] of source) {
    target.set(id, (target.get(id) || 0) + count)
  }
}

/** Rebuild onMap counters from already-written place chunk features. */
function onMapFromFeatures(features) {
  const onMap = new Map()
  for (const feature of features || []) {
    const group = feature?.properties?.group
    if (!group) continue
    onMap.set(group, (onMap.get(group) || 0) + 1)
  }
  return onMap
}

/** [west, south, east, north] from feature geometries; null if empty. */
function bboxFromFeatures(features) {
  let west = Infinity
  let south = Infinity
  let east = -Infinity
  let north = -Infinity
  let hit = false
  const eat = (point) => {
    if (!Array.isArray(point) || point.length < 2) return
    const lng = Number(point[0])
    const lat = Number(point[1])
    if (!Number.isFinite(lng) || !Number.isFinite(lat)) return
    hit = true
    if (lng < west) west = lng
    if (lng > east) east = lng
    if (lat < south) south = lat
    if (lat > north) north = lat
  }
  const walk = (coords) => {
    if (!Array.isArray(coords) || !coords.length) return
    if (typeof coords[0] === 'number') eat(coords)
    else for (const item of coords) walk(item)
  }
  for (const feature of features || []) walk(feature?.geometry?.coordinates)
  if (!hit) return null
  // Small pad so edges stay visible when panning.
  const padLng = Math.max(0.002, (east - west) * 0.02)
  const padLat = Math.max(0.002, (north - south) * 0.02)
  return [west - padLng, south - padLat, east + padLng, north + padLat]
}

function bboxAroundCenter(center, zoom = 12) {
  const [lng, lat] = Array.isArray(center) ? center : [34.61, 48.52]
  const span = Math.max(0.02, 0.35 / Math.max(1, Number(zoom) || 12))
  return [lng - span, lat - span, lng + span, lat + span]
}

async function writeJsonAtomic(filePathAbs, value) {
  await mkdir(path.dirname(filePathAbs), { recursive: true })
  const partial = `${filePathAbs}.part`
  await writeFile(partial, JSON.stringify(value))
  await rename(partial, filePathAbs)
}

function nextCalendarDay(isoDate) {
  if (!isoDate || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return null
  const [y, m, d] = isoDate.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d))
  dt.setUTCDate(dt.getUTCDate() + 1)
  return dt.toISOString().slice(0, 10)
}

function onMapFromPrevGroups(groups) {
  const onMap = new Map()
  for (const group of groups || []) {
    if (!group?.id) continue
    onMap.set(group.id, Number(group.onMap) || 0)
  }
  return onMap
}

/** Groups + today/tomorrow slots for the UI manifest. Geometry stays in places/*.json. */
function manifestGroupsFromSchedule({ schedule, allAddresses, placeMeta, onMap }) {
  const today = schedule.today
  const tomorrow = nextCalendarDay(today)
  const day = today ? schedule.days?.[today] || {} : {}
  const dayTomorrow =
    tomorrow && schedule.days?.[tomorrow] ? schedule.days[tomorrow] : null
  const hasTomorrow = Boolean(dayTomorrow && Object.keys(dayTomorrow).length)
  const houseCounts = new Map()
  for (const id of Object.keys(day)) houseCounts.set(id, 0)
  if (dayTomorrow) for (const id of Object.keys(dayTomorrow)) houseCounts.set(id, houseCounts.get(id) || 0)
  const manifestPlaces = getEnabledPlaces().filter((place) =>
    (placeMeta || []).some((row) => row.id === place.id),
  )
  const activeCitySet = new Set(manifestPlaces.flatMap((place) => place.dtekCities))
  for (const row of allAddresses) {
    if (!activeCitySet.has(row.city)) continue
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
  const groups = ids.map((id) => ({
    id,
    color: colorForGroupId(id),
    houses: houseCounts.get(id) || 0,
    onMap: onMap.get(id) || 0,
    slots: day[id]?.slots || [],
    slotsTomorrow: hasTomorrow ? dayTomorrow[id]?.slots || [] : undefined,
  }))
  return {
    today,
    tomorrow: hasTomorrow ? tomorrow : null,
    hasTomorrow,
    groups,
  }
}

/** Rewrite slots in map.json from SQLite. Place geometry files stay as they are. */
async function refreshScheduleManifest(outPath) {
  if (!(await pathExists(outPath))) {
    throw new Error('map.json missing — run full map:build first')
  }
  progress('map schedule · map.json')
  const prev = JSON.parse(await readFile(outPath, 'utf8'))
  if (!Array.isArray(prev.places) || !prev.places.length) {
    throw new Error('map.json has no places — run full map:build first')
  }
  const db = getDb(resolveSqlitePath())
  const allAddresses = listAddresses(db)
  const scheduleBundle = getScheduleBundle(db)
  const schedule = {
    today: scheduleBundle.today,
    updatedAt: scheduleBundle.updatedAt,
    days: scheduleBundle.days,
  }
  const { today, tomorrow, hasTomorrow, groups } = manifestGroupsFromSchedule({
    schedule,
    allAddresses,
    placeMeta: prev.places,
    onMap: onMapFromPrevGroups(prev.groups),
  })
  const payload = {
    ...prev,
    today,
    tomorrow,
    hasTomorrow,
    updatedAt: schedule.updatedAt || prev.updatedAt || null,
    legend: scheduleBundle.legend || prev.legend || {},
    groups,
  }
  await writeJsonAtomic(outPath, payload)
  console.log(
    `wrote ${outPath} (schedule only); today=${today} groups=${groups.length} updatedAt=${payload.updatedAt}`,
  )
}

async function main() {
  const outPath = path.resolve(ROOT, arg('out', 'data/map.json'))
  const placeArg = arg('place', '')
  const scheduleOnly = flag('schedule-only')
  const afterSchedule = flag('after-schedule')
  if (scheduleOnly || afterSchedule) {
    const db = getDb(resolveSqlitePath())
    const mapReady = await pathExists(outPath)
    const dirty = housesMapIsDirty(db)
    if (scheduleOnly) {
      await refreshScheduleManifest(outPath)
      return
    }
    if (mapReady && !dirty) {
      await refreshScheduleManifest(outPath)
      return
    }
    console.log(
      dirty
        ? 'after-schedule: groups changed — full map:build'
        : 'after-schedule: map.json missing — full map:build',
    )
  }

  // Swap the country dump for the oblast extract even when every place already
  // has osm-*.json caches (typical prod after deploy).
  try {
    progress('map OSM · PBF')
    await ensureOsmPbf({
      onProgress: (line) => progressDetail(line),
    })
  } catch (error) {
    console.warn(`osm: PBF prepare failed (${error.message || error}) — extract may fall back to Overpass`)
  }

  const db = getDb(resolveSqlitePath())
  // Capture before join so clicks during the build stay dirty for the next poll.
  const housesRevisionAtStart = getHousesRevision(db)
  const allAddresses = listAddresses(db)
  const scheduleBundle = getScheduleBundle(db)
  const dump = {
    meta: {
      streetsCount: new Set(allAddresses.map((row) => `${row.city}\n${row.street}`)).size,
      scheduleUpdatedAt: scheduleBundle.updatedAt,
    },
    legend: scheduleBundle.legend,
    schedule: {
      today: scheduleBundle.today,
      updatedAt: scheduleBundle.updatedAt,
      days: scheduleBundle.days,
    },
  }
  const citiesInDump = new Set(allAddresses.map((row) => row.city))

  const requested = placeArg ? resolvePlaces(placeArg) : getEnabledPlaces()
  const activePlaces = requested.filter((place) =>
    place.dtekCities.some((name) => citiesInDump.has(name)),
  )
  if (!activePlaces.length) {
    throw new Error(
      placeArg
        ? `no dumped DTEK addresses for --place=${placeArg}`
        : 'no dumped DTEK addresses match any enabled place in SQLite places',
    )
  }

  const buildingFeatures = []
  const streetFeatures = []
  const onMap = new Map()
  let osmWithAddress = 0
  let osmNamedStreets = 0
  let matchedAddresses = 0
  let matchedStreets = 0
  const placeMeta = []
  /** @type {{ id: string, features: unknown[], streets: unknown[] }[]} */
  const placeChunks = []
  let dtekHouses = 0
  const placesOutDir = path.join(path.dirname(outPath), 'places')

  /** @type {Map<string, { elements?: unknown[] }>} */
  const streetsOsmByPlaceId = new Map()
  let osmStep = 0
  for (const place of activePlaces) {
    osmStep += 1
    progress(`map ${osmStep}/${activePlaces.length} · OSM ${place.label}`)
    const ensured = await ensureOsmFiles(place)
    streetsOsmByPlaceId.set(place.id, {
      buildingsPath: ensured.buildingsPath,
      streetsPath: ensured.streetsPath,
      buildingsOsm: await readOsmJsonOrEmpty(ensured.buildingsPath, ensured.buildingsOsm),
      streetsOsm: await readOsmJsonOrEmpty(ensured.streetsPath, ensured.streetsOsm),
    })
  }
  const osmPartsByCity = osmStreetPartsByCity(
    activePlaces,
    new Map([...streetsOsmByPlaceId].map(([id, pack]) => [id, pack.streetsOsm])),
  )

  let joinStep = 0
  for (const place of activePlaces) {
    joinStep += 1
    progress(`map ${joinStep}/${activePlaces.length} · join ${place.label}`)
    const citySet = new Set(place.dtekCities)
    const addresses = allAddresses.filter((row) => citySet.has(row.city))
    const streetPool = streetAddressesForPlace(place, activePlaces, allAddresses)
    dtekHouses += addresses.length

    const pack = streetsOsmByPlaceId.get(place.id)
    const buildingsOsm = pack.buildingsOsm
    const streetsOsm = pack.streetsOsm

    const buildings = joinBuildings(place, addresses, buildingsOsm)
    const streets = joinStreets(place, streetPool.addresses, streetsOsm, {
      localCities: streetPool.localCities,
      cityDistanceKm: streetPool.cityDistanceKm,
      osmPartsByCity,
      buildingFeatures: buildings.features,
    })

    buildingFeatures.push(...buildings.features)
    streetFeatures.push(...streets.features)
    osmWithAddress += buildings.osmWithAddress
    osmNamedStreets += streets.osmNamed
    matchedAddresses += buildings.matchedAddresses
    matchedStreets += streets.matchedStreets
    mergeOnMap(onMap, buildings.onMap)
    mergeOnMap(onMap, streets.onMap)

    const bbox =
      bboxFromFeatures([...buildings.features, ...streets.features]) ||
      bboxAroundCenter(place.center, place.zoom)

    placeMeta.push({
      id: place.id,
      label: place.label,
      center: place.center,
      zoom: place.zoom,
      bbox,
      url: `/api/places/${place.id}`,
      dtekHouses: addresses.length,
      matchedBuildings: buildings.matchedAddresses,
      matchedStreets: streets.matchedStreets,
      streetSegments: streets.features.length,
      buildingFeatures: buildings.features.length,
      streetSplits: streets.splitSegments || 0,
    })
    placeChunks.push({
      id: place.id,
      features: buildings.features,
      streets: streets.features,
    })
    console.log(
      `place ${place.id}: dtek=${addresses.length} buildings=${buildings.matchedAddresses}/${buildings.osmWithAddress} feats=${buildings.features.length} streets=${streets.matchedStreets} segs=${streets.features.length}/${streets.osmNamed} splits=${streets.splitSegments || 0}`,
    )
  }
  await mkdir(placesOutDir, { recursive: true })
  for (const chunk of placeChunks) {
    const placePath = path.join(placesOutDir, `${chunk.id}.json`)
    await writeJsonAtomic(placePath, {
      id: chunk.id,
      type: 'FeatureCollection',
      features: chunk.features,
      streets: chunk.streets,
    })
    console.log(
      `wrote ${path.relative(ROOT, placePath)} buildings=${chunk.features.length} streets=${chunk.streets.length}`,
    )
  }

  // Partial --place= must not drop other settlements from the manifest.
  const rebuiltIds = new Set(placeMeta.map((place) => place.id))
  /** @type {typeof placeMeta} */
  let finalPlaceMeta = [...placeMeta]
  if (placeArg && (await pathExists(outPath))) {
    try {
      const prev = JSON.parse(await readFile(outPath, 'utf8'))
      for (const place of prev.places || []) {
        if (rebuiltIds.has(place.id)) continue
        const chunkPath = path.join(placesOutDir, `${place.id}.json`)
        if (!(await pathExists(chunkPath))) continue
        finalPlaceMeta.push(place)
        try {
          const chunk = JSON.parse(await readFile(chunkPath, 'utf8'))
          mergeOnMap(onMap, onMapFromFeatures([...(chunk.features || []), ...(chunk.streets || [])]))
          osmWithAddress += Number(place.matchedBuildings || 0)
          osmNamedStreets += Number(place.matchedStreets || 0)
          matchedAddresses += Number(place.matchedAddresses || place.matchedBuildings || 0)
          matchedStreets += Number(place.matchedStreets || 0)
          buildingFeatures.push(...(chunk.features || []))
          streetFeatures.push(...(chunk.streets || []))
          dtekHouses += Number(place.dtekHouses || 0)
        } catch {
          // keep meta even if chunk unreadable
        }
      }
      console.log(
        `merge: kept ${finalPlaceMeta.length - placeMeta.length} existing place(s), rebuilt ${placeMeta.length}`,
      )
    } catch (error) {
      console.warn(`merge: could not read previous manifest (${error.message})`)
    }
  }

  progress(`map writing map.json · ${finalPlaceMeta.length} place(s)`)

  const schedule = dump.schedule || {}
  const { today, tomorrow, hasTomorrow, groups } = manifestGroupsFromSchedule({
    schedule,
    allAddresses,
    placeMeta: finalPlaceMeta,
    onMap,
  })

  finalPlaceMeta = finalPlaceMeta.sort((a, b) => a.label.localeCompare(b.label, 'uk'))
  const defaultPlace =
    finalPlaceMeta.find((place) => place.id === 'kamyanske' || place.id === 'kamianske') ||
    finalPlaceMeta[0]

  await writeJsonAtomic(path.join(placesOutDir, 'index.json'), {
    places: finalPlaceMeta,
    defaultPlaceId: defaultPlace?.id || null,
  })

  // Manifest for UI: schedule + groups + place index. Geometry lives in /api/places/{id}.
  const payload = {
    city: defaultPlace?.label || finalPlaceMeta.map((place) => place.label).join(', '),
    defaultPlaceId: defaultPlace?.id || null,
    places: finalPlaceMeta,
    splitPlaces: true,
    today,
    tomorrow: hasTomorrow ? tomorrow : null,
    hasTomorrow,
    updatedAt: schedule.updatedAt || dump.meta?.scheduleUpdatedAt || null,
    legend: dump.legend || {},
    dtekHouses,
    dtekStreets: dump.meta?.streetsCount || null,
    osmBuildings: osmWithAddress,
    osmStreets: osmNamedStreets,
    matchedBuildings: matchedAddresses,
    matchedAddresses,
    matchedStreets,
    streetSegments: streetFeatures.length,
    buildingFeatures: buildingFeatures.length,
    groups,
    type: 'FeatureCollection',
    features: [],
    streets: [],
  }

  await writeJsonAtomic(outPath, payload)
  // Partial --place builds leave other settlements stale — keep the map dirty.
  if (!placeArg) setMapHousesRevision(housesRevisionAtStart, db)

  console.log(
    `wrote ${outPath} (manifest) + ${placeChunks.length} rebuilt place file(s); places=${finalPlaceMeta.length} buildings=${buildingFeatures.length} streetSegs=${streetFeatures.length} matchedStreets=${matchedStreets} dtek=${dtekHouses}`,
  )
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
