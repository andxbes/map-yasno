/**
 * Runs once when the Node server boots (before accepting requests).
 * Dynamic import keeps better-sqlite3 / node:* out of the Edge bundle.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return
  if (process.env.NEXT_PHASE === 'phase-production-build') return
  const { ensureScheduler } = await import('./lib/ensure-scheduler')
  ensureScheduler()
}
