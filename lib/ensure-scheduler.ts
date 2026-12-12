import 'server-only'
import { loadProjectEnvSync } from './env'
import { startScheduleCron } from './jobs'

const ENSURE_GLOBAL = '__mapYasnoEnsureScheduler'

/** Start schedule poll once per Node server process (safe to call from layout). */
export function ensureScheduler() {
  const g = globalThis as typeof globalThis & { [ENSURE_GLOBAL]?: boolean }
  if (g[ENSURE_GLOBAL]) return
  // Skip during `next build` / static generation.
  if (process.env.NEXT_PHASE === 'phase-production-build') return
  if (process.env.NEXT_RUNTIME && process.env.NEXT_RUNTIME !== 'nodejs') return
  g[ENSURE_GLOBAL] = true
  loadProjectEnvSync()
  startScheduleCron()
}
