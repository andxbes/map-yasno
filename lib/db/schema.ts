export const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS streets_by_city (
  city TEXT NOT NULL,
  street TEXT NOT NULL,
  PRIMARY KEY (city, street)
);

CREATE TABLE IF NOT EXISTS houses (
  city TEXT NOT NULL,
  street TEXT NOT NULL,
  house TEXT NOT NULL,
  group_id TEXT,
  groups_json TEXT NOT NULL DEFAULT '[]',
  multi INTEGER NOT NULL DEFAULT 0,
  sub_type TEXT,
  start_text TEXT,
  end_text TEXT,
  PRIMARY KEY (city, street, house)
);

CREATE INDEX IF NOT EXISTS idx_houses_group ON houses(group_id);
CREATE INDEX IF NOT EXISTS idx_houses_city ON houses(city);

CREATE TABLE IF NOT EXISTS schedule_slots (
  date TEXT NOT NULL,
  group_id TEXT NOT NULL,
  start_min INTEGER NOT NULL,
  end_min INTEGER NOT NULL,
  status TEXT NOT NULL,
  PRIMARY KEY (date, group_id, start_min)
);

CREATE INDEX IF NOT EXISTS idx_schedule_date ON schedule_slots(date);

CREATE TABLE IF NOT EXISTS schedule_hours (
  date TEXT NOT NULL,
  group_id TEXT NOT NULL,
  hours_json TEXT NOT NULL,
  PRIMARY KEY (date, group_id)
);

CREATE TABLE IF NOT EXISTS done_streets (
  city TEXT NOT NULL,
  street TEXT NOT NULL,
  PRIMARY KEY (city, street)
);

CREATE TABLE IF NOT EXISTS street_outage_cache (
  cache_key TEXT PRIMARY KEY,
  payload_json TEXT NOT NULL,
  ok INTEGER NOT NULL DEFAULT 1,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS job_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  places_json TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  message TEXT,
  log_text TEXT,
  result_json TEXT
);

-- Latest houses-dump group changes only (replaced on each successful houses job).
CREATE TABLE IF NOT EXISTS group_drift (
  city TEXT NOT NULL,
  street TEXT NOT NULL,
  house TEXT NOT NULL,
  groups_was TEXT NOT NULL DEFAULT '',
  groups_now TEXT NOT NULL DEFAULT '',
  job_id INTEGER,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (city, street, house)
);

CREATE TABLE IF NOT EXISTS scheduler (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 1,
  interval_ms INTEGER NOT NULL DEFAULT 3600000,
  last_run_at TEXT,
  next_run_at TEXT,
  last_status TEXT,
  last_message TEXT
);

INSERT OR IGNORE INTO scheduler (id, enabled, interval_ms) VALUES (1, 1, 3600000);

CREATE TABLE IF NOT EXISTS admin_lockout (
  ip TEXT PRIMARY KEY,
  fail_count INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER
);

CREATE TABLE IF NOT EXISTS places (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  config_json TEXT NOT NULL
);
`

export function applySchema(db) {
  db.exec(SCHEMA_SQL)
  // Existing DBs created before result_json.
  const cols = db.prepare('PRAGMA table_info(job_runs)').all().map((row) => row.name)
  if (!cols.includes('result_json')) {
    db.exec('ALTER TABLE job_runs ADD COLUMN result_json TEXT')
  }
}
