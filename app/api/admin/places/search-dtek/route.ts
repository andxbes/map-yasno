import { NextResponse } from 'next/server'
import { isAdminRequest } from '../../../../../lib/admin-auth'
import { getDb, searchDtekCities } from '../../../../../lib/db/index'
import { loadProjectEnvSync } from '../../../../../lib/env'
import { resolveSqlitePath } from '../../../../../lib/paths'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

loadProjectEnvSync()

export async function GET(request: Request) {
  if (!isAdminRequest(request)) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  }
  const q = new URL(request.url).searchParams.get('q') || ''
  const cities = searchDtekCities(q, 50, getDb(resolveSqlitePath()))
  return NextResponse.json({ cities })
}
