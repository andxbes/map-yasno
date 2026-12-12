import { NextResponse } from 'next/server'
import { isAdminRequest } from '../../../../lib/admin-auth'
import { getDb, getDtekCookieInfo, setDtekCookie } from '../../../../lib/db/index'
import { loadProjectEnvSync } from '../../../../lib/env'
import { resolveSqlitePath } from '../../../../lib/paths'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

loadProjectEnvSync()

export async function GET(request: Request) {
  if (!isAdminRequest(request)) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  }
  const info = getDtekCookieInfo(getDb(resolveSqlitePath()))
  return NextResponse.json(info)
}

export async function POST(request: Request) {
  if (!isAdminRequest(request)) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  }
  const body = await request.json().catch(() => ({}))
  const cookie = String(body.cookie || '').trim()
  if (!cookie) {
    return NextResponse.json({ error: 'cookie required' }, { status: 400 })
  }
  setDtekCookie(cookie, getDb(resolveSqlitePath()))
  return NextResponse.json({ ok: true, store: 'sqlite' })
}

export async function DELETE(request: Request) {
  if (!isAdminRequest(request)) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  }
  setDtekCookie('', getDb(resolveSqlitePath()))
  return NextResponse.json({ ok: true, store: 'sqlite' })
}
