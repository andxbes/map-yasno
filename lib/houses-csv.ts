import { csvEscape } from './group-drift'

export type HouseCsvRow = {
  city?: string
  street?: string
  house?: string
  groups?: string[] | string
}

function groupsCell(groups: HouseCsvRow['groups']) {
  if (Array.isArray(groups)) return groups.filter(Boolean).join('|')
  return String(groups ?? '')
}

/** UTF-8 BOM so Excel opens Cyrillic correctly. Not written to disk. */
export function housesToCsv(rows: HouseCsvRow[]) {
  const lines = [
    'city,street,house,groups',
    ...rows.map((row) =>
      [row.city, row.street, row.house, groupsCell(row.groups)].map(csvEscape).join(','),
    ),
  ]
  return `\uFEFF${lines.join('\n')}\n`
}

type CsvCacheEntry = { revision: number; etag: string; csv: string }

const memory = new Map<string, CsvCacheEntry>()

export function placeGroupsCsvEtag(placeId: string, revision: number) {
  return `"${placeId}-${revision}"`
}

/** Last generated CSV per place, keyed by housesRevision. RAM only. */
export function cachedPlaceGroupsCsv(
  placeId: string,
  revision: number,
  build: () => string,
): CsvCacheEntry {
  const hit = memory.get(placeId)
  if (hit && hit.revision === revision) return hit
  const entry = {
    revision,
    etag: placeGroupsCsvEtag(placeId, revision),
    csv: build(),
  }
  memory.set(placeId, entry)
  return entry
}

export function clearPlaceGroupsCsvCache(placeId?: string) {
  if (placeId) memory.delete(placeId)
  else memory.clear()
}
