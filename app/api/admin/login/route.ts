import { NextResponse } from 'next/server'
import {
  adminCookieHeader,
  attemptAdminLogin,
  checkLoginAllowed,
  clientIp,
} from '../../../../lib/admin-auth'
import { loadProjectEnvSync } from '../../../../lib/env'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

loadProjectEnvSync()

export async function POST(request: Request) {
  const ip = clientIp(request)
  const gate = checkLoginAllowed(ip)
  if (!gate.ok) {
    return NextResponse.json(
      { ok: false, locked: true, retryAfterSec: gate.retryAfterSec },
      { status: 429 },
    )
  }
  const body = await request.json().catch(() => ({}))
  const result = attemptAdminLogin(ip, String(body.password || ''))
  if (!result.ok) {
    return NextResponse.json(result, { status: result.locked ? 429 : 401 })
  }
  const response = NextResponse.json({ ok: true })
  response.headers.set('set-cookie', adminCookieHeader(result.token!))
  return response
}
