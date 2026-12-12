import { NextResponse } from 'next/server'
import { isAdminRequest } from '../../../../../lib/admin-auth'
import { loadProjectEnvSync } from '../../../../../lib/env'
import { runHousesRebuild } from '../../../../../lib/jobs'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

loadProjectEnvSync()

export async function POST(request: Request) {
  if (!isAdminRequest(request)) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  }
  const body = await request.json().catch(() => ({}))
  const places = Array.isArray(body.places) ? body.places.map(String) : []
  if (!places.length) {
    return NextResponse.json({ error: 'select places' }, { status: 400 })
  }
  try {
    const result = await runHousesRebuild({ places, build: body.build !== false })
    return NextResponse.json({ ...result, ok: true, message: 'Групи оновлено' })
  } catch (error) {
    const status = Number((error as { status?: number }).status) || 500
    return NextResponse.json({ error: (error as Error).message }, { status })
  }
}
