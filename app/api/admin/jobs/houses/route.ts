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
    // Long job — client polls status; dump then map:build when build≠false.
    void runHousesRebuild({ places, build: body.build !== false }).catch(() => {})
    return NextResponse.json({
      ok: true,
      message: 'Дамп груп запущено (потім автоматично map:build)',
    })
  } catch (error) {
    const status = Number((error as { status?: number }).status) || 500
    return NextResponse.json({ error: (error as Error).message }, { status })
  }
}
