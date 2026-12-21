import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { NextResponse } from 'next/server'
import { jsonResponse } from '@/lib/http-gzip'
import { alignCitySchedule } from '@/lib/map/schedule'
import { DATA_DIR } from '@/lib/paths'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET(request: Request) {
  try {
    const file = path.join(DATA_DIR, 'map.json')
    const raw = await readFile(file, 'utf8')
    const aligned = alignCitySchedule(JSON.parse(raw))
    return jsonResponse(JSON.stringify(aligned), {
      // Date-sensitive after Kyiv midnight: do not keep yesterday's tomorrow.
      cacheControl: 'no-store',
      acceptEncoding: request.headers.get('accept-encoding'),
    })
  } catch {
    return NextResponse.json(
      { error: 'map.json missing — use /admin → Побудувати карту' },
      { status: 404 },
    )
  }
}
