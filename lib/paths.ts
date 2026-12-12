import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const DATA_DIR = path.join(ROOT, 'data')
export const PLACES_CONFIG_PATH = path.join(ROOT, 'config', 'places.json')
export const ENV_LOCAL_PATH = path.join(ROOT, '.env.local')
export const ENV_EXAMPLE_PATH = path.join(ROOT, '.env.example')

export function resolveSqlitePath() {
  const raw = String(process.env.SQLITE_PATH || 'data/map-yasno.db').trim() || 'data/map-yasno.db'
  return path.isAbsolute(raw) ? raw : path.join(ROOT, raw)
}
