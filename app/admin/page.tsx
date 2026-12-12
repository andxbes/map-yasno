'use client'

import { useCallback, useEffect, useState } from 'react'

type Status = {
  authenticated: boolean
  scheduler?: {
    last_run_at?: string | null
    next_run_at?: string | null
    last_status?: string | null
    last_message?: string | null
    interval_ms?: number
    enabled?: number
    activeJob?: { kind: string } | null
  }
  meta?: { today?: string | null; updatedAt?: string | null }
  places?: { id: string; label: string }[]
  jobs?: { id: number; kind: string; status: string; started_at: string; message?: string }[]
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
    const id = window.setInterval(() => void refresh(), 5000)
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
          ? `Заблоковано на ${data.retryAfterSec || 600} с (занадто багато спроб)`
          : data.error || `Невірний пароль${data.remaining != null ? ` · лишилось ${data.remaining}` : ''}`,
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

  if (!status) return <p className="text-muted">Завантаження…</p>

  if (!status.authenticated) {
    return (
      <form onSubmit={login} className="mx-auto max-w-md space-y-4 rounded-xl border border-line bg-panel p-6">
        <h2 className="m-0 text-lg font-semibold">Вхід</h2>
        <p className="m-0 text-sm text-muted">Пароль з <code>ADMIN_PASSWORD</code> у <code>.env.local</code>.</p>
        <input
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          className="w-full rounded-lg border border-line bg-white px-3 py-2"
          placeholder="Пароль"
          autoFocus
        />
        {message && <p className="m-0 text-sm text-red-700">{message}</p>}
        {status.lock?.locked && (
          <p className="m-0 text-sm text-maybe">Таймаут ~{status.lock.retryAfterSec} с</p>
        )}
        <button type="submit" className="rounded-lg bg-ink px-4 py-2 text-sm font-semibold text-white">
          Увійти
        </button>
      </form>
    )
  }

  const scheduler = status.scheduler || {}

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="m-0 text-lg font-semibold">Дашборд</h2>
          <p className="m-0 text-sm text-muted">
            Сьогодні: {status.meta?.today || '—'} · оновлено {status.meta?.updatedAt || '—'}
          </p>
        </div>
        <button type="button" onClick={logout} className="rounded-lg border border-line px-3 py-1.5 text-sm">
          Вийти
        </button>
      </div>

      <section className="rounded-xl border border-line bg-panel p-4">
        <h3 className="m-0 text-base font-semibold">Автооновлення графіка</h3>
        <dl className="mt-3 grid gap-2 text-sm sm:grid-cols-2">
          <div>
            <dt className="text-muted">Наступне оновлення</dt>
            <dd className="m-0 font-medium">{scheduler.next_run_at || '—'}</dd>
          </div>
          <div>
            <dt className="text-muted">Останній запуск</dt>
            <dd className="m-0 font-medium">
              {scheduler.last_run_at || '—'}
              {scheduler.last_status ? ` · ${scheduler.last_status}` : ''}
            </dd>
          </div>
          <div>
            <dt className="text-muted">Інтервал</dt>
            <dd className="m-0 font-medium">
              {scheduler.enabled ? `${Math.round((scheduler.interval_ms || 0) / 60000)} хв` : 'вимкнено'}
            </dd>
          </div>
          <div>
            <dt className="text-muted">Активна задача</dt>
            <dd className="m-0 font-medium">{scheduler.activeJob?.kind || 'немає'}</dd>
          </div>
        </dl>
        {scheduler.last_message && <p className="mt-2 text-sm text-muted">{scheduler.last_message}</p>}
      </section>

      <section className="space-y-3 rounded-xl border border-line bg-panel p-4">
        <h3 className="m-0 text-base font-semibold">Ручні дії</h3>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            disabled={busy}
            className="rounded-lg bg-ink px-3 py-2 text-sm font-semibold text-white disabled:opacity-50"
            onClick={() => run('/api/admin/jobs/schedule', { forceBuild: true })}
          >
            Оновити графік
          </button>
          <a
            href="/api/admin/backup"
            className="rounded-lg border border-line bg-white px-3 py-2 text-sm font-semibold"
          >
            Завантажити базу
          </a>
        </div>
        <div className="space-y-2">
          <p className="m-0 text-sm font-medium">Перебудувати групи (redo)</p>
          <div className="flex max-h-40 flex-wrap gap-2 overflow-auto">
            {(status.places || []).map((place) => {
              const on = selectedPlaces.includes(place.id)
              return (
                <button
                  key={place.id}
                  type="button"
                  className={`rounded-full border px-3 py-1 text-xs font-semibold ${
                    on ? 'border-ink bg-ink text-white' : 'border-line bg-white'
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
          </div>
          <button
            type="button"
            disabled={busy || !selectedPlaces.length}
            className="rounded-lg border border-line bg-white px-3 py-2 text-sm font-semibold disabled:opacity-50"
            onClick={() => run('/api/admin/jobs/houses', { places: selectedPlaces, build: true })}
          >
            Запустити для вибраних
          </button>
        </div>
        {message && <p className="m-0 text-sm text-muted">{message}</p>}
      </section>

      <section className="rounded-xl border border-line bg-panel p-4">
        <h3 className="m-0 text-base font-semibold">Останні задачі</h3>
        <ul className="mt-3 space-y-2 text-sm">
          {(status.jobs || []).map((job) => (
            <li key={job.id} className="flex flex-wrap justify-between gap-2 border-b border-line pb-2">
              <span>
                #{job.id} · {job.kind} · <strong>{job.status}</strong>
                {job.message ? ` · ${job.message}` : ''}
              </span>
              <span className="text-muted">{job.started_at}</span>
            </li>
          ))}
          {!status.jobs?.length && <li className="text-muted">Поки порожньо</li>}
        </ul>
      </section>
    </div>
  )
}
