// @ts-nocheck
import { createHmac, timingSafeEqual } from 'node:crypto'
import { clearAdminLockout, getAdminLockout, getDb, recordAdminLoginFailure } from './db/index'
import { loadProjectEnvSync } from './env'
import { resolveSqlitePath } from './paths'

loadProjectEnvSync()

const COOKIE = 'map_yasno_admin'
const MAX_FAILS = 5
const LOCK_MS = 10 * 60 * 1000

function sessionSecret() {
  return (
    process.env.ADMIN_SESSION_SECRET ||
    process.env.ADMIN_PASSWORD ||
    'dev-insecure-admin-secret'
  )
}

function sign(value) {
  return createHmac('sha256', sessionSecret()).update(value).digest('hex')
}

export function createSessionToken() {
  const exp = Date.now() + 7 * 24 * 60 * 60 * 1000
  const payload = `ok.${exp}`
  return `${payload}.${sign(payload)}`
}

export function verifySessionToken(token) {
  if (!token || typeof token !== 'string') return false
  const parts = token.split('.')
  if (parts.length !== 3) return false
  const [flag, expRaw, sig] = parts
  if (flag !== 'ok') return false
  const exp = Number(expRaw)
  if (!Number.isFinite(exp) || exp < Date.now()) return false
  const payload = `${flag}.${expRaw}`
  const expected = sign(payload)
  try {
    return timingSafeEqual(Buffer.from(sig), Buffer.from(expected))
  } catch {
    return false
  }
}

export function parseCookies(header) {
  /** @type {Record<string, string>} */
  const out = {}
  for (const part of String(header || '').split(';')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    const key = part.slice(0, eq).trim()
    const raw = part.slice(eq + 1).trim()
    try {
      out[key] = decodeURIComponent(raw)
    } catch {
      out[key] = raw
    }
  }
  return out
}

export function isAdminRequest(request) {
  const cookies = parseCookies(request.headers.get('cookie'))
  return verifySessionToken(cookies[COOKIE])
}

export function adminCookieHeader(token) {
  return `${COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${7 * 24 * 60 * 60}`
}

export function clearAdminCookieHeader() {
  return `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`
}

export function trustProxy() {
  return process.env.TRUST_PROXY === '1'
}

export function clientIp(request) {
  if (!trustProxy()) return 'local'
  const xf = request.headers.get('x-forwarded-for')
  if (xf) return xf.split(',')[0].trim() || 'local'
  return request.headers.get('x-real-ip') || 'local'
}

const GLOBAL_LOCK_IP = '__global__'
const GLOBAL_MAX_FAILS = 20

function lockState(row, now) {
  if (row.locked_until && row.locked_until > now) {
    return {
      ok: false,
      retryAfterSec: Math.ceil((row.locked_until - now) / 1000),
      lockedUntil: row.locked_until,
    }
  }
  return null
}

export function checkLoginAllowed(ip) {
  const db = getDb(resolveSqlitePath())
  const now = Date.now()
  const globalLock = lockState(getAdminLockout(GLOBAL_LOCK_IP, db), now)
  if (globalLock) return globalLock
  const row = getAdminLockout(ip, db)
  const ipLock = lockState(row, now)
  if (ipLock) return ipLock
  return { ok: true, failCount: row.fail_count || 0 }
}

export function attemptAdminLogin(ip, password) {
  const expected = String(process.env.ADMIN_PASSWORD || '')
  if (!expected) {
    return { ok: false, error: 'ADMIN_PASSWORD is not set' }
  }
  const gate = checkLoginAllowed(ip)
  if (!gate.ok) return { ok: false, locked: true, retryAfterSec: gate.retryAfterSec }

  const a = Buffer.from(password || '')
  const b = Buffer.from(expected)
  const match = a.length === b.length && timingSafeEqual(a, b)
  const db = getDb(resolveSqlitePath())
  if (!match) {
    const row = recordAdminLoginFailure(ip, db)
    const globalRow = recordAdminLoginFailure(GLOBAL_LOCK_IP, db, GLOBAL_MAX_FAILS)
    const lockedUntil = Math.max(row.locked_until || 0, globalRow.locked_until || 0)
    if (lockedUntil > Date.now()) {
      return {
        ok: false,
        locked: true,
        retryAfterSec: Math.ceil((lockedUntil - Date.now()) / 1000),
      }
    }
    return {
      ok: false,
      remaining: Math.max(0, MAX_FAILS - (row.fail_count || 0)),
    }
  }
  clearAdminLockout(ip, db)
  return { ok: true, token: createSessionToken() }
}

export { COOKIE as ADMIN_COOKIE_NAME, LOCK_MS, MAX_FAILS }
