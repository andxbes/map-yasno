/**
 * Backward-compatible re-export. Prefer lib/env.mjs + .env.local.
 */
export { loadEnvFile, loadProjectEnvSync, upsertEnvLocal } from '../lib/env.ts'
