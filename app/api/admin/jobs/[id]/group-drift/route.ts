import { NextResponse } from 'next/server'
import { isAdminRequest } from '../../../../../../lib/admin-auth'
import { getDb, groupDriftMeta, listGroupDrift } from '../../../../../../lib/db/index'
import { loadProjectEnvSync } from '../../../../../../lib/env'
import { groupDriftToCsv } from '../../../../../../lib/group-drift'
import { resolveSqlitePath } from '../../../../../../lib/paths'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

loadProjectEnvSync()

type Ctx = { params: Promise<{ id: string }> }

export async function GET(request: Request, context: Ctx) {
  if (!isAdminRequest(request)) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  }
  const { id: rawId } = await context.params
  const id = Number(rawId)
  if (!Number.isFinite(id) || id <= 0) {
    return NextResponse.json({ error: 'invalid job id' }, { status: 400 })
  }
  const db = getDb(resolveSqlitePath())
  const meta = groupDriftMeta(db)
  if (!meta.count || meta.jobId !== id) {
    return NextResponse.json({ error: 'no group drift for this job' }, { status: 404 })
  }
  const rows = listGroupDrift(db)
  const csv = groupDriftToCsv(rows)
  const stamp = (meta.updatedAt || '').slice(0, 19).replace(/[:T]/g, '-') || 'export'
  return new NextResponse(csv, {
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="group-drift-job-${id}-${stamp}.csv"`,
      'cache-control': 'no-store',
    },
  })
}
