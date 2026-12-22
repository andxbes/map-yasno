import { NextResponse } from 'next/server'
import { clientIp } from '@/lib/admin-auth'
import { jsonResponse } from '@/lib/http-gzip'
import { readPlaceChunk } from '@/lib/place-chunks'
import { envLimit, publicClientLimit, takeRateLimit, tooManyRequests } from '@/lib/rate-limit'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const CACHE = 'public, max-age=60, stale-while-revalidate=600'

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
  const part = new URL(request.url).searchParams.get('part') || 'all'
  if (part !== 'all' && part !== 'streets' && part !== 'buildings') {
    return NextResponse.json({ error: 'bad part' }, { status: 400 })
  }
  try {
    const data = await readPlaceChunk(id)
    const body =
      part === 'streets'
        ? { id, streets: Array.isArray(data.streets) ? data.streets : [] }
        : part === 'buildings'
          ? { id, features: Array.isArray(data.features) ? data.features : [] }
          : {
              id: data.id || id,
              features: Array.isArray(data.features) ? data.features : [],
              streets: Array.isArray(data.streets) ? data.streets : [],
            }
    return jsonResponse(JSON.stringify(body), {
      cacheControl: CACHE,
      acceptEncoding: request.headers.get('accept-encoding'),
    })
  } catch {
    return NextResponse.json({ error: 'place not found' }, { status: 404 })
  }
}
