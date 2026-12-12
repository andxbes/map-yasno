// @ts-nocheck
import { readFileSync, writeFileSync } from 'node:fs'
import { PLACES_CONFIG_PATH } from './paths'

export function readPlacesConfig() {
  return JSON.parse(readFileSync(PLACES_CONFIG_PATH, 'utf8'))
}

export function writePlacesConfig(config) {
  writeFileSync(PLACES_CONFIG_PATH, `${JSON.stringify(config, null, 2)}\n`)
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
      .replace(/[''`]/g, '')
      .split('')
      .map((ch) => (map.has(ch) ? map.get(ch) : ch))
      .join('')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'place'
  )
}

export function upsertPlace(place) {
  const config = readPlacesConfig()
  const places = Array.isArray(config.places) ? [...config.places] : []
  const idx = places.findIndex((row) => row.id === place.id)
  if (idx >= 0) places[idx] = { ...places[idx], ...place }
  else places.push(place)
  writePlacesConfig({ ...config, places })
  return place
}
