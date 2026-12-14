import { NextResponse } from 'next/server'
import { checkLoginAllowed, clientIp, isAdminRequest } from '@/lib/admin-auth'
import { getDb, getMeta, listJobRuns } from '@/lib/db/index'
import { ensureScheduler } from '@/lib/ensure-scheduler'
import { loadProjectEnvSync } from '@/lib/env'
import { resolveAppTimeZone } from '@/lib/format-time'
import { getActiveJob, schedulerStatus } from '@/lib/jobs'
import { resolveSqlitePath } from '@/lib/paths'
import { listPlaces } from '@/lib/places-config'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

loadProjectEnvSync()

export async function GET(request: Request) {
  // Heal a dead in-process timer if boot/layout missed it (admin is view-only).
  ensureScheduler()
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

  // Live street coverage only while THIS process actually runs a houses dump
  // (imported DBs often still have stale job_runs.status=running).
  let dumpProgress = null
  const liveHouses = getActiveJob()?.kind === 'houses'
  const running = liveHouses
    ? jobs.find((j: { status: string; kind: string }) => j.status === 'running' && j.kind === 'houses')
    : null
  if (liveHouses) {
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

  const live = getActiveJob()
  const jobProgress = live?.progress
    || (live
      ? jobs.find((j: { id?: number; status: string }) => j.status === 'running' && j.id === live.jobId)
          ?.message
      : null)
    || null

  // «map 3/9 · OSM Кам'янське · запит Overpass …»
  let mapProgress = null
  if (live?.kind === 'map' && jobProgress) {
    const match = String(jobProgress).match(/^map\s+(\d+)\s*\/\s*(\d+)\s*·\s*(.+)$/i)
    if (match) {
      const done = Number(match[1])
      const total = Number(match[2])
      const rest = match[3].trim()
      const pct = total ? Math.min(100, Math.round((done / total) * 100)) : 0
      mapProgress = {
        done,
        total,
        pct,
        phase: /^join\b/i.test(rest) ? 'join' : /OSM|Overpass|запит|пауза|retry|download/i.test(rest) ? 'osm' : 'map',
        label: `${done}/${total} · ${rest}`,
        waitingNetwork: /Overpass|запит|пауза|retry|чекаємо/i.test(rest),
      }
    }
  }

  return NextResponse.json({
    authenticated: true,
    timeZone: resolveAppTimeZone(),
    scheduler,
    dumpProgress,
    mapProgress,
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
