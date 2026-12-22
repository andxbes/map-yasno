type Bucket = { count: number; resetAt: number }

const buckets = new Map<string, Bucket>()
const MAX_BUCKETS = 4_000

function prune(now: number) {
  if (buckets.size < MAX_BUCKETS) return
  for (const [key, bucket] of buckets) {
    if (now >= bucket.resetAt) buckets.delete(key)
  }
  if (buckets.size < MAX_BUCKETS) return
  const oldest = [...buckets.entries()].sort((a, b) => a[1].resetAt - b[1].resetAt)
  for (const [key] of oldest.slice(0, Math.ceil(buckets.size / 4))) buckets.delete(key)
}

export function envLimit(name: string, fallback: number) {
  const raw = Number(process.env[name] || fallback)
  if (!Number.isFinite(raw) || raw <= 0) return fallback
  return Math.floor(raw)
}

export function takeRateLimit(key: string, limit: number, windowMs = 60_000) {
  const now = Date.now()
  prune(now)
  let bucket = buckets.get(key)
  if (!bucket || now >= bucket.resetAt) {
    bucket = { count: 0, resetAt: now + windowMs }
    buckets.set(key, bucket)
  }
  bucket.count += 1
  if (bucket.count > limit) {
    return {
      ok: false as const,
      retryAfterSec: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)),
    }
  }
  return { ok: true as const, retryAfterSec: 0 }
}

export function tooManyRequests(retryAfterSec: number) {
  return Response.json(
    { error: 'too many requests' },
    {
      status: 429,
      headers: { 'Retry-After': String(Math.max(1, retryAfterSec || 1)) },
    },
  )
}

/** Without TRUST_PROXY every direct visitor shares `local`, so use the wider shared cap. */
export function publicClientLimit(ip: string, perClient: number, shared: number) {
  return ip === 'local' ? shared : perClient
}
