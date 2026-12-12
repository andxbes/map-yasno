import { NextResponse } from 'next/server'
import { isAdminRequest } from '../../../../lib/admin-auth'
import { loadProjectEnvSync, upsertEnvLocal } from '../../../../lib/env'
import { ENV_LOCAL_PATH } from '../../../../lib/paths'
import { existsSync, readFileSync } from 'node:fs'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

loadProjectEnvSync()

function readCookieFromEnvLocal() {
  if (!existsSync(ENV_LOCAL_PATH)) return ''
  const text = readFileSync(ENV_LOCAL_PATH, 'utf8')
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('DTEK_COOKIE=') || trimmed.startsWith('#')) continue
    let value = trimmed.slice('DTEK_COOKIE='.length).trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    return value
  }
  return String(process.env.DTEK_COOKIE || '')
}

export async function GET(request: Request) {
  if (!isAdminRequest(request)) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  }
  const cookie = readCookieFromEnvLocal()
  return NextResponse.json({
    hasCookie: Boolean(cookie),
    length: cookie.length,
  })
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
  upsertEnvLocal('DTEK_COOKIE', cookie)
  return NextResponse.json({ ok: true })
}
