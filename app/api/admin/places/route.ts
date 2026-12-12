import { NextResponse } from 'next/server'
import { isAdminRequest } from '../../../../lib/admin-auth'
import { loadProjectEnvSync } from '../../../../lib/env'
import { readPlacesConfig, upsertPlace } from '../../../../lib/places-config'
import { runPlaceDump } from '../../../../lib/jobs'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

loadProjectEnvSync()

export async function GET(request: Request) {
  if (!isAdminRequest(request)) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  }
  const config = readPlacesConfig()
  return NextResponse.json({ places: config.places || [] })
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
  const config = readPlacesConfig()
  const places = config.places || []
  const idx = places.findIndex((row: { id: string }) => row.id === body.id)
  if (idx < 0) return NextResponse.json({ error: 'not found' }, { status: 404 })
  places[idx] = { ...places[idx], ...body.patch }
  const { writePlacesConfig } = await import('../../../../lib/places-config')
  writePlacesConfig({ ...config, places })
  return NextResponse.json({ ok: true, place: places[idx] })
}
