/**
 * Settlements registry helpers for dump/build.
 * Source of truth: SQLite table `places` (via lib/places-config).
 */

import {
  getPlaceById,
  listPlaces,
  validatePlace,
} from '../lib/places-config.ts'

/**
 * @typedef {{ id: string, label: string, enabled?: boolean, center: [number, number], zoom: number, dtekCities: string[], streetDtekCities?: string[], osm: { areaId?: number, bbox?: [number, number, number, number], file: string, streetsFile?: string } }} Place
 */

export function osmBuildingsFile(place) {
  return place.osm.file
}

export function osmStreetsFile(place) {
  return place.osm.streetsFile || `data/osm-streets-${place.id}.json`
}

/** @typedef {{ place: Place, cities: string[], streetsTotal: number, streetsDone: number, streetsPending: number, houses: number, complete: boolean, known: boolean }} PlaceCoverage */

export function loadPlaces() {
  const places = listPlaces({ includeDisabled: true })
  for (const place of places) validatePlace(place)
  return places
}

/** Kept for log lines that used to print the JSON path. */
export const PLACES_CONFIG_PATH = 'sqlite:places'

/** Lazy snapshots — avoid opening SQLite at module evaluate time. */
export function getEnabledPlaces() {
  return loadPlaces().filter((place) => place.enabled !== false)
}

/** @deprecated use loadPlaces() / getEnabledPlaces() */
export const PLACES = []
/** @deprecated use getEnabledPlaces() */
export const ENABLED_PLACES = []
/** @deprecated use loadPlaces() */
export const PLACE_BY_ID = new Map()

export function listPlaceIds(places = loadPlaces()) {
  return places.map((place) => place.id).join(', ')
}

/**
 * Resolve --place=auly,kamianske → Place[]. Empty / "all" → enabled places.
 * Always re-reads SQLite.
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
    const place = byId.get(id) || getPlaceById(id)
    if (!place) {
      throw new Error(`unknown --place=${id} (known: ${listPlaceIds(all) || '(none)'})`)
    }
    out.push(place)
  }
  return out
}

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

export function coverageForPlaces(places, state) {
  return places.map((place) =>
    placeCoverage(place, state.streetsByCity || {}, state.doneStreets || [], state.housesByStreet || {}),
  )
}

export function placesNeedingDump(places, state) {
  return coverageForPlaces(places, state).filter((row) => !row.complete)
}

export function formatCoverageLine(row) {
  const { place, streetsDone, streetsTotal, streetsPending, houses, complete, known } = row
  if (!known) return `${place.id}: DTEK names not in directory yet`
  const mark = complete ? 'done' : 'todo'
  return `${place.id}: ${mark} · streets ${streetsDone}/${streetsTotal} (pending ${streetsPending}) · houses≈${houses}`
}
