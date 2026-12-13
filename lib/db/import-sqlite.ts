import Database from 'better-sqlite3'
import { copyFileSync, existsSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { abortOrphanJobRuns, closeDb, getDb } from './index'

const SQLITE_MAGIC = Buffer.from('SQLite format 3\0')
const REQUIRED_TABLES = ['meta', 'houses', 'places', 'job_runs']

export function isSqliteBuffer(buf: Buffer) {
  return buf.length >= 16 && buf.subarray(0, 16).equals(SQLITE_MAGIC)
}

function unlinkQuiet(filePath: string) {
  try {
    if (existsSync(filePath)) unlinkSync(filePath)
  } catch {
    // ignore
  }
}

/** Probe uploaded bytes: valid SQLite with expected map-yasno tables. */
export function validateMapYasnoSqlite(filePath: string) {
  const db = new Database(filePath, { readonly: true, fileMustExist: true })
  try {
    const names = new Set(
      db
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
        .all()
        .map((row: { name: string }) => row.name),
    )
    const missing = REQUIRED_TABLES.filter((name) => !names.has(name))
    if (missing.length) {
      const error = new Error(`не схоже на базу map-yasno (немає: ${missing.join(', ')})`)
      ;(error as { status?: number }).status = 400
      throw error
    }
  } finally {
    db.close()
  }
}

/**
 * Replace live SQLITE_PATH with uploaded file.
 * Current DB → `${dbPath}.bak` (overwritten each import).
 */
export function importSqliteDatabase(dbPath: string, bytes: Buffer) {
  if (!isSqliteBuffer(bytes)) {
    const error = new Error('файл не є SQLite (очікую «SQLite format 3»)')
    ;(error as { status?: number }).status = 400
    throw error
  }

  const tmpPath = `${dbPath}.import-tmp`
  const bakPath = `${dbPath}.bak`
  writeFileSync(tmpPath, bytes)
  try {
    validateMapYasnoSqlite(tmpPath)
  } catch (error) {
    unlinkQuiet(tmpPath)
    throw error
  }

  // Flush WAL so .bak is consistent, then drop the live handle.
  try {
    const live = getDb(dbPath)
    live.pragma('wal_checkpoint(TRUNCATE)')
  } catch {
    // DB may be missing / brand new
  }
  closeDb()

  if (existsSync(dbPath)) {
    copyFileSync(dbPath, bakPath)
  }
  renameSync(tmpPath, dbPath)
  unlinkQuiet(`${dbPath}-wal`)
  unlinkQuiet(`${dbPath}-shm`)
  unlinkQuiet(tmpPath)

  // Re-open + migrate schema if the dump is slightly older.
  const db = getDb(dbPath)
  // Imported job_runs may still say «running» from the source machine — no process here.
  abortOrphanJobRuns(db)
  return { dbPath, bakPath: existsSync(bakPath) ? bakPath : null }
}
