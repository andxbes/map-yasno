import { NextResponse } from 'next/server'
import { clientIp } from '@/lib/admin-auth'
import { loadProjectEnvSync } from '@/lib/env'
import { envLimit, publicClientLimit, takeRateLimit, tooManyRequests } from '@/lib/rate-limit'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

loadProjectEnvSync()

const MAX_FIELD = 120

export async function GET(request: Request) {
  const ip = clientIp(request)
  const limit = publicClientLimit(
    ip,
    envLimit('STREET_OUTAGE_RATE_LIMIT', 20),
    envLimit('STREET_OUTAGE_SHARED_RATE_LIMIT', 60),
  )
  const gate = takeRateLimit(`street-outages:${ip}`, limit)
  if (!gate.ok) return tooManyRequests(gate.retryAfterSec)

  const url = new URL(request.url)
  const city = url.searchParams.get('city') || ''
  const street = url.searchParams.get('street') || ''
  if (city.length > MAX_FIELD || street.length > MAX_FIELD) {
    return NextResponse.json({ ok: false, error: 'city or street is too long' }, { status: 400 })
  }
  try {
    const { getStreetOutages } = await import('../../../scripts/street-outages.js')
    const payload = await getStreetOutages(city, street)
    return NextResponse.json(payload)
  } catch (error) {
    const status = Number((error as { status?: number })?.status) || 502
    const retryAfterSec = Number((error as { retryAfterSec?: number })?.retryAfterSec) || 0
    return NextResponse.json(
      {
        ok: false,
        error: (error as Error).message,
        blocked: (error as { code?: string })?.code === 'DTEK_BLOCKED',
      },
      {
        status,
        headers: status === 429 ? { 'Retry-After': String(Math.max(1, retryAfterSec || 1)) } : undefined,
      },
    )
  }
}
