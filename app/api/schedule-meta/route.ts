import { NextResponse } from 'next/server'
import { getMeta, getDb } from '@/lib/db/index'
import { calendarDateInKyiv, effectiveScheduleToday } from '@/lib/map/schedule'
import { resolveSqlitePath } from '@/lib/paths'
import { loadProjectEnvSync } from '@/lib/env'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

loadProjectEnvSync()

function scheduleHasDate(db: ReturnType<typeof getDb>, date: string) {
  return Boolean(db.prepare('SELECT 1 AS ok FROM schedule_slots WHERE date = ? LIMIT 1').get(date))
}

export async function GET() {
  try {
    const db = getDb(resolveSqlitePath())
    const storedToday = getMeta(db, 'today')
    const kyivToday = calendarDateInKyiv()
    return NextResponse.json({
      today: effectiveScheduleToday(storedToday, kyivToday, Boolean(storedToday && scheduleHasDate(db, kyivToday))),
      updatedAt: getMeta(db, 'scheduleUpdatedAt'),
    })
  } catch {
    return NextResponse.json({ error: 'no schedule meta' }, { status: 404 })
  }
}
