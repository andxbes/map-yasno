/**
 * Loads settlement config from config/places.json and helpers for dump/build.
 *
 * Edit the JSON to add places. dtekCities must be exact DTEK directory names.
 * osm.areaId = 3600000000 + OSM relation id (Overpass area).
 */

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const PLACES_CONFIG_PATH = path.join(ROOT, 'config', 'places.json')

/**
 * osm: either Overpass area (3600000000+relationId) or bbox [west,south,east,north]
 * when the settlement has no admin relation (e.g. village node only).
 * streetDtekCities — optional extra DTEK directory names used only for highway
 * matching (known mis-tags), without dumping those cities as this place.
 * @typedef {{ id: string, label: string, enabled?: boolean, center: [number, number], zoom: number, dtekCities: string[], streetDtekCities?: string[], osm: { areaId?: number, bbox?: [number, number, number, number], file: string, streetsFile?: string } }} Place
 */

/** Buildings cache path from config; streets default to data/osm-streets-{id}.json */
export function osmBuildingsFile(place) {
  return place.osm.file
}

export function osmStreetsFile(place) {
  return place.osm.streetsFile || `data/osm-streets-${place.id}.json`
}

/** @typedef {{ place: Place, cities: string[], streetsTotal: number, streetsDone: number, streetsPending: number, houses: number, complete: boolean, known: boolean }} PlaceCoverage */

export function loadPlaces() {
  const raw = JSON.parse(readFileSync(PLACES_CONFIG_PATH, 'utf8'))
  if (!Array.isArray(raw.places) || !raw.places.length) {
    throw new Error(`config/places.json: expected non-empty "places" array`)
  }
  for (const place of raw.places) {
    const osm = place?.osm
    const hasArea = Number.isFinite(osm?.areaId)
    const hasBbox = Array.isArray(osm?.bbox) && osm.bbox.length === 4
    if (!place?.id || !place?.label || !Array.isArray(place.dtekCities) || !osm?.file || (!hasArea && !hasBbox)) {
      throw new Error(
        `config/places.json: invalid place ${JSON.stringify(place?.id || place)} (need osm.areaId or osm.bbox + file)`,
      )
    }
  }
  return raw.places
}

/** @type {Place[]} — snapshot at process start; prefer loadPlaces() after admin edits. */
export const PLACES = loadPlaces()

/** Enabled places only (default dump/build set). */
export const ENABLED_PLACES = PLACES.filter((place) => place.enabled !== false)

/** @type {Map<string, Place>} */
export const PLACE_BY_ID = new Map(PLACES.map((place) => [place.id, place]))

export function listPlaceIds(places = loadPlaces()) {
  return places.map((place) => place.id).join(', ')
}

/**
 * Resolve --place=auly,kamianske (comma-separated ids) → Place[].
 * Empty / "all" → all enabled places. Always re-reads config/places.json.
 * @param {string} raw
 * @param {{ includeDisabled?: boolean }} [opts]
 */
export function resolvePlaces(raw, opts = {}) {
  const all = loadPlaces()
  const enabled = all.filter((place) => place.enabled !== false)
  const byId = new Map(all.map((place) => [place.id, place]))
  const text = String(raw || '').trim()
  const pool = opts.includeDisabled ? all : enabled
  if (!text || text === 'all') return [...pool]

  const ids = text
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
  const out = []
  for (const id of ids) {
    const place = byId.get(id)
    if (!place) {
      throw new Error(`unknown --place=${id} (known: ${listPlaceIds(all)})`)
    }
    out.push(place)
  }
  return out
}

/**
 * Exact DTEK city names that exist in streetsByCity for the given places.
 * @param {Record<string, unknown>} streetsByCity
 * @param {Place[]} places
 */
export function dtekCitiesForPlaces(streetsByCity, places) {
  const available = new Set(Object.keys(streetsByCity || {}))
  const matched = []
  const missing = []
  for (const place of places) {
    let hit = false
    for (const name of place.dtekCities) {
      if (available.has(name)) {
        matched.push(name)
        hit = true
      }
    }
    if (!hit) missing.push(place.id)
  }
  return { matched: [...new Set(matched)], missing }
}

function streetKey(city, street) {
  return `${city}\n${street}`
}

/**
 * How far a place is loaded in the DTEK checkpoint.
 * @param {Place} place
 * @param {Record<string, string[]>} streetsByCity
 * @param {Iterable<string>} doneStreets
 * @param {Record<string, unknown[]>} [housesByStreet]
 * @returns {PlaceCoverage}
 */
export function placeCoverage(place, streetsByCity, doneStreets, housesByStreet = {}) {
  const done = doneStreets instanceof Set ? doneStreets : new Set(doneStreets || [])
  const cities = place.dtekCities.filter((name) => Object.hasOwn(streetsByCity || {}, name))
  let streetsTotal = 0
  let streetsDone = 0
  let houses = 0
  for (const city of cities) {
    const streets = streetsByCity[city] || []
    for (const street of streets) {
      streetsTotal += 1
      const key = streetKey(city, street)
      if (done.has(key)) streetsDone += 1
      const rows = housesByStreet[key]
      if (Array.isArray(rows)) houses += rows.length
    }
  }
  const streetsPending = Math.max(0, streetsTotal - streetsDone)
  return {
    place,
    cities,
    streetsTotal,
    streetsDone,
    streetsPending,
    houses,
    complete: streetsTotal > 0 && streetsPending === 0,
    known: cities.length > 0,
  }
}

/**
 * @param {Place[]} places
 * @param {object} state checkpoint-like { streetsByCity, doneStreets, housesByStreet }
 */
export function coverageForPlaces(places, state) {
  return places.map((place) =>
    placeCoverage(place, state.streetsByCity || {}, state.doneStreets || [], state.housesByStreet || {}),
  )
}

/** Places that still have streets to fetch (or unknown until page is opened). */
export function placesNeedingDump(places, state) {
  return coverageForPlaces(places, state).filter((row) => !row.complete)
}

export function formatCoverageLine(row) {
  const { place, streetsDone, streetsTotal, streetsPending, houses, complete, known } = row
  if (!known) return `${place.id}: DTEK names not in directory yet`
  const mark = complete ? 'done' : 'todo'
  return `${place.id}: ${mark} · streets ${streetsDone}/${streetsTotal} (pending ${streetsPending}) · houses≈${houses}`
}
