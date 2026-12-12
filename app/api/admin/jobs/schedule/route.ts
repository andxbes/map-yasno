import { NextResponse } from 'next/server'
import { isAdminRequest } from '../../../../../lib/admin-auth'
import { loadProjectEnvSync } from '../../../../../lib/env'
import { runScheduleRefresh } from '../../../../../lib/jobs'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

loadProjectEnvSync()

export async function POST(request: Request) {
  if (!isAdminRequest(request)) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  }
  const body = await request.json().catch(() => ({}))
  try {
    const forceBuild = Boolean(body.forceBuild)
    void runScheduleRefresh({ reason: 'admin', forceBuild }).catch(() => {})
    return NextResponse.json({
      ok: true,
      message: forceBuild
        ? 'Оновлення графіка + map:build запущено'
        : 'Оновлення графіка запущено',
    })
  } catch (error) {
    const status = Number((error as { status?: number }).status) || 500
    return NextResponse.json({ error: (error as Error).message }, { status })
  }
}
