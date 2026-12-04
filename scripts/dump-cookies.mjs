#!/usr/bin/env node
/**
 * Refresh DTEK_COOKIE in config/serve.env.
 *
 * 1) Try plain Node fetch (no browser)
 * 2) If WAF/403/no CSRF — open Playwright Chromium (local desktop)
 *
 * Playwright (only when Node fails):
 *   npm i -D playwright
 *   npx playwright install chromium
 *   npm run dump:cookies
 *
 * Headless: DTEK_COOKIES_HEADED=0 (often blocked by Imperva)
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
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

loadEnvFile(SERVE_ENV_PATH)

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function looksLikeWaf(text) {
  return /incapsula|imperva|_Incapsula_Resource|Access Denied|Error 15/i.test(String(text || ''))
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

function readSetCookies(res) {
  if (typeof res.headers.getSetCookie === 'function') return res.headers.getSetCookie()
  const one = res.headers.get('set-cookie')
  return one ? [one] : []
}

/** @param {Map<string, string>} jar */
function absorbSetCookies(jar, res) {
  for (const raw of readSetCookies(res)) {
    const part = String(raw).split(';')[0]
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    jar.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim())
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
  const res = await fetch(AJAX, {
    method: 'POST',
    headers: {
      'User-Agent': HTTP_UA,
      Accept: 'application/json, text/javascript, */*; q=0.01',
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'X-Requested-With': 'XMLHttpRequest',
      Cookie: cookieHeader,
      Referer: PAGE,
      Origin: 'https://www.dtek-dnem.com.ua',
    },
    body: new URLSearchParams({ method: 'getStreets' }),
    signal: AbortSignal.timeout(30_000),
  })
  const text = await res.text()
  const ok = res.status !== 403 && !looksLikeWaf(text) && /"result"\s*:\s*true|"streets"/i.test(text)
  return { ok, status: res.status, sample: text.slice(0, 160), setCookies: readSetCookies(res) }
}

/**
 * Node-only path: HTML warmup + AJAX bootstrap, collect Set-Cookie, verify AJAX.
 * @returns {Promise<{ header: string, names: string } | null>}
 */
async function tryNodeCookies() {
  console.log('dump:cookies → try Node fetch first…')
  /** @type {Map<string, string>} */
  const jar = new Map()

  try {
    const pageRes = await fetch(PAGE, {
      headers: {
        'User-Agent': HTTP_UA,
        Accept: 'text/html,application/xhtml+xml',
        'Accept-Language': 'uk-UA,uk;q=0.9',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(30_000),
    })
    const pageText = await pageRes.text()
    if (pageRes.status === 403 || looksLikeWaf(pageText)) {
      console.warn(`Node: HTML WAF/403 (HTTP ${pageRes.status}) — skip page cookies`)
    } else {
      absorbSetCookies(jar, pageRes)
      console.log(`Node: HTML ok, cookies so far: ${[...jar.keys()].join(', ') || '∅'}`)
    }
  } catch (error) {
    console.warn(`Node: HTML failed (${error.message})`)
  }

  try {
    const bootRes = await fetch(AJAX, {
      method: 'POST',
      headers: {
        'User-Agent': HTTP_UA,
        Accept: 'application/json, text/javascript, */*; q=0.01',
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest',
        Cookie: cookieHeaderFromJar(jar),
        Referer: PAGE,
        Origin: 'https://www.dtek-dnem.com.ua',
      },
      body: new URLSearchParams({ method: 'getStreets' }),
      signal: AbortSignal.timeout(30_000),
    })
    const bootText = await bootRes.text()
    absorbSetCookies(jar, bootRes)
    if (bootRes.status === 403 || looksLikeWaf(bootText)) {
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
  // Merge any new Set-Cookie from probe
  for (const raw of probe.setCookies) {
    const part = String(raw).split(';')[0]
    const eq = part.indexOf('=')
    if (eq > 0) jar.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim())
  }
  const finalHeader = cookieHeaderFromJar(jar)

  if (!probe.ok) {
    console.warn(`Node: AJAX probe failed (HTTP ${probe.status}) ${probe.sample}`)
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

async function pageLooksBlocked(page) {
  try {
    const sample = await page.evaluate(() => {
      const text = document.body?.innerText || ''
      const html = document.documentElement?.innerHTML || ''
      return `${text}\n${html}`.slice(0, 2000)
    })
    return looksLikeWaf(sample)
  } catch {
    return true
  }
}

async function waitForSession(context, page) {
  const deadline = Date.now() + WAIT_MS
  let lastLog = 0
  console.log(
    `waiting up to ${Math.round(WAIT_MS / 1000)}s for cookies (HttpOnly _csrf via Playwright API)…`,
  )
  if (HEADED) console.log('if a captcha appears — solve it in the window')

  while (Date.now() < deadline) {
    const cookies = await context.cookies('https://www.dtek-dnem.com.ua')
    const blocked = await pageLooksBlocked(page)
    const csrf = listHasCsrf(cookies)
    if (csrf && !blocked) return cookies

    if (Date.now() - lastLog > 5000) {
      lastLog = Date.now()
      const names = cookies.map((cookie) => cookie.name).join(', ') || '∅'
      console.log(
        `… still waiting (csrf=${csrf ? 'yes' : 'no'}, waf=${blocked ? 'yes' : 'no'}, cookies: ${names})`,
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

async function tryBrowserCookies() {
  const { chromium } = await loadPlaywright()
  console.log(
    `dump:cookies → Playwright ${PAGE}` + (HEADED ? ' (headed)' : ' (headless)'),
  )

  const browser = await chromium.launch({
    headless: !HEADED,
    args: ['--disable-blink-features=AutomationControlled'],
  })
  const context = await browser.newContext({
    locale: 'uk-UA',
    userAgent: HTTP_UA,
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
    console.log('DTEK_COOKIES_BROWSER=1 — skip Node, open Chromium')
  }

  const browserResult = await tryBrowserCookies()
  finishWrite(browserResult.header, 'Playwright', browserResult.names)
}

main().catch((error) => {
  console.error(`dump:cookies failed: ${error.message || error}`)
  process.exit(1)
})
