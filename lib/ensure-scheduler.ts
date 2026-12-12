import 'server-only'
import { loadProjectEnvSync } from './env'
import { startScheduleCron } from './jobs'

let started = false

/** Start schedule poll once per Node server process (safe to call from layout). */
export function ensureScheduler() {
  if (started) return
  // Skip during `next build` / static generation.
  if (process.env.NEXT_PHASE === 'phase-production-build') return
  if (process.env.NEXT_RUNTIME && process.env.NEXT_RUNTIME !== 'nodejs') return
  started = true
  loadProjectEnvSync()
  startScheduleCron()
}
