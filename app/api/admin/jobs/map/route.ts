import { NextResponse } from 'next/server'
import { isAdminRequest } from '../../../../../lib/admin-auth'
import { runMapBuild } from '../../../../../lib/jobs'
import { loadProjectEnvSync } from '../../../../../lib/env'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

loadProjectEnvSync()

export async function POST(request: Request) {
  if (!isAdminRequest(request)) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  }
  try {
    const body = await request.json().catch(() => ({}))
    const places = Array.isArray(body.places)
      ? body.places.map((id: unknown) => String(id)).filter(Boolean)
      : []
    // Fire-and-forget: client polls /api/admin/status for progress.
    void runMapBuild({ places }).catch(() => {})
    return NextResponse.json({
      ok: true,
      message: places.length
        ? `map:build запущено для ${places.join(', ')}`
        : 'map:build запущено',
    })
  } catch (error) {
    const status = (error as { status?: number }).status || 500
    return NextResponse.json({ error: (error as Error).message }, { status })
  }
}
