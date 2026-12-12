import { NextResponse } from 'next/server'
import { checkLoginAllowed, clientIp, isAdminRequest } from '../../../../lib/admin-auth'
import { getDb, getMeta, listJobRuns } from '../../../../lib/db/index'
import { loadProjectEnvSync } from '../../../../lib/env'
import { schedulerStatus } from '../../../../lib/jobs'
import { resolveSqlitePath } from '../../../../lib/paths'
import { readPlacesConfig } from '../../../../lib/places-config'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

loadProjectEnvSync()

export async function GET(request: Request) {
  const ip = clientIp(request)
  const lock = checkLoginAllowed(ip)
  if (!isAdminRequest(request)) {
    return NextResponse.json({
      authenticated: false,
      lock: lock.ok ? null : { locked: true, retryAfterSec: lock.retryAfterSec },
    })
  }
  const db = getDb(resolveSqlitePath())
  return NextResponse.json({
    authenticated: true,
    scheduler: schedulerStatus(),
    meta: {
      today: getMeta(db, 'today'),
      updatedAt: getMeta(db, 'scheduleUpdatedAt'),
    },
    places: (readPlacesConfig().places || []).map((p: { id: string; label: string; enabled?: boolean }) => ({
      id: p.id,
      label: p.label,
      enabled: p.enabled !== false,
    })),
    jobs: listJobRuns(15, db),
  })
}
