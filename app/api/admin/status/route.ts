import { NextResponse } from 'next/server'
import { checkLoginAllowed, clientIp, isAdminRequest } from '../../../../lib/admin-auth'
import { getDb, getMeta, listJobRuns } from '../../../../lib/db/index'
import { loadProjectEnvSync } from '../../../../lib/env'
import { resolveAppTimeZone } from '../../../../lib/format-time'
import { schedulerStatus } from '../../../../lib/jobs'
import { resolveSqlitePath } from '../../../../lib/paths'
import { listPlaces } from '../../../../lib/places-config'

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
  const scheduler = schedulerStatus()
  const jobs = listJobRuns(15, db)

  // Live street coverage for a running houses dump (works even without PROGRESS lines).
  let dumpProgress = null
  const running = jobs.find((j: { status: string; kind: string }) => j.status === 'running' && j.kind === 'houses')
  if (running || scheduler.activeJob?.kind === 'houses') {
    let placesJson: string[] = []
    try {
      const raw = running?.places_json
      placesJson = raw ? JSON.parse(raw) : []
    } catch {
      placesJson = []
    }
    const places = placesJson.length
      ? listPlaces({ includeDisabled: true }).filter((p: { id: string }) => placesJson.includes(p.id))
      : listPlaces({ includeDisabled: false })
    const cities = [...new Set(places.flatMap((p: { dtekCities?: string[] }) => p.dtekCities || []))]
    if (cities.length) {
      const placeholders = cities.map(() => '?').join(',')
      const total = db
        .prepare(`SELECT COUNT(*) AS c FROM streets_by_city WHERE city IN (${placeholders})`)
        .get(...cities).c
      const done = db
        .prepare(`SELECT COUNT(*) AS c FROM done_streets WHERE city IN (${placeholders})`)
        .get(...cities).c
      const houses = db
        .prepare(`SELECT COUNT(*) AS c FROM houses WHERE city IN (${placeholders})`)
        .get(...cities).c
      const pct = total ? Math.min(100, Math.round((done / total) * 100)) : 0
      dumpProgress = {
        done,
        total,
        houses,
        pct,
        label: `${done}/${total} вулиць · ${houses} буд. · ${pct}%`,
      }
    }
  }

  const runningAny = jobs.find((j: { status: string }) => j.status === 'running')
  const jobProgress = scheduler.activeJob?.progress
    || runningAny?.message
    || null

  return NextResponse.json({
    authenticated: true,
    timeZone: resolveAppTimeZone(),
    scheduler,
    dumpProgress,
    jobProgress,
    meta: {
      today: getMeta(db, 'today'),
      updatedAt: getMeta(db, 'scheduleUpdatedAt'),
    },
    places: listPlaces({ includeDisabled: true }).map((p: { id: string; label: string; enabled?: boolean }) => ({
      id: p.id,
      label: p.label,
      enabled: p.enabled !== false,
    })),
    jobs,
  })
}
