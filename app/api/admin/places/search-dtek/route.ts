import { NextResponse } from 'next/server'
import { isAdminRequest } from '../../../../../lib/admin-auth'
import {
  countDtekCities,
  getDb,
  replaceStreetsByCity,
  searchDtekCities,
} from '../../../../../lib/db/index'
import { loadProjectEnvSync } from '../../../../../lib/env'
import { resolveSqlitePath } from '../../../../../lib/paths'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

loadProjectEnvSync()

export async function GET(request: Request) {
  if (!isAdminRequest(request)) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  }
  const url = new URL(request.url)
  const q = url.searchParams.get('q') || ''
  const forceLive = url.searchParams.get('live') === '1'
  const db = getDb(resolveSqlitePath())

  let cities = searchDtekCities(q, 50, db)
  let source: 'sqlite' | 'dtek' | 'error' = 'sqlite'

  if (forceLive || (!cities.length && countDtekCities(db) === 0)) {
    try {
      const { fetchDtekStreetBook } = await import('../../../../../scripts/dump-dtek.js')
      const streets = await fetchDtekStreetBook()
      replaceStreetsByCity(streets, db)
      cities = searchDtekCities(q, 50, db)
      source = 'dtek'
    } catch (error) {
      source = 'error'
      return NextResponse.json({
        cities,
        source,
        error: (error as Error).message || 'dtek fetch failed',
      })
    }
  }

  return NextResponse.json({ cities, source })
}
