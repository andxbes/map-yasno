#!/usr/bin/env node
import { importJsonToDb } from '../lib/db/import-json.ts'
import { loadProjectEnvSync } from '../lib/env.ts'

loadProjectEnvSync()

const force = process.argv.includes('--force')
try {
  importJsonToDb({ force })
} catch (error) {
  console.error(error)
  process.exit(1)
}
