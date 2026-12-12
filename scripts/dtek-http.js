/**
 * DTEK AJAX transport via node:https (OpenSSL), not undici fetch.
 * Imperva often 403s Node's default fetch fingerprint; https.request gets through
 * more reliably from the same host/IP. Port of our map server is irrelevant here.
 */
import https from 'node:https'
import { URL } from 'node:url'

/** Fresh TCP/TLS each time — keep-alive pools make Imperva stickier after a 403. */
const dtekAgent = new https.Agent({
  keepAlive: false,
  maxSockets: 8,
})

/**
 * @param {string} url
 * @param {{
 *   method?: string,
 *   headers?: Record<string, string>,
 *   body?: string | URLSearchParams | null,
 *   timeoutMs?: number,
 * }} [opts]
 * @returns {Promise<{ status: number, headers: import('node:http').IncomingHttpHeaders, text: string, setCookies: string[] }>}
 */
export function dtekHttpsRequest(url, opts = {}) {
  const method = opts.method || 'GET'
  const headers = { ...(opts.headers || {}) }
  const timeoutMs = opts.timeoutMs ?? 30_000
  let payload = null
  if (opts.body != null) {
    payload = Buffer.from(String(opts.body), 'utf8')
    if (!headers['Content-Length'] && !headers['content-length']) {
      headers['Content-Length'] = String(payload.length)
    }
  }

  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (err, value) => {
      if (settled) return
      settled = true
      if (err) reject(err)
      else resolve(value)
    }

    let u
    try {
      u = new URL(url)
    } catch (error) {
      finish(error)
      return
    }

    const req = https.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || undefined,
        path: `${u.pathname}${u.search}`,
        method,
        headers,
        agent: dtekAgent,
        servername: u.hostname,
      },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => {
          const setCookies = res.headers['set-cookie']
          finish(null, {
            status: res.statusCode || 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
            setCookies: Array.isArray(setCookies) ? setCookies : setCookies ? [setCookies] : [],
          })
        })
      },
    )

    req.setTimeout(timeoutMs, () => {
      req.destroy(Object.assign(new Error(`dtek HTTPS timeout after ${timeoutMs}ms`), { code: 'ETIMEDOUT' }))
    })
    req.on('error', (error) => finish(error))
    if (payload) req.write(payload)
    req.end()
  })
}
