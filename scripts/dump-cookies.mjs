#!/usr/bin/env node
/**
 * Refresh DTEK_COOKIE in config/serve.env.
 *
 * 1) Try Node via node:https
 * 2) If WAF — spawn system Chrome, open shutdowns; solve captcha in that window.
 *    Cookies via Chrome DevTools Protocol (raw WebSocket) — no Playwright.
 * 3) Or attach: DTEK_COOKIES_CDP=http://127.0.0.1:9222
 *
 *   npm run dump:cookies
 *   DTEK_COOKIES_KEEP_CHROME=1 …   # leave Chrome open
 *   DTEK_COOKIES_CHROME=/usr/bin/google-chrome-stable
 */

import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { dtekHttpsRequest } from './dtek-http.mjs'
import { classifyDtekBlock, looksLikeGeoBlock, looksLikeWafBody } from './dtek-waf.mjs'
import { loadEnvFile } from './load-env.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SERVE_ENV_PATH = path.join(ROOT, 'config', 'serve.env')
const PAGE = 'https://www.dtek-dnem.com.ua/ua/shutdowns'
const AJAX = 'https://www.dtek-dnem.com.ua/ua/ajax'
const COOKIE_URL = 'https://www.dtek-dnem.com.ua'
const HTTP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
const WAIT_MS = Math.max(30_000, Number(process.env.DTEK_COOKIES_WAIT_MS || 180_000))
const FORCE_BROWSER = process.env.DTEK_COOKIES_BROWSER === '1'
const KEEP_CHROME = process.env.DTEK_COOKIES_KEEP_CHROME === '1'
const CDP_URL_ENV = String(process.env.DTEK_COOKIES_CDP || '').trim()
const PROFILE_DIR = path.join(ROOT, 'config', 'chrome-cookies-profile')

loadEnvFile(SERVE_ENV_PATH)

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function looksLikeWaf(text) {
  return looksLikeWafBody(text) || looksLikeGeoBlock(text)
}

function geoBlockHint(extra = '') {
  return (
    `If Imperva Error 15 shows in an automated window but normal Chrome works — paste Cookie from that tab.\n` +
    `dump:cookies uses system Chrome + CDP (no Playwright). Solve captcha in the opened window.\n` +
    `Or: google-chrome-stable --remote-debugging-port=9222 && DTEK_COOKIES_CDP=http://127.0.0.1:9222 npm run dump:cookies\n` +
    (extra ? `${extra}\n` : '')
  )
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      server.close((error) => (error ? reject(error) : resolve(port)))
    })
    server.on('error', reject)
  })
}

function resolveChromeBinary() {
  const fromEnv = String(process.env.DTEK_COOKIES_CHROME || '').trim()
  const absolutes = [
    fromEnv.includes('/') ? fromEnv : '',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean)
  for (const candidate of absolutes) {
    if (existsSync(candidate)) return candidate
  }
  if (fromEnv && !fromEnv.includes('/')) return fromEnv
  return 'google-chrome-stable'
}

function quoteEnvValue(value) {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

function upsertServeEnv(key, value) {
  mkdirSync(path.dirname(SERVE_ENV_PATH), { recursive: true })
  const line = `${key}=${quoteEnvValue(value)}`
  let text = existsSync(SERVE_ENV_PATH) ? readFileSync(SERVE_ENV_PATH, 'utf8') : ''
  if (text.length && !text.endsWith('\n')) text += '\n'
  const re = new RegExp(`^${key}=.*$`, 'm')
  if (re.test(text)) text = text.replace(re, line)
  else text += `${line}\n`
  writeFileSync(SERVE_ENV_PATH, text.endsWith('\n') ? text : `${text}\n`)
}

/** @param {Map<string, string>} jar */
function absorbSetCookies(jar, setCookies, { status = 0, body = '' } = {}) {
  if (classifyDtekBlock(body, status).waf) return
  for (const raw of setCookies || []) {
    const part = String(raw).split(';')[0]
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    const name = part.slice(0, eq).trim()
    if (/^(visid_incap_|incap_ses_|nlbi_|incap_wrt_)/i.test(name)) continue
    jar.set(name, part.slice(eq + 1).trim())
  }
}

function cookieHeaderFromJar(jar) {
  return [...jar.entries()].map(([name, value]) => `${name}=${value}`).join('; ')
}

function cookieHeaderFromList(cookies) {
  return cookies
    .filter((cookie) => cookie && cookie.name && cookie.value != null)
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join('; ')
}

function jarHasCsrf(jar) {
  return [...jar.keys()].some((name) => name.startsWith('_csrf'))
}

function listHasCsrf(cookies) {
  return cookies.some((cookie) => String(cookie.name || '').startsWith('_csrf'))
}

function finishWrite(header, source, names) {
  upsertServeEnv('DTEK_COOKIE', header)
  console.log(`wrote DTEK_COOKIE → ${SERVE_ENV_PATH} (via ${source})`)
  console.log(`cookies: ${names}`)
  console.log('next: npm run dump:schedule')
}

function filterDtekCookies(cookies) {
  return (cookies || []).filter((cookie) => {
    const domain = String(cookie.domain || '')
    return /dtek-dnem\.com\.ua/i.test(domain) || !domain
  })
}

/** Probe getStreets with a Cookie header; return ok + status. */
async function probeAjax(cookieHeader) {
  const headers = {
    'User-Agent': HTTP_UA,
    Accept: 'application/json, text/javascript, */*; q=0.01',
    'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
    'X-Requested-With': 'XMLHttpRequest',
    Referer: PAGE,
    Origin: 'https://www.dtek-dnem.com.ua',
  }
  if (cookieHeader) headers.Cookie = cookieHeader
  const res = await dtekHttpsRequest(AJAX, {
    method: 'POST',
    headers,
    body: new URLSearchParams({ method: 'getStreets' }),
    timeoutMs: 30_000,
  })
  const text = res.text
  const block = classifyDtekBlock(text, res.status)
  const ok = !block.waf && /"result"\s*:\s*true|"streets"/i.test(text)
  return {
    ok,
    status: res.status,
    geo: block.geo,
    sample: text.slice(0, 200),
    setCookies: res.setCookies,
  }
}

/**
 * Node-only path: HTML warmup + AJAX bootstrap, collect Set-Cookie, verify AJAX.
 * @returns {Promise<{ header: string, names: string } | null>}
 */
async function tryNodeCookies() {
  console.log('dump:cookies → try Node https first…')
  /** @type {Map<string, string>} */
  const jar = new Map()

  try {
    const pageRes = await dtekHttpsRequest(PAGE, {
      method: 'GET',
      headers: {
        'User-Agent': HTTP_UA,
        Accept: 'text/html,application/xhtml+xml',
      },
      timeoutMs: 30_000,
    })
    const block = classifyDtekBlock(pageRes.text, pageRes.status)
    if (block.waf) {
      console.warn(
        `Node: HTML WAF/403 (HTTP ${pageRes.status}` +
          `${block.geo ? ', Error 15' : ''}) — skip page cookies`,
      )
    } else {
      absorbSetCookies(jar, pageRes.setCookies, {
        status: pageRes.status,
        body: pageRes.text,
      })
      console.log(`Node: HTML ok, cookies so far: ${[...jar.keys()].join(', ') || '∅'}`)
    }
  } catch (error) {
    console.warn(`Node: HTML failed (${error.message})`)
  }

  try {
    const headers = {
      'User-Agent': HTTP_UA,
      Accept: 'application/json, text/javascript, */*; q=0.01',
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'X-Requested-With': 'XMLHttpRequest',
      Referer: PAGE,
      Origin: 'https://www.dtek-dnem.com.ua',
    }
    const cookie = cookieHeaderFromJar(jar)
    if (cookie) headers.Cookie = cookie
    const bootRes = await dtekHttpsRequest(AJAX, {
      method: 'POST',
      headers,
      body: new URLSearchParams({ method: 'getStreets' }),
      timeoutMs: 30_000,
    })
    const bootBlock = classifyDtekBlock(bootRes.text, bootRes.status)
    absorbSetCookies(jar, bootRes.setCookies, {
      status: bootRes.status,
      body: bootRes.text,
    })
    if (bootBlock.waf) {
      console.warn(`Node: AJAX bootstrap blocked (HTTP ${bootRes.status})`)
      return null
    }
    if (!jarHasCsrf(jar)) {
      console.warn('Node: no _csrf cookie after bootstrap')
      return null
    }
  } catch (error) {
    console.warn(`Node: AJAX bootstrap failed (${error.message})`)
    return null
  }

  const header = cookieHeaderFromJar(jar)
  const probe = await probeAjax(header)
  absorbSetCookies(jar, probe.setCookies, {
    status: probe.status,
    body: probe.sample,
  })
  const finalHeader = cookieHeaderFromJar(jar)

  if (!probe.ok) {
    console.warn(`Node: AJAX probe failed (HTTP ${probe.status}) ${probe.sample}`)
    return null
  }

  console.log(`Node: AJAX probe OK (HTTP ${probe.status})`)
  return { header: finalHeader, names: [...jar.keys()].join(', ') }
}

/** Minimal Chrome DevTools Protocol client (no Playwright). */
class CdpSession {
  /**
   * @param {string} wsUrl
   */
  constructor(wsUrl) {
    this.wsUrl = wsUrl
    /** @type {WebSocket | null} */
    this.ws = null
    this.nextId = 0
    /** @type {Map<number, { resolve: (v: any) => void, reject: (e: Error) => void }>} */
    this.pending = new Map()
  }

  async connect() {
    const ws = new WebSocket(this.wsUrl)
    this.ws = ws
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP WebSocket timeout')), 15_000)
      ws.addEventListener('open', () => {
        clearTimeout(timer)
        resolve(undefined)
      })
      ws.addEventListener('error', (event) => {
        clearTimeout(timer)
        reject(event?.error || new Error('CDP WebSocket error'))
      })
    })
    ws.addEventListener('message', (event) => {
      let msg
      try {
        msg = JSON.parse(String(event.data))
      } catch {
        return
      }
      if (msg.id == null) return
      const pending = this.pending.get(msg.id)
      if (!pending) return
      this.pending.delete(msg.id)
      if (msg.error) {
        pending.reject(new Error(msg.error.message || JSON.stringify(msg.error)))
      } else {
        pending.resolve(msg.result)
      }
    })
  }

  /**
   * @param {string} method
   * @param {Record<string, unknown>} [params]
   */
  send(method, params = {}) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('CDP not connected'))
    }
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  close() {
    try {
      this.ws?.close()
    } catch {
      // ignore
    }
    this.ws = null
    for (const [, pending] of this.pending) {
      pending.reject(new Error('CDP closed'))
    }
    this.pending.clear()
  }
}

async function cdpHttpJson(cdpHttpBase, pathname) {
  const res = await fetch(`${cdpHttpBase.replace(/\/$/, '')}${pathname}`, {
    signal: AbortSignal.timeout(3000),
  })
  if (!res.ok) throw new Error(`CDP HTTP ${res.status} ${pathname}`)
  return res.json()
}

async function waitCdpHttpReady(cdpHttpBase, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  let lastError = null
  while (Date.now() < deadline) {
    try {
      const version = await cdpHttpJson(cdpHttpBase, '/json/version')
      if (version?.webSocketDebuggerUrl) return version
      lastError = new Error('no webSocketDebuggerUrl')
    } catch (error) {
      lastError = error
    }
    await sleep(400)
  }
  throw new Error(`Chrome CDP not ready: ${lastError?.message || lastError}`)
}

/**
 * Pick a page target for dtek, or the first page.
 * @param {string} cdpHttpBase
 */
async function pickPageWsUrl(cdpHttpBase) {
  const targets = await cdpHttpJson(cdpHttpBase, '/json/list')
  const pages = (Array.isArray(targets) ? targets : []).filter(
    (t) => t?.type === 'page' && t.webSocketDebuggerUrl,
  )
  const dtek =
    pages.find((t) => /dtek-dnem\.com\.ua/i.test(String(t.url || ''))) ||
    pages.find((t) => /shutdowns/i.test(String(t.url || ''))) ||
    pages[0]
  if (!dtek?.webSocketDebuggerUrl) {
    throw new Error('no Chrome page target for CDP')
  }
  return { wsUrl: dtek.webSocketDebuggerUrl, url: String(dtek.url || '') }
}

/**
 * @param {CdpSession} cdp
 */
async function cdpGetCookies(cdp) {
  await cdp.send('Network.enable').catch(() => {})
  const result = await cdp.send('Network.getAllCookies')
  return filterDtekCookies(result?.cookies || [])
}

/**
 * @param {CdpSession} cdp
 */
async function cdpPageSample(cdp) {
  const result = await cdp.send('Runtime.evaluate', {
    expression:
      `(() => { const t = document.body?.innerText || '';` +
      ` const h = document.documentElement?.innerHTML || '';` +
      ` return (t + '\\n' + h).slice(0, 2500); })()`,
    returnByValue: true,
  })
  return String(result?.result?.value || '')
}

/** AJAX probe inside Chrome (same jar as the tab) — Node TLS probe is too strict here. */
async function cdpProbeAjax(cdp) {
  const result = await cdp.send('Runtime.evaluate', {
    expression: `(() => fetch(${JSON.stringify(AJAX)}, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: 'method=getStreets',
      credentials: 'include',
    }).then(async (res) => {
      const text = await res.text();
      return { status: res.status, sample: text.slice(0, 220) };
    }).catch((err) => ({ status: 0, sample: String(err && err.message || err) })))()`,
    awaitPromise: true,
    returnByValue: true,
  })
  const value = result?.result?.value || { status: 0, sample: '' }
  return {
    status: Number(value.status) || 0,
    sample: String(value.sample || ''),
  }
}

function browserAjaxOk(status, sample) {
  if (status === 403 || looksLikeWaf(sample)) return false
  // 200 with streets, or Yii 400 while establishing CSRF — both fine for saving Cookie.
  if (status === 200 && /"result"\s*:\s*true|"streets"/i.test(sample)) return true
  if (status === 400) return true
  return false
}

function hasImpervaSession(cookies) {
  return cookies.some((cookie) => /^incap_ses_/i.test(String(cookie.name || '')))
}

/**
 * @param {CdpSession} cdp
 * @param {string} currentUrl
 */
async function cdpEnsureShutdownsPage(cdp, currentUrl) {
  if (/dtek-dnem\.com\.ua\/ua\/shutdowns/i.test(currentUrl)) return
  await cdp.send('Page.enable').catch(() => {})
  await cdp.send('Page.navigate', { url: PAGE })
  // Give the document a moment; full wait is in the cookie poll loop.
  await sleep(1500)
}

/**
 * @param {string} cdpHttpBase
 * @param {string} source
 */
async function harvestCookiesViaCdp(cdpHttpBase, source) {
  await waitCdpHttpReady(cdpHttpBase)
  const { wsUrl, url } = await pickPageWsUrl(cdpHttpBase)
  const cdp = new CdpSession(wsUrl)
  await cdp.connect()
  try {
    await cdpEnsureShutdownsPage(cdp, url)
    console.log(
      `waiting up to ${Math.round(WAIT_MS / 1000)}s for cookies (HttpOnly _csrf)…`,
    )
    console.log('if a captcha / challenge appears — solve it in the Chrome window')

    const deadline = Date.now() + WAIT_MS
    let lastLog = 0
    while (Date.now() < deadline) {
      const cookies = await cdpGetCookies(cdp)
      const sample = await cdpPageSample(cdp).catch(() => '')
      const geo = looksLikeGeoBlock(sample)
      const blocked = looksLikeWaf(sample)
      const csrf = listHasCsrf(cookies)
      const incap = hasImpervaSession(cookies)

      if (csrf && incap && !blocked) {
        const probe = await cdpProbeAjax(cdp).catch((error) => ({
          status: 0,
          sample: String(error?.message || error),
        }))
        if (browserAjaxOk(probe.status, probe.sample)) {
          console.log(`Chrome: AJAX probe OK (HTTP ${probe.status}) — saving cookies`)
          return {
            header: cookieHeaderFromList(cookies),
            names: cookies.map((c) => c.name).join(', '),
            source,
          }
        }
        if (Date.now() - lastLog > 5000) {
          lastLog = Date.now()
          console.log(
            `… page ok, csrf+incap present, Chrome AJAX HTTP ${probe.status} — ${probe.sample.slice(0, 80)}`,
          )
        }
      } else if (Date.now() - lastLog > 5000) {
        lastLog = Date.now()
        const names = cookies.map((c) => c.name).join(', ') || '∅'
        console.log(
          `… still waiting (csrf=${csrf ? 'yes' : 'no'}, incap=${incap ? 'yes' : 'no'},` +
            ` waf=${blocked ? 'yes' : 'no'}${geo ? ', Error15=yes' : ''}, cookies: ${names})`,
        )
      }
      await sleep(1000)
    }

    const cookies = await cdpGetCookies(cdp)
    throw new Error(
      `timeout waiting for DTEK session (csrf=${listHasCsrf(cookies) ? 'yes' : 'no'}, ` +
        `cookies=${cookies.map((c) => c.name).join(', ') || 'none'})\n${geoBlockHint()}`,
    )
  } finally {
    cdp.close()
  }
}

async function tryAttachCdp() {
  if (!CDP_URL_ENV) return null
  console.log(`dump:cookies → attach CDP ${CDP_URL_ENV}`)
  return harvestCookiesViaCdp(CDP_URL_ENV, 'CDP')
}

async function trySystemChrome() {
  const binary = resolveChromeBinary()
  const port = await freePort()
  const cdpHttp = `http://127.0.0.1:${port}`
  mkdirSync(PROFILE_DIR, { recursive: true })

  const args = [
    `--user-data-dir=${PROFILE_DIR}`,
    `--remote-debugging-port=${port}`,
    '--remote-debugging-address=127.0.0.1',
    '--no-first-run',
    '--no-default-browser-check',
    PAGE,
  ]

  console.log(`dump:cookies → system Chrome ${binary}`)
  console.log(`CDP ${cdpHttp} — solve captcha in the window if Imperva asks`)

  const child = spawn(binary, args, {
    stdio: 'ignore',
    detached: false,
  })

  child.on('error', (error) => {
    console.warn(`Chrome spawn error: ${error.message}`)
  })

  try {
    return await harvestCookiesViaCdp(cdpHttp, 'system-Chrome')
  } finally {
    if (!KEEP_CHROME && child.exitCode == null && !child.killed) {
      child.kill('SIGTERM')
      await sleep(400)
      if (child.exitCode == null && !child.killed) child.kill('SIGKILL')
    } else if (KEEP_CHROME) {
      console.log('DTEK_COOKIES_KEEP_CHROME=1 — leaving Chrome open')
    }
  }
}

async function tryBrowserCookies() {
  if (CDP_URL_ENV) {
    try {
      return await tryAttachCdp()
    } catch (error) {
      console.warn(`CDP attach failed: ${error?.message || error}`)
      console.warn(geoBlockHint().trim())
    }
  }
  return trySystemChrome()
}

async function main() {
  console.log(`will write → ${SERVE_ENV_PATH}`)

  if (!FORCE_BROWSER) {
    const nodeResult = await tryNodeCookies()
    if (nodeResult) {
      finishWrite(nodeResult.header, 'Node', nodeResult.names)
      return
    }
    console.warn('Node path failed — opening system Chrome…')
  } else {
    console.log('DTEK_COOKIES_BROWSER=1 — skip Node, open system Chrome')
  }

  const browserResult = await tryBrowserCookies()
  finishWrite(browserResult.header, browserResult.source || 'Chrome', browserResult.names)
}

main().catch((error) => {
  console.error(`dump:cookies failed: ${error.message || error}`)
  if (looksLikeGeoBlock(String(error.message || ''))) {
    console.error(geoBlockHint().trim())
  }
  process.exit(1)
})
