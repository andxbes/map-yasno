import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { NextResponse } from 'next/server'
import { DATA_DIR } from '../../../lib/paths'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET() {
  try {
    const file = path.join(DATA_DIR, 'map.json')
    const raw = await readFile(file, 'utf8')
    return new NextResponse(raw, {
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      },
    })
  } catch {
    return NextResponse.json(
      { error: 'map.json missing — use /admin → Побудувати карту' },
      { status: 404 },
    )
  }
}
