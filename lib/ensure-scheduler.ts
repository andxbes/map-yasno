import 'server-only'
import { loadProjectEnvSync } from './env'
import { startScheduleCron } from './jobs'

let started = false

/** Start schedule poll once per Node server process (safe to call from layout). */
export function ensureScheduler() {
  if (started) return
  started = true
  loadProjectEnvSync()
  startScheduleCron()
}
