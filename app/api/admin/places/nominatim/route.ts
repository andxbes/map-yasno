import { NextResponse } from 'next/server'
import { isAdminRequest } from '@/lib/admin-auth'
import { loadProjectEnvSync } from '@/lib/env'
import { slugifyPlaceId } from '@/lib/places-config'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

loadProjectEnvSync()

/** Soft bias toward the Kamianske / Kamianskyi raion cluster (not hard-bounded). */
const VIEWBOX = '33.8,49.3,35.6,47.9'

function placeIdFromRow(label: string, row: Record<string, unknown>) {
  const address = (row.address || {}) as Record<string, string>
  const regionHint =
    address.municipality ||
    address.county ||
    address.state_district ||
    address.state ||
    ''
  const base = slugifyPlaceId(label)
  const region = slugifyPlaceId(regionHint).replace(/-(hromada|raion|oblast|gromada)$/i, '')
  if (!region || region === base) return base
  return `${base}-${region}`.slice(0, 48)
}

export async function GET(request: Request) {
  if (!isAdminRequest(request)) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  }
  const q = new URL(request.url).searchParams.get('q') || ''
  if (q.trim().length < 2) {
    return NextResponse.json({ results: [] })
  }
  const url = new URL('https://nominatim.openstreetmap.org/search')
  url.searchParams.set('q', q)
  url.searchParams.set('format', 'json')
  url.searchParams.set('addressdetails', '1')
  url.searchParams.set('countrycodes', 'ua')
  url.searchParams.set('limit', '20')
  url.searchParams.set('viewbox', VIEWBOX)
  url.searchParams.set('bounded', '0')
  const res = await fetch(url, {
    headers: {
      'user-agent': 'map-yasno-admin/1.0 (local settlement wizard)',
      accept: 'application/json',
    },
  })
  if (!res.ok) {
    return NextResponse.json({ error: `nominatim ${res.status}` }, { status: 502 })
  }
  const raw = await res.json()
  const results = (Array.isArray(raw) ? raw : []).map((row) => {
    const lat = Number(row.lat)
    const lon = Number(row.lon)
    const isRelation = row.osm_type === 'relation'
    const areaId = isRelation && Number.isFinite(Number(row.osm_id))
      ? 3_600_000_000 + Number(row.osm_id)
      : null
    const bbox = Array.isArray(row.boundingbox)
      ? [
          Number(row.boundingbox[2]),
          Number(row.boundingbox[0]),
          Number(row.boundingbox[3]),
          Number(row.boundingbox[1]),
        ]
      : null
    const label =
      row.address?.village ||
      row.address?.town ||
      row.address?.city ||
      row.address?.municipality ||
      row.display_name?.split(',')[0] ||
      q
    const id = placeIdFromRow(label, row)
    return {
      displayName: row.display_name,
      label,
      id,
      center: [lon, lat],
      zoom: isRelation ? 12 : 14,
      osm: areaId
        ? { areaId, file: `data/osm-${id}.json` }
        : {
            bbox,
            file: `data/osm-${id}.json`,
          },
      osmType: row.osm_type,
      osmId: row.osm_id,
    }
  })
  return NextResponse.json({ results })
}
