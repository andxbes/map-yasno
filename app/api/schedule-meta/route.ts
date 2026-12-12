import { NextResponse } from 'next/server'
import { getMeta, getDb } from '../../../lib/db/index'
import { resolveSqlitePath } from '../../../lib/paths'
import { loadProjectEnvSync } from '../../../lib/env'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

loadProjectEnvSync()

export async function GET() {
  try {
    const db = getDb(resolveSqlitePath())
    return NextResponse.json({
      today: getMeta(db, 'today'),
      updatedAt: getMeta(db, 'scheduleUpdatedAt'),
    })
  } catch {
    return NextResponse.json({ error: 'no schedule meta' }, { status: 404 })
  }
}
