/**
 * Load KEY=value lines into process.env when the key is not already set.
 * Supports optional single/double quotes around the value.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { ENV_LOCAL_PATH } from './paths'

export function loadEnvFile(filePath) {
  if (!existsSync(filePath)) return false
  const text = readFileSync(filePath, 'utf8')
  for (const line of text.split(/\r?\n/)) {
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
  return true
}

/** Load `.env.local` into process.env (does not override existing keys). */
export function loadProjectEnvSync() {
  if (loadEnvFile(ENV_LOCAL_PATH)) return ENV_LOCAL_PATH
  return null
}

/** Read one key from `.env.local` (file wins; ignores stale process.env). */
export function readEnvLocalKey(key) {
  if (!existsSync(ENV_LOCAL_PATH)) return ''
  const text = readFileSync(ENV_LOCAL_PATH, 'utf8')
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    if (trimmed.slice(0, eq).trim() !== key) continue
    let value = trimmed.slice(eq + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    return value
  }
  return ''
}

/** Force-refresh process.env[key] from `.env.local` (after dump:cookies etc.). */
export function syncEnvLocalKey(key) {
  const value = readEnvLocalKey(key)
  if (value) process.env[key] = value
  else delete process.env[key]
  return value
}

/**
 * Upsert KEY=value in .env.local (creates file if missing).
 * Preserves other lines and comments.
 */
export function upsertEnvLocal(key, value) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
    throw new Error(`invalid env key: ${key}`)
  }
  const quoted = `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
  const line = `${key}=${quoted}`
  let text = existsSync(ENV_LOCAL_PATH) ? readFileSync(ENV_LOCAL_PATH, 'utf8') : ''
  const lines = text ? text.split(/\r?\n/) : []
  let found = false
  const next = lines.map((row) => {
    const trimmed = row.trim()
    if (!trimmed || trimmed.startsWith('#')) return row
    const eq = trimmed.indexOf('=')
    if (eq <= 0) return row
    if (trimmed.slice(0, eq).trim() !== key) return row
    found = true
    return line
  })
  if (!found) {
    if (next.length && next[next.length - 1] !== '') next.push('')
    next.push(line)
  }
  writeFileSync(ENV_LOCAL_PATH, `${next.join('\n').replace(/\n+$/, '\n')}`)
  process.env[key] = String(value)
  return ENV_LOCAL_PATH
}
