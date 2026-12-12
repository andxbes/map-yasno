import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { NextResponse } from 'next/server'
import { getMeta, getDb } from '../../../lib/db/index'
import { DATA_DIR, resolveSqlitePath } from '../../../lib/paths'
import { loadProjectEnvSync } from '../../../lib/env'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

loadProjectEnvSync()

export async function GET() {
  try {
    const file = path.join(DATA_DIR, 'schedule-meta.json')
    const raw = await readFile(file, 'utf8')
    return new NextResponse(raw, {
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      },
    })
  } catch {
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
}
