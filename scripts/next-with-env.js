#!/usr/bin/env node
/**
 * Load .env.local then run next dev|start.
 *
 * PORT — listen port (default 4173)
 * HOST — listen address (default 127.0.0.1; set 0.0.0.0 for LAN/public)
 * PUBLIC_HOST — hostname/IP people open in the browser (log URL)
 * PUBLIC_PORT — external port if NAT ≠ PORT (optional)
 */
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadProjectEnvSync } from '../lib/env.ts'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
loadProjectEnvSync()

const mode = process.argv[2]
if (mode !== 'dev' && mode !== 'start') {
  console.error('usage: next-with-env.js <dev|start>')
  process.exit(1)
}

const port = String(process.env.PORT || '4173').trim() || '4173'
const publicHost = String(process.env.PUBLIC_HOST || '').trim()
const publicPort = String(process.env.PUBLIC_PORT || '').trim()
const host =
  String(process.env.HOST || '').trim() ||
  (publicHost ? '0.0.0.0' : '127.0.0.1')

const displayHost = publicHost || (host === '0.0.0.0' ? '127.0.0.1' : host)
const displayPort = publicPort || port
const url = `http://${displayHost}:${displayPort}`

console.log(`map-yasno: ${mode} · listen ${host}:${port} · open ${url}`)

const nextCli = path.join(ROOT, 'node_modules', 'next', 'dist', 'bin', 'next')
const child = spawn(process.execPath, [nextCli, mode, '-H', host, '-p', port], {
  cwd: ROOT,
  env: process.env,
  stdio: 'inherit',
})

child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal)
  process.exit(code ?? 1)
})
