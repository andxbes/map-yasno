#!/usr/bin/env node
/**
 * Refresh DTEK_COOKIE in config/serve.env.
 *
 * 1) Try Node via node:https (not undici fetch)
 * 2) If WAF/403/no CSRF — open Playwright, preferring system Chrome
 *    (bundled Chromium is often Error-15'd while real Chrome on the same IP works)
 *
 * Playwright (only when Node fails):
 *   npm i -D playwright
 *   npx playwright install chromium   # fallback if no system Chrome
 *   npm run dump:cookies
 *
 * Channel: DTEK_COOKIES_CHANNEL=chrome|chromium (default: chrome if installed)
 * Headless: DTEK_COOKIES_HEADED=0 (often blocked by Imperva)
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { dtekHttpsRequest } from './dtek-http.mjs'
import { classifyDtekBlock, looksLikeGeoBlock, looksLikeWafBody } from './dtek-waf.mjs'
import { loadEnvFile } from './load-env.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SERVE_ENV_PATH = path.join(ROOT, 'config', 'serve.env')
const PAGE = 'https://www.dtek-dnem.com.ua/ua/shutdowns'
const AJAX = 'https://www.dtek-dnem.com.ua/ua/ajax'
const HTTP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
const HEADED = process.env.DTEK_COOKIES_HEADED !== '0'
const WAIT_MS = Math.max(30_000, Number(process.env.DTEK_COOKIES_WAIT_MS || 180_000))
const FORCE_BROWSER = process.env.DTEK_COOKIES_BROWSER === '1'
/** Prefer real Chrome: Imperva often Error-15s Playwright's bundled Chromium only. */
const CHANNEL_PREF = String(process.env.DTEK_COOKIES_CHANNEL || 'chrome')
  .trim()
  .toLowerCase()

loadEnvFile(SERVE_ENV_PATH)

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function looksLikeWaf(text) {
  return looksLikeWafBody(text) || looksLikeGeoBlock(text)
}

function geoBlockHint(extra = '') {
  return (
    `Imperva Error 15 often hits Node / Playwright's bundled Chromium, while system Chrome on the same IP works.\n` +
    `Not the map listen port (4173 vs 1234). dump:cookies prefers channel=chrome when installed.\n` +
    `Manual: open https://www.dtek-dnem.com.ua/ua/shutdowns in Chrome → DevTools → Cookie →\n` +
    `DTEK_COOKIE="…" in config/serve.env, then npm run dump:schedule.\n` +
    (extra ? `${extra}\n` : '')
  )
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
          `${block.geo ? ', Error 15 geo/IP' : ''}) — skip page cookies`,
      )
      if (block.geo) console.warn(geoBlockHint().trim())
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
      console.warn(
        `Node: AJAX bootstrap blocked (HTTP ${bootRes.status}` +
          `${bootBlock.geo ? ', Error 15 geo/IP' : ''})`,
      )
      if (bootBlock.geo) console.warn(geoBlockHint().trim())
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
    if (probe.geo) console.warn(geoBlockHint().trim())
    return null
  }

  console.log(`Node: AJAX probe OK (HTTP ${probe.status})`)
  return { header: finalHeader, names: [...jar.keys()].join(', ') }
}

async function loadPlaywright() {
  try {
    return await import('playwright')
  } catch {
    console.error(`Playwright is not installed (needed after Node failed).

  npm i -D playwright
  npx playwright install chromium
  npm run dump:cookies
`)
    process.exit(1)
  }
}

async function waitForSession(context, page) {
  const deadline = Date.now() + WAIT_MS
  let lastLog = 0
  let geoHits = 0
  console.log(
    `waiting up to ${Math.round(WAIT_MS / 1000)}s for cookies (HttpOnly _csrf via Playwright API)…`,
  )
  if (HEADED) console.log('if a captcha appears — solve it in the window')

  while (Date.now() < deadline) {
    const cookies = await context.cookies('https://www.dtek-dnem.com.ua')
    const sample = await page
      .evaluate(() => {
        const text = document.body?.innerText || ''
        const html = document.documentElement?.innerHTML || ''
        return `${text}\n${html}`.slice(0, 2500)
      })
      .catch(() => '')
    const geo = looksLikeGeoBlock(sample)
    const blocked = looksLikeWaf(sample)
    const csrf = listHasCsrf(cookies)
    if (csrf && !blocked) return cookies

    if (geo) {
      geoHits += 1
      // Bundled Chromium often stays on Error 15 forever; give real Chrome longer
      // (JS challenge / manual captcha). Hard-fail only after sustained geo page.
      if (geoHits >= 25) {
        throw new Error(
          `Imperva Error 15 still up after ~25s — this browser channel cannot clear it.\n${geoBlockHint()}`,
        )
      }
    }

    if (Date.now() - lastLog > 5000) {
      lastLog = Date.now()
      const names = cookies.map((cookie) => cookie.name).join(', ') || '∅'
      console.log(
        `… still waiting (csrf=${csrf ? 'yes' : 'no'}, waf=${blocked ? 'yes' : 'no'}` +
          `${geo ? ', Error15=yes' : ''}, cookies: ${names})`,
      )
    }
    await sleep(1000)
  }

  const cookies = await context.cookies('https://www.dtek-dnem.com.ua')
  throw new Error(
    `timeout waiting for DTEK session (csrf=${listHasCsrf(cookies) ? 'yes' : 'no'}, ` +
      `cookies=${cookies.map((c) => c.name).join(', ') || 'none'})`,
  )
}

async function launchCookieBrowser(chromium) {
  const launchArgs = ['--disable-blink-features=AutomationControlled']
  const order =
    CHANNEL_PREF === 'chromium'
      ? ['chromium', 'chrome']
      : CHANNEL_PREF === 'chrome' || !CHANNEL_PREF
        ? ['chrome', 'chromium']
        : [CHANNEL_PREF, 'chrome', 'chromium']

  const tried = []
  let lastError = null
  for (const channel of [...new Set(order)]) {
    tried.push(channel)
    try {
      const browser = await chromium.launch({
        headless: !HEADED,
        ...(channel === 'chromium' ? {} : { channel }),
        args: launchArgs,
      })
      return { browser, channel }
    } catch (error) {
      lastError = error
      console.warn(
        `Playwright channel=${channel} failed: ${error?.message || error} — try next…`,
      )
    }
  }
  throw lastError || new Error(`no Playwright browser (tried ${tried.join(', ')})`)
}

async function tryBrowserCookies() {
  const { chromium } = await loadPlaywright()
  const { browser, channel } = await launchCookieBrowser(chromium)
  console.log(
    `dump:cookies → Playwright ${PAGE}` +
      ` (channel=${channel}` +
      (HEADED ? ', headed)' : ', headless)'),
  )

  // Do not override UA when using system Chrome — mismatch triggers Imperva.
  const context = await browser.newContext({
    locale: 'uk-UA',
    ...(channel === 'chromium' ? { userAgent: HTTP_UA } : {}),
    viewport: { width: 1280, height: 800 },
  })
  const page = await context.newPage()

  try {
    await page.goto(PAGE, { waitUntil: 'domcontentloaded', timeout: WAIT_MS })
    const cookies = await waitForSession(context, page)
    const header = cookieHeaderFromList(cookies)
    if (!header || !listHasCsrf(cookies)) {
      throw new Error('no usable cookies (missing _csrf)')
    }

    const probe = await page.evaluate(async (ajaxUrl) => {
      const body = new URLSearchParams({ method: 'getStreets' })
      const res = await fetch(ajaxUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body,
        credentials: 'include',
      })
      const text = await res.text()
      return { status: res.status, sample: text.slice(0, 160) }
    }, AJAX)

    if (probe.status === 403 || looksLikeWaf(probe.sample)) {
      throw new Error(`AJAX still blocked after browser session (HTTP ${probe.status})`)
    }
    console.log(`Playwright: AJAX probe OK (HTTP ${probe.status})`)

    return {
      header,
      names: cookies.map((cookie) => cookie.name).join(', '),
    }
  } finally {
    await browser.close()
  }
}

async function main() {
  console.log(`will write → ${SERVE_ENV_PATH}`)

  if (!FORCE_BROWSER) {
    const nodeResult = await tryNodeCookies()
    if (nodeResult) {
      finishWrite(nodeResult.header, 'Node', nodeResult.names)
      return
    }
    console.warn('Node path failed — falling back to browser…')
  } else {
    console.log('DTEK_COOKIES_BROWSER=1 — skip Node, open browser')
  }

  const browserResult = await tryBrowserCookies()
  finishWrite(browserResult.header, 'Playwright', browserResult.names)
}

main().catch((error) => {
  console.error(`dump:cookies failed: ${error.message || error}`)
  if (looksLikeGeoBlock(String(error.message || ''))) {
    console.error(geoBlockHint().trim())
  }
  process.exit(1)
})
