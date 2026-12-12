// @ts-nocheck
/**
 * Settlements registry in SQLite (not config/places.json).
 * Shared by Next API and CLI scripts (no `server-only`).
 */
import { getDb } from './db/index'
import { resolveSqlitePath } from './paths'

function db() {
  return getDb(resolveSqlitePath())
}

function rowToPlace(row) {
  let place
  try {
    place = JSON.parse(row.config_json || '{}')
  } catch {
    place = {}
  }
  return {
    ...place,
    id: row.id,
    label: row.label,
    enabled: row.enabled !== 0,
  }
}

export function validatePlace(place) {
  const osm = place?.osm
  const hasArea = Number.isFinite(osm?.areaId)
  const hasBbox = Array.isArray(osm?.bbox) && osm.bbox.length === 4
  if (!place?.id || !place?.label || !Array.isArray(place.dtekCities) || !osm?.file || (!hasArea && !hasBbox)) {
    throw new Error(
      `invalid place ${JSON.stringify(place?.id || place)} (need osm.areaId or osm.bbox + file)`,
    )
  }
  if (!Array.isArray(place.center) || place.center.length !== 2) {
    throw new Error(`place ${place.id}: center [lng,lat] required`)
  }
  return place
}

export function listPlaces({ includeDisabled = true } = {}) {
  const rows = db()
    .prepare(
      `SELECT id, label, enabled, config_json
       FROM places
       ORDER BY sort_order ASC, label ASC`,
    )
    .all()
  const places = rows.map(rowToPlace)
  if (includeDisabled) return places
  return places.filter((place) => place.enabled !== false)
}

export function readPlacesConfig() {
  return { places: listPlaces({ includeDisabled: true }) }
}

export function getPlaceById(id) {
  const row = db().prepare('SELECT id, label, enabled, config_json FROM places WHERE id = ?').get(id)
  return row ? rowToPlace(row) : null
}

export function upsertPlace(place) {
  validatePlace(place)
  const enabled = place.enabled === false ? 0 : 1
  const payload = {
    ...place,
    enabled: place.enabled !== false,
    zoom: place.zoom || 13,
    osm: {
      ...place.osm,
      file: place.osm.file || `data/osm-${place.id}.json`,
    },
  }
  const existing = db().prepare('SELECT sort_order FROM places WHERE id = ?').get(place.id)
  const sortOrder =
    existing?.sort_order ??
    Number(db().prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM places').get()?.n || 0)

  db()
    .prepare(
      `INSERT INTO places (id, label, enabled, sort_order, config_json)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         label = excluded.label,
         enabled = excluded.enabled,
         config_json = excluded.config_json`,
    )
    .run(place.id, place.label, enabled, sortOrder, JSON.stringify(payload))

  return getPlaceById(place.id)
}

export function patchPlace(id, patch) {
  const current = getPlaceById(id)
  if (!current) throw new Error(`place not found: ${id}`)
  return upsertPlace({ ...current, ...patch, id, osm: { ...current.osm, ...(patch.osm || {}) } })
}

export function writePlacesConfig(config) {
  const places = Array.isArray(config?.places) ? config.places : []
  const tx = db().transaction(() => {
    db().prepare('DELETE FROM places').run()
    let order = 0
    for (const place of places) {
      validatePlace(place)
      db()
        .prepare(
          `INSERT INTO places (id, label, enabled, sort_order, config_json)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(
          place.id,
          place.label,
          place.enabled === false ? 0 : 1,
          order++,
          JSON.stringify({ ...place, enabled: place.enabled !== false }),
        )
    }
  })
  tx()
}

export function slugifyPlaceId(label) {
  const map = new Map([
    ['а', 'a'],
    ['б', 'b'],
    ['в', 'v'],
    ['г', 'h'],
    ['ґ', 'g'],
    ['д', 'd'],
    ['е', 'e'],
    ['є', 'ye'],
    ['ж', 'zh'],
    ['з', 'z'],
    ['и', 'y'],
    ['і', 'i'],
    ['ї', 'yi'],
    ['й', 'y'],
    ['к', 'k'],
    ['л', 'l'],
    ['м', 'm'],
    ['н', 'n'],
    ['о', 'o'],
    ['п', 'p'],
    ['р', 'r'],
    ['с', 's'],
    ['т', 't'],
    ['у', 'u'],
    ['ф', 'f'],
    ['х', 'kh'],
    ['ц', 'ts'],
    ['ч', 'ch'],
    ['ш', 'sh'],
    ['щ', 'shch'],
    ['ь', ''],
    ['ю', 'yu'],
    ['я', 'ya'],
  ])
  return (
    String(label || '')
      .toLowerCase()
      .replace(/['’`]/g, '')
      .split('')
      .map((ch) => (map.has(ch) ? map.get(ch) : ch))
      .join('')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'place'
  )
}
