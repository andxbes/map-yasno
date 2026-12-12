/**
 * JSON response with cache headers.
 * Do not manually gzip here: Next.js App Router strips `Content-Encoding` from
 * Route Handler responses but leaves the body compressed, so clients get binary
 * JSON and fail with JSON.parse. Rely on progressive `?part=` chunks instead.
 */
export function jsonResponse(
  raw: string | Buffer,
  init: {
    status?: number
    cacheControl?: string
    /** Accepted for API compatibility; ignored (see file comment). */
    acceptEncoding?: string | null
  } = {},
) {
  const headers = new Headers()
  headers.set('content-type', 'application/json; charset=utf-8')
  if (init.cacheControl) headers.set('cache-control', init.cacheControl)

  const body = typeof raw === 'string' ? raw : raw.toString('utf8')
  return new Response(body, { status: init.status || 200, headers })
}
