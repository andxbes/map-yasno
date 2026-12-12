import { NextResponse } from 'next/server'
import { clearAdminCookieHeader } from '../../../../lib/admin-auth'

export const runtime = 'nodejs'

export async function POST() {
  const response = NextResponse.json({ ok: true })
  response.headers.set('set-cookie', clearAdminCookieHeader())
  return response
}
