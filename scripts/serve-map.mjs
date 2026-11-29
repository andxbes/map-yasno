#!/usr/bin/env node
/**
 * Static map: http://127.0.0.1:4173
 * Serves web/ and the built map JSON as /city.json
 * Prefers data/map.json, falls back to data/map-kamianske.json.
 * Gzip-compresses JSON (and other text) when the client accepts it — map.json is multi‑MB.
 */

import { createReadStream } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { pipeline } from 'node:stream/promises'
import { createGzip } from 'node:zlib'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const WEB = path.join(ROOT, 'web')
const MAP_CANDIDATES = [
  path.join(ROOT, 'data', 'map.json'),
  path.join(ROOT, 'data', 'map-kamianske.json'),
]
const PORT = Number(process.env.PORT || 4173)

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
}

const COMPRESSIBLE = new Set(['.html', '.js', '.css', '.json', '.svg'])

async function resolveCityFile() {
  for (const full of MAP_CANDIDATES) {
    try {
      await access(full)
      return full
    } catch {
      // try next
    }
  }
  return MAP_CANDIDATES[0]
}

function filePath(urlPath, cityFile) {
  if (urlPath === '/city.json') return cityFile
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '')
  const full = path.resolve(WEB, rel)
  if (!full.startsWith(WEB)) return null
  return full
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1')
  const cityFile = await resolveCityFile()
  const full = filePath(url.pathname, cityFile)
  if (!full) {
    res.writeHead(403).end()
    return
  }
  try {
    await access(full)
    const info = await stat(full)
    if (!info.isFile()) throw new Error('not a file')
    const ext = path.extname(full)
    const type = TYPES[ext] || 'application/octet-stream'
    const acceptGzip = /\bgzip\b/.test(req.headers['accept-encoding'] || '')
    const useGzip = acceptGzip && COMPRESSIBLE.has(ext)
    const headers = {
      'Content-Type': type,
      'Cache-Control': 'no-cache',
      Vary: 'Accept-Encoding',
    }
    if (useGzip) headers['Content-Encoding'] = 'gzip'
    else headers['Content-Length'] = info.size
    res.writeHead(200, headers)
    const stream = createReadStream(full)
    if (useGzip) await pipeline(stream, createGzip({ level: 6 }), res)
    else await pipeline(stream, res)
  } catch {
    if (!res.headersSent) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end(
        full === cityFile
          ? 'Немає data/map.json — спочатку npm run map:build\n'
          : 'Not found\n',
      )
    }
  }
})

server.listen(PORT, '127.0.0.1', () => {
  console.log(`map http://127.0.0.1:${PORT}`)
})
