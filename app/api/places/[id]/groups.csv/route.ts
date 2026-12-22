import { NextResponse } from 'next/server'
import { clientIp } from '@/lib/admin-auth'
import { getDb, getHousesRevision, listHousesForCities } from '@/lib/db/index'
import { loadProjectEnvSync } from '@/lib/env'
import { cachedPlaceGroupsCsv, housesToCsv } from '@/lib/houses-csv'
import { resolveSqlitePath } from '@/lib/paths'
import { getPlaceById } from '@/lib/places-config'
import { envLimit, publicClientLimit, takeRateLimit, tooManyRequests } from '@/lib/rate-limit'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

loadProjectEnvSync()

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const { id } = await context.params
  const ip = clientIp(request)
  const gate = takeRateLimit(
    `places:${ip}`,
    publicClientLimit(ip, envLimit('PLACE_RATE_LIMIT', 60), envLimit('PLACE_SHARED_RATE_LIMIT', 180)),
  )
  if (!gate.ok) return tooManyRequests(gate.retryAfterSec)
  if (!/^[a-z0-9-]+$/i.test(id)) {
    return NextResponse.json({ error: 'bad id' }, { status: 400 })
  }
  const place = getPlaceById(id)
  if (!place || place.enabled === false) {
    return NextResponse.json({ error: 'place not found' }, { status: 404 })
  }

  const db = getDb(resolveSqlitePath())
  const revision = getHousesRevision(db)
  const entry = cachedPlaceGroupsCsv(id, revision, () =>
    housesToCsv(listHousesForCities(place.dtekCities || [], db)),
  )

  const headers = {
    etag: entry.etag,
    'cache-control': 'private, max-age=0, must-revalidate',
  }
  if (request.headers.get('if-none-match') === entry.etag) {
    return new NextResponse(null, { status: 304, headers })
  }

  return new NextResponse(entry.csv, {
    headers: {
      ...headers,
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="${id}-groups.csv"`,
    },
  })
}
