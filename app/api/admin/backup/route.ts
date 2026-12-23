import { createReadStream, existsSync, statSync } from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import { NextResponse } from 'next/server'
import { isAdminRequest } from '@/lib/admin-auth'
import { importSqliteDatabase } from '@/lib/db/import-sqlite'
import { loadProjectEnvSync } from '@/lib/env'
import { getActiveJob, nudgeScheduleCron, runMapBuild } from '@/lib/jobs'
import { resolveSqlitePath } from '@/lib/paths'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/** Large SQLite uploads (local → prod). */
export const maxDuration = 120

loadProjectEnvSync()

const MAX_IMPORT_BYTES = 512 * 1024 * 1024

export async function GET(request: Request) {
  if (!isAdminRequest(request)) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  }
  const dbPath = resolveSqlitePath()
  if (!existsSync(dbPath)) {
    return NextResponse.json({ error: 'database missing' }, { status: 404 })
  }
  const stat = statSync(dbPath)
  const stream = createReadStream(dbPath)
  const webStream = Readable.toWeb(stream) as unknown as ReadableStream
  return new NextResponse(webStream, {
    headers: {
      'content-type': 'application/octet-stream',
      'content-length': String(stat.size),
      'content-disposition': `attachment; filename="${path.basename(dbPath)}"`,
      'cache-control': 'no-store',
    },
  })
}

/** multipart field `file` — replace live SQLite (previous → *.bak). */
export async function POST(request: Request) {
  if (!isAdminRequest(request)) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  }
  if (getActiveJob()) {
    return NextResponse.json({ error: 'спочатку дочекайтесь завершення активної задачі' }, { status: 409 })
  }
  let form: FormData
  try {
    form = await request.formData()
  } catch {
    return NextResponse.json({ error: 'очікую multipart form-data з полем file' }, { status: 400 })
  }
  const entry = form.get('file')
  if (!(entry instanceof File)) {
    return NextResponse.json({ error: 'немає файлу (поле file)' }, { status: 400 })
  }
  if (entry.size <= 0) {
    return NextResponse.json({ error: 'порожній файл' }, { status: 400 })
  }
  if (entry.size > MAX_IMPORT_BYTES) {
    return NextResponse.json(
      { error: `файл завеликий (макс ${Math.round(MAX_IMPORT_BYTES / 1024 / 1024)} МБ)` },
      { status: 400 },
    )
  }
  const bytes = Buffer.from(await entry.arrayBuffer())
  try {
    const result = importSqliteDatabase(resolveSqlitePath(), bytes)
    // Imported scheduler.* is from another host — re-arm poll (stale next_run_at).
    nudgeScheduleCron({ reason: 'imported — schedule poll armed' })
    // SQLite has groups/schedule; map.json / places/* must be rebuilt from it.
    try {
      void runMapBuild({ places: [] }).catch(() => {})
    } catch {
      // Import already replaced the DB; a busy slot must not turn that into a 500.
    }
    return NextResponse.json({
      ok: true,
      message:
        'Базу замінено (попередня → *.bak). Запущено map:build; авто-графік переозброєно — стежте в «Останні задачі».',
      dbPath: path.basename(result.dbPath),
      bak: result.bakPath ? path.basename(result.bakPath) : null,
      mapBuild: true,
      scheduleNudge: true,
    })
  } catch (error) {
    const status = Number((error as { status?: number })?.status) || 500
    return NextResponse.json({ error: (error as Error).message || 'import failed' }, { status })
  }
}
