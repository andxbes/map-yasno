import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { NextResponse } from 'next/server'
import { DATA_DIR } from '../../../../lib/paths'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const { id } = await context.params
  if (!/^[a-z0-9-]+$/i.test(id)) {
    return NextResponse.json({ error: 'bad id' }, { status: 400 })
  }
  try {
    const file = path.join(DATA_DIR, 'places', `${id}.json`)
    const raw = await readFile(file, 'utf8')
    return new NextResponse(raw, {
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-cache',
      },
    })
  } catch {
    return NextResponse.json({ error: 'place not found' }, { status: 404 })
  }
}
