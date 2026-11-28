#!/usr/bin/env node
/**
 * Static map: http://127.0.0.1:4173
 * Serves web/ and data/map-kamianske.json as /city.json
 */

import { createReadStream } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const WEB = path.join(ROOT, 'web')
const CITY = path.join(ROOT, 'data', 'map-kamianske.json')
const PORT = Number(process.env.PORT || 4173)

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
}

function filePath(urlPath) {
  if (urlPath === '/city.json') return CITY
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '')
  const full = path.resolve(WEB, rel)
  if (!full.startsWith(WEB)) return null
  return full
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1')
  const full = filePath(url.pathname)
  if (!full) {
    res.writeHead(403).end()
    return
  }
  try {
    await access(full)
    const info = await stat(full)
    if (!info.isFile()) throw new Error('not a file')
    const type = TYPES[path.extname(full)] || 'application/octet-stream'
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' })
    createReadStream(full).pipe(res)
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end(full === CITY ? 'Немає data/map-kamianske.json — спочатку node scripts/build-map.mjs\n' : 'Not found\n')
  }
})

server.listen(PORT, '127.0.0.1', () => {
  console.log(`map http://127.0.0.1:${PORT}`)
})
