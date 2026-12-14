import 'server-only'
import { loadProjectEnvSync } from './env'
import { startScheduleCron } from './jobs'

/** Start / heal schedule poll for this Node server process. */
export function ensureScheduler() {
  // Skip during `next build` / static generation / Edge.
  if (process.env.NEXT_PHASE === 'phase-production-build') return
  if (process.env.NEXT_RUNTIME && process.env.NEXT_RUNTIME !== 'nodejs') return
  loadProjectEnvSync()
  // startScheduleCron is idempotent + heals a dead timer chain.
  startScheduleCron()
}
