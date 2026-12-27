'use client'

import { useCallback, useEffect, useState } from 'react'
import { DEFAULT_APP_TZ, formatInTimeZone } from '@/lib/format-time'

type Status = {
  authenticated: boolean
  timeZone?: string
  scheduler?: {
    last_run_at?: string | null
    next_run_at?: string | null
    last_status?: string | null
    last_message?: string | null
    interval_ms?: number
    enabled?: number
    activeJob?: { kind: string; progress?: string | null } | null
  }
  dumpProgress?: { done: number; total: number; houses: number; pct: number; label: string } | null
  mapProgress?: {
    done: number
    total: number
    pct: number
    phase: string
    label: string
    waitingNetwork?: boolean
  } | null
  jobProgress?: string | null
  meta?: { today?: string | null; updatedAt?: string | null }
  places?: { id: string; label: string }[]
  jobs?: {
    id: number
    kind: string
    status: string
    started_at: string
    message?: string
    has_group_drift?: boolean
    group_drift_count?: number
  }[]
  lock?: { locked?: boolean; retryAfterSec?: number }
}

export default function AdminDashboard() {
  const [password, setPassword] = useState('')
  const [status, setStatus] = useState<Status | null>(null)
  const [message, setMessage] = useState('')
  const [selectedPlaces, setSelectedPlaces] = useState<string[]>([])
  const [busy, setBusy] = useState(false)

  const refresh = useCallback(async () => {
    const res = await fetch('/api/admin/status', { cache: 'no-store' })
    const data = await res.json()
    setStatus(data)
  }, [])

  useEffect(() => {
    void refresh()
    const id = window.setInterval(() => void refresh(), 3000)
    return () => clearInterval(id)
  }, [refresh])

  async function login(e: React.FormEvent) {
    e.preventDefault()
    setMessage('')
    const res = await fetch('/api/admin/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password }),
    })
    const data = await res.json()
    if (!res.ok) {
      setMessage(
        data.locked
          ? 'Забагато спроб. Спробуйте пізніше.'
          : data.error === 'unauthorized' || res.status === 401
            ? 'Невірний пароль.'
            : String(data.error || 'Не вдалося увійти.'),
      )
      await refresh()
      return
    }
    setPassword('')
    await refresh()
  }

  async function logout() {
    await fetch('/api/admin/logout', { method: 'POST' })
    await refresh()
  }

  async function run(path: string, body?: object) {
    setBusy(true)
    setMessage('')
    try {
      const res = await fetch(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || res.statusText)
      setMessage(data.message || 'OK')
      await refresh()
    } catch (error) {
      setMessage((error as Error).message)
    } finally {
      setBusy(false)
    }
  }

  async function importDatabase(file: File | null) {
    if (!file) return
    if (
      !window.confirm(
        `Замінити поточну SQLite на «${file.name}»?\nПопередня база збережеться як *.bak. Активних задач бути не повинно.`,
      )
    ) {
      return
    }
    setBusy(true)
    setMessage('')
    try {
      const body = new FormData()
      body.set('file', file)
      const res = await fetch('/api/admin/backup', { method: 'POST', body })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || res.statusText)
      setMessage(data.message || 'Імпорт OK')
      await refresh()
    } catch (error) {
      setMessage((error as Error).message)
    } finally {
      setBusy(false)
    }
  }

  if (!status) return <p className="text-muted">Завантаження…</p>

  if (!status.authenticated) {
    const lockSec =
      status.lock?.locked && status.lock.retryAfterSec != null
        ? Math.max(0, Math.ceil(Number(status.lock.retryAfterSec)))
        : 0
    const lockHint =
      lockSec > 0
        ? `Повторити через ~${lockSec} с.`
        : status.lock?.locked
          ? 'Спробуйте пізніше.'
          : ''
    return (
      <form onSubmit={login} className="mx-auto max-w-sm space-y-5 rounded-xl border border-line bg-panel p-6">
        <h2 className="m-0 text-lg font-semibold">Вхід</h2>
        <div className="space-y-3">
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className="w-full rounded-lg border border-line bg-surface px-3 py-2.5"
            placeholder="Пароль"
            autoComplete="current-password"
            disabled={Boolean(status.lock?.locked)}
            autoFocus
          />
          {(message || lockHint) && (
            <div className="space-y-2 rounded-lg border border-line bg-surface px-3 py-2.5">
              {message && <p className="m-0 text-sm text-red-700">{message}</p>}
              {lockHint && <p className="m-0 text-sm text-maybe">{lockHint}</p>}
            </div>
          )}
        </div>
        <button
          type="submit"
          disabled={Boolean(status.lock?.locked)}
          className="w-full rounded-lg bg-ink px-4 py-2.5 text-sm font-semibold text-panel disabled:opacity-50"
        >
          Увійти
        </button>
      </form>
    )
  }

  const scheduler = status.scheduler || {}
  const tz = status.timeZone || DEFAULT_APP_TZ
  const fmt = (value: string | null | undefined) => formatInTimeZone(value, tz)
  const runningJob = (status.jobs || []).find((job) => job.status === 'running')
  const activeKind = scheduler.activeJob?.kind || runningJob?.kind
  const liveLine = status.jobProgress || scheduler.activeJob?.progress || runningJob?.message || null

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-1">
          <h2 className="m-0 text-lg font-semibold">Дашборд</h2>
          <p className="m-0 text-sm text-muted">
            Сьогодні: {status.meta?.today || '—'} · оновлено {fmt(status.meta?.updatedAt)} ·{' '}
            <code className="text-xs">{tz}</code>
          </p>
        </div>
        <button type="button" onClick={logout} className="rounded-lg border border-line px-3 py-1.5 text-sm">
          Вийти
        </button>
      </div>

      <section className="space-y-4 rounded-xl border border-line bg-panel p-5">
        <h3 className="m-0 text-base font-semibold">Автооновлення графіка</h3>
        <dl className="grid gap-3 text-sm sm:grid-cols-2">
          <div className="space-y-1">
            <dt className="text-muted">Наступне оновлення</dt>
            <dd className="m-0 font-medium">{fmt(scheduler.next_run_at)}</dd>
          </div>
          <div className="space-y-1">
            <dt className="text-muted">Останній запуск</dt>
            <dd className="m-0 font-medium">
              {fmt(scheduler.last_run_at)}
              {scheduler.last_status ? ` · ${scheduler.last_status}` : ''}
            </dd>
          </div>
          <div className="space-y-1">
            <dt className="text-muted">Інтервал</dt>
            <dd className="m-0 font-medium">
              {scheduler.enabled ? `${Math.round((scheduler.interval_ms || 0) / 60000)} хв` : 'вимкнено'}
            </dd>
          </div>
          <div className="space-y-1">
            <dt className="text-muted">Активна задача</dt>
            <dd className="m-0 font-medium">{activeKind || 'немає'}</dd>
          </div>
        </dl>

        {(status.dumpProgress || status.mapProgress || liveLine || scheduler.last_message) && (
          <div className="space-y-3 border-t border-line pt-4">
            {status.dumpProgress && (
              <div className="space-y-2">
                <div className="flex justify-between gap-2 text-sm">
                  <span className="font-medium">Прогрес дампу груп</span>
                  <span className="text-muted">{status.dumpProgress.label}</span>
                </div>
                <div className="h-2 overflow-hidden rounded-full bg-line">
                  <div
                    className="h-full bg-ink transition-[width] duration-500"
                    style={{ width: `${status.dumpProgress.pct}%` }}
                  />
                </div>
                {status.dumpProgress.done < status.dumpProgress.total ? (
                  <p className="m-0 text-xs text-muted">
                    Ще ~
                    {Math.max(
                      1,
                      Math.ceil(((status.dumpProgress.total - status.dumpProgress.done) * 1.2) / 60),
                    )}{' '}
                    хв при ~1 с/вулицю.
                  </p>
                ) : (
                  <p className="m-0 text-xs text-muted">Вулиці по дампу закриті — чекаємо map:build / фініш.</p>
                )}
              </div>
            )}
            {status.mapProgress && (
              <div className="space-y-2">
                <div className="flex justify-between gap-2 text-sm">
                  <span className="font-medium">
                    Прогрес карти
                    {status.mapProgress.phase === 'osm'
                      ? ' · OSM'
                      : status.mapProgress.phase === 'join'
                        ? ' · join'
                        : ''}
                  </span>
                  <span className="text-muted">
                    {status.mapProgress.done}/{status.mapProgress.total} НП · {status.mapProgress.pct}%
                  </span>
                </div>
                <div className="h-2 overflow-hidden rounded-full bg-line">
                  <div
                    className="h-full bg-ink transition-[width] duration-500"
                    style={{ width: `${status.mapProgress.pct}%` }}
                  />
                </div>
                {status.mapProgress.waitingNetwork ? (
                  <p className="m-0 text-xs text-muted">
                    Чекаємо відповідь Overpass — навантаження на CPU майже нульове, це нормально (до кількох
                    хвилин на НП / ретраї).
                  </p>
                ) : null}
              </div>
            )}
            {liveLine && (
              <p className="m-0 rounded-lg bg-surface px-3 py-2 font-mono text-xs text-ink">
                {activeKind ? `[${activeKind}] ` : ''}
                {liveLine}
              </p>
            )}
            {!liveLine && scheduler.last_message && (
              <p className="m-0 text-sm text-muted">{scheduler.last_message}</p>
            )}
          </div>
        )}
      </section>

      <section className="space-y-5 rounded-xl border border-line bg-panel p-5">
        <div className="space-y-1">
          <h3 className="m-0 text-base font-semibold">Операції</h3>
          <p className="m-0 text-sm text-muted">
            Після дампу груп карта збирається <strong>автоматично</strong>. Після зміни графіка
            оновлюються слоти в map.json; повний join — лише якщо змінилися групи (дамп або
            live-уточнення після наступної перевірки розкладу). Кнопка «Побудувати карту» —
            ручний повний rebuild. Redo — лише для вибраних НП нижче.
          </p>
        </div>

        <div className="grid gap-4 md:grid-cols-3">
          <div className="space-y-3 rounded-lg border border-line bg-surface p-4">
            <div className="space-y-1">
              <p className="m-0 text-sm font-semibold">Графік ДТЕК</p>
              <p className="m-0 text-xs text-muted">
                Підтягнути слоти; join лише якщо змінилися групи
              </p>
            </div>
            <button
              type="button"
              disabled={busy || Boolean(activeKind)}
              className="w-full rounded-lg bg-ink px-3 py-2 text-sm font-semibold text-panel disabled:opacity-50"
              onClick={() => run('/api/admin/jobs/schedule', {})}
            >
              Оновити графік
            </button>
          </div>

          <div className="space-y-3 rounded-lg border border-line bg-surface p-4">
            <div className="space-y-1">
              <p className="m-0 text-sm font-semibold">Карта</p>
              <p className="m-0 text-xs text-muted">
                Overpass + join для <strong>усіх</strong> увімкнених НП → map.json
              </p>
            </div>
            <button
              type="button"
              disabled={busy || Boolean(activeKind)}
              className="w-full rounded-lg border border-line px-3 py-2 text-sm font-semibold disabled:opacity-50"
              onClick={() => run('/api/admin/jobs/map', {})}
            >
              Побудувати карту
            </button>
          </div>

          <div className="space-y-3 rounded-lg border border-line bg-surface p-4">
            <div className="space-y-1">
              <p className="m-0 text-sm font-semibold">База SQLite</p>
              <p className="m-0 text-xs text-muted">
                Експорт / імпорт (локалка ↔ прод). Імпорт робить *.bak, перевіряє таблиці й одразу запускає map:build.
              </p>
            </div>
            <a
              href="/api/admin/backup"
              className="block w-full rounded-lg border border-line px-3 py-2 text-center text-sm font-semibold"
            >
              Завантажити базу
            </a>
            <label
              className={`block w-full cursor-pointer rounded-lg border border-line px-3 py-2 text-center text-sm font-semibold ${
                busy || Boolean(activeKind) ? 'pointer-events-none opacity-50' : 'hover:bg-page'
              }`}
            >
              Імпортувати базу…
              <input
                type="file"
                accept=".db,application/octet-stream,.sqlite,.sqlite3"
                className="hidden"
                disabled={busy || Boolean(activeKind)}
                onChange={(e) => {
                  const file = e.target.files?.[0] || null
                  e.target.value = ''
                  void importDatabase(file)
                }}
              />
            </label>
          </div>
        </div>

        <div className="space-y-3 border-t border-line pt-5">
          <div className="space-y-1">
            <p className="m-0 text-sm font-semibold">Перебудувати групи (redo)</p>
            <p className="m-0 text-xs text-muted">
              Дамп вулиць/будинків з ДТЕК для вибраних НП, потім автоматичний map:build.
            </p>
          </div>
          <div className="flex max-h-40 flex-wrap gap-2 overflow-auto rounded-lg border border-line bg-surface p-3">
            {(status.places || []).map((place) => {
              const on = selectedPlaces.includes(place.id)
              return (
                <button
                  key={place.id}
                  type="button"
                  className={`rounded-full border px-3 py-1.5 text-xs font-semibold ${
                    on ? 'border-ink bg-ink text-panel' : 'border-line bg-page'
                  }`}
                  onClick={() =>
                    setSelectedPlaces((prev) =>
                      on ? prev.filter((id) => id !== place.id) : [...prev, place.id],
                    )
                  }
                >
                  {place.label}
                </button>
              )
            })}
            {!status.places?.length && <span className="text-xs text-muted">Немає НП у базі</span>}
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              disabled={busy || Boolean(activeKind) || !selectedPlaces.length}
              className="rounded-lg border border-line bg-surface px-4 py-2 text-sm font-semibold disabled:opacity-50"
              onClick={() => run('/api/admin/jobs/houses', { places: selectedPlaces, build: true })}
            >
              Запустити для вибраних
            </button>
            {!selectedPlaces.length && (
              <span className="text-xs text-muted">Клікніть НП вище, щоб вибрати</span>
            )}
          </div>
        </div>

        {message && (
          <p className="m-0 rounded-lg border border-line bg-surface px-3 py-2 text-sm text-muted">
            {message}
          </p>
        )}
      </section>

      <section className="space-y-4 rounded-xl border border-line bg-panel p-5">
        <h3 className="m-0 text-base font-semibold">Останні задачі</h3>
        <ul className="m-0 space-y-0 divide-y divide-line p-0">
          {(status.jobs || []).map((job) => (
            <li key={job.id} className="flex flex-wrap items-start justify-between gap-2 py-3 text-sm">
              <span>
                #{job.id} · {job.kind} · <strong>{job.status}</strong>
                {job.message ? ` · ${job.message}` : ''}
                {job.has_group_drift ? (
                  <>
                    {' · '}
                    <a
                      href={`/api/admin/jobs/${job.id}/group-drift`}
                      className="font-semibold text-ink underline decoration-line underline-offset-2 hover:decoration-ink"
                    >
                      CSV drift{job.group_drift_count ? ` (${job.group_drift_count})` : ''}
                    </a>
                  </>
                ) : null}
              </span>
              <span className="shrink-0 text-muted">{fmt(job.started_at)}</span>
            </li>
          ))}
          {!status.jobs?.length && <li className="py-3 text-muted">Поки порожньо</li>}
        </ul>
      </section>
    </div>
  )
}
