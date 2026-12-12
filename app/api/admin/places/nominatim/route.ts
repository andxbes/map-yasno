import { NextResponse } from 'next/server'
import { isAdminRequest } from '../../../../../lib/admin-auth'
import { loadProjectEnvSync } from '../../../../../lib/env'
import { slugifyPlaceId } from '../../../../../lib/places-config'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

loadProjectEnvSync()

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
  url.searchParams.set('limit', '8')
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
    return {
      displayName: row.display_name,
      label,
      id: slugifyPlaceId(label),
      center: [lon, lat],
      zoom: isRelation ? 12 : 14,
      osm: areaId
        ? { areaId, file: `data/osm-${slugifyPlaceId(label)}.json` }
        : {
            bbox,
            file: `data/osm-${slugifyPlaceId(label)}.json`,
          },
      osmType: row.osm_type,
      osmId: row.osm_id,
    }
  })
  return NextResponse.json({ results })
}
