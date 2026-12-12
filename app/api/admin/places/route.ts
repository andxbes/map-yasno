import { NextResponse } from 'next/server'
import { isAdminRequest } from '../../../../lib/admin-auth'
import { loadProjectEnvSync } from '../../../../lib/env'
import { listPlaces, patchPlace, upsertPlace } from '../../../../lib/places-config'
import { runPlaceDump } from '../../../../lib/jobs'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

loadProjectEnvSync()

export async function GET(request: Request) {
  if (!isAdminRequest(request)) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  }
  return NextResponse.json({ places: listPlaces({ includeDisabled: true }) })
}

export async function POST(request: Request) {
  if (!isAdminRequest(request)) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  }
  const body = await request.json().catch(() => ({}))
  const place = body.place
  if (!place?.id || !place?.label || !Array.isArray(place.dtekCities) || !place.osm) {
    return NextResponse.json({ error: 'invalid place' }, { status: 400 })
  }
  const hasArea = Number.isFinite(place.osm.areaId)
  const hasBbox = Array.isArray(place.osm.bbox) && place.osm.bbox.length === 4
  if (!hasArea && !hasBbox) {
    return NextResponse.json({ error: 'need osm.areaId or osm.bbox' }, { status: 400 })
  }
  if (!place.osm.file) place.osm.file = `data/osm-${place.id}.json`
  if (!Array.isArray(place.center) || place.center.length !== 2) {
    return NextResponse.json({ error: 'center [lng,lat] required' }, { status: 400 })
  }
  if (!place.zoom) place.zoom = 13
  place.enabled = place.enabled !== false
  upsertPlace(place)

  let dump = null
  if (body.startDump) {
    try {
      dump = await runPlaceDump(place.id)
    } catch (error) {
      return NextResponse.json({
        ok: true,
        place,
        dumpError: (error as Error).message,
      })
    }
  }
  return NextResponse.json({ ok: true, place, dump })
}

export async function PATCH(request: Request) {
  if (!isAdminRequest(request)) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  }
  const body = await request.json().catch(() => ({}))
  try {
    const place = patchPlace(body.id, body.patch || {})
    return NextResponse.json({ ok: true, place })
  } catch (error) {
    const message = (error as Error).message
    const status = /not found/i.test(message) ? 404 : 400
    return NextResponse.json({ error: message }, { status })
  }
}
