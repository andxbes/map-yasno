import { createReadStream, existsSync, statSync } from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import { NextResponse } from 'next/server'
import { isAdminRequest } from '../../../../lib/admin-auth'
import { loadProjectEnvSync } from '../../../../lib/env'
import { resolveSqlitePath } from '../../../../lib/paths'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

loadProjectEnvSync()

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
