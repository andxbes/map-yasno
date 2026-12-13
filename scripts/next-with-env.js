#!/usr/bin/env node
/**
 * Load .env.local then run next dev|start.
 * Plain Node (no tsx) — needed on arm32 boxes where esbuild/tsx SIGSEGV.
 *
 * PORT — listen port (default 4173)
 * HOST — listen address (default 127.0.0.1; set 0.0.0.0 for LAN/public)
 * PUBLIC_HOST — hostname/IP people open in the browser (log URL)
 * PUBLIC_PORT — external port if NAT ≠ PORT (optional)
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function loadEnvLocal(root) {
  const filePath = path.join(root, '.env.local')
  if (!existsSync(filePath)) return
  for (const line of readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    const key = trimmed.slice(0, eq).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue
    if (process.env[key] !== undefined) continue
    let value = trimmed.slice(eq + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    process.env[key] = value
  }
}

loadEnvLocal(ROOT)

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
