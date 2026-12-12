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
    // fire-and-forget long job but await start validation
    const result = await runScheduleRefresh({
      reason: 'admin',
      forceBuild: Boolean(body.forceBuild),
    })
    return NextResponse.json({
      ...result,
      ok: true,
      message: result.changed ? 'Графік оновлено' : 'Графік без змін (build за потреби)',
    })
  } catch (error) {
    const status = Number((error as { status?: number }).status) || 500
    return NextResponse.json({ error: (error as Error).message }, { status })
  }
}
