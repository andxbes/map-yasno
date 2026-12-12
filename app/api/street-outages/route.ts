import { NextResponse } from 'next/server'
import { loadProjectEnvSync } from '../../../lib/env'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

loadProjectEnvSync()

export async function GET(request: Request) {
  const url = new URL(request.url)
  const city = url.searchParams.get('city') || ''
  const street = url.searchParams.get('street') || ''
  try {
    const { getStreetOutages } = await import('../../../scripts/street-outages.mjs')
    const payload = await getStreetOutages(city, street)
    return NextResponse.json(payload)
  } catch (error) {
    const status = Number((error as { status?: number })?.status) || 502
    return NextResponse.json(
      {
        ok: false,
        error: (error as Error).message,
        blocked: (error as { code?: string })?.code === 'DTEK_BLOCKED',
      },
      { status },
    )
  }
}
