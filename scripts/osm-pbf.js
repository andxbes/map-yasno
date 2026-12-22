/**
 * Local OSM extract from Geofabrik ukraine-latest.osm.pbf.
 * Public Overpass often sits in 502/capacity; a country PBF is a one-time download.
 */

import { createReadStream, createWriteStream } from 'node:fs'
import { access, mkdir, rename, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const parseOsm = createRequire(import.meta.url)('osm-pbf-parser')

const DEFAULT_PBF_URL = 'https://download.geofabrik.de/europe/ukraine-latest.osm.pbf'
const NODE_PAD_DEG = 0.05

function pbfPath() {
  return path.resolve(ROOT, process.env.OSM_PBF_PATH || 'data/ukraine-latest.osm.pbf')
}

function pbfUrl() {
  return process.env.OSM_PBF_URL || DEFAULT_PBF_URL
}

async function pathExists(full) {
  try {
    await access(full)
    return true
  } catch {
    return false
  }
}

function inBbox(lon, lat, bbox) {
  return lon >= bbox[0] && lat >= bbox[1] && lon <= bbox[2] && lat <= bbox[3]
}

function expandBbox(bbox, pad) {
  return [bbox[0] - pad, bbox[1] - pad, bbox[2] + pad, bbox[3] + pad]
}

function forEachPbfBatch(file, onBatch) {
  return new Promise((resolve, reject) => {
    const stream = createReadStream(file).pipe(parseOsm())
    stream.on('data', (items) => {
      try {
        onBatch(items)
      } catch (error) {
        stream.destroy()
        reject(error)
      }
    })
    stream.on('end', resolve)
    stream.on('error', reject)
  })
}

export async function ensureUkrainePbf({ onProgress } = {}) {
  const dest = pbfPath()
  if (await pathExists(dest)) {
    const info = await stat(dest)
    if (info.size > 50_000_000) return dest
  }

  await mkdir(path.dirname(dest), { recursive: true })
  const url = pbfUrl()
  onProgress?.(`качаю ${url}`)
  const response = await fetch(url, {
    headers: { 'User-Agent': 'map-yasno/0.1 (local map build; Geofabrik extract)' },
    redirect: 'follow',
  })
  if (!response.ok || !response.body) {
    throw new Error(`PBF download HTTP ${response.status} (${url})`)
  }

  const partial = `${dest}.part`
  const total = Number(response.headers.get('content-length') || 0)
  let got = 0
  let lastPct = -1
  const file = createWriteStream(partial)
  try {
    for await (const chunk of response.body) {
      got += chunk.length
      if (!file.write(chunk)) {
        await new Promise((resolve) => file.once('drain', resolve))
      }
      if (total > 0) {
        const pct = Math.floor((got / total) * 100)
        if (pct !== lastPct && pct % 5 === 0) {
          lastPct = pct
          onProgress?.(`PBF ${pct}% (${Math.round(got / 1e6)} / ${Math.round(total / 1e6)} МБ)`)
        }
      }
    }
    await new Promise((resolve, reject) => {
      file.end((error) => (error ? reject(error) : resolve()))
    })
    await rename(partial, dest)
  } catch (error) {
    file.destroy()
    throw error
  }
  onProgress?.(`PBF готовий ${Math.round(got / 1e6)} МБ`)
  return dest
}

/**
 * Extract addressed buildings and named highways inside bbox.
 * Geometry matches Overpass `out geom`: [{ lat, lon }, ...].
 */
export async function extractPlaceFromPbf(pbfFile, bbox, { buildings = true, streets = true, onProgress } = {}) {
  const nodeBox = expandBbox(bbox, NODE_PAD_DEG)
  /** @type {Map<number, { lat: number, lon: number }>} */
  const nodes = new Map()

  onProgress?.('PBF nodes')
  await forEachPbfBatch(pbfFile, (items) => {
    for (const item of items) {
      if (item.type !== 'node') continue
      if (!inBbox(item.lon, item.lat, nodeBox)) continue
      nodes.set(Number(item.id), { lat: item.lat, lon: item.lon })
    }
  })

  const buildingEls = []
  const streetEls = []
  onProgress?.(`PBF ways · nodes=${nodes.size}`)
  await forEachPbfBatch(pbfFile, (items) => {
    for (const item of items) {
      if (item.type !== 'way') continue
      const tags = item.tags || {}
      const isBuilding = buildings && tags.building && tags['addr:housenumber']
      const isStreet = streets && tags.highway && tags.name
      if (!isBuilding && !isStreet) continue

      const geometry = []
      let touches = false
      let missing = false
      for (const ref of item.refs || []) {
        const node = nodes.get(Number(ref))
        if (!node) {
          missing = true
          break
        }
        geometry.push({ lat: node.lat, lon: node.lon })
        if (inBbox(node.lon, node.lat, bbox)) touches = true
      }
      if (missing || !touches || geometry.length < 2) continue

      const element = {
        type: 'way',
        id: Number(item.id),
        tags,
        geometry,
      }
      if (isBuilding) buildingEls.push(element)
      if (isStreet) streetEls.push(element)
    }
  })

  return { buildings: buildingEls, streets: streetEls, nodes: nodes.size }
}
