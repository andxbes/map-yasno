/**
 * Kept for Next instrumentation hook compatibility.
 * Schedule cron starts from app/layout.tsx via ensureScheduler() —
 * instrumentation webpack cannot reliably bundle better-sqlite3 / node:*.
 */
export async function register() {
  // no-op
}
