'use client'

import { useEffect, useState } from 'react'
import { formatInTimeZone, DEFAULT_APP_TZ } from '@/lib/format-time'

type CookieInfo = {
  hasCookie: boolean
  length: number
  updatedAt?: string | null
  store?: string
}

export default function AdminCookiesPage() {
  const [auth, setAuth] = useState<boolean | null>(null)
  const [info, setInfo] = useState<CookieInfo | null>(null)
  const [timeZone, setTimeZone] = useState(DEFAULT_APP_TZ)
  const [cookie, setCookie] = useState('')
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)

  async function refresh() {
    const status = await fetch('/api/admin/status', { cache: 'no-store' }).then((r) => r.json())
    setAuth(Boolean(status.authenticated))
    if (status.timeZone) setTimeZone(status.timeZone)
    if (!status.authenticated) return
    const data = await fetch('/api/admin/cookies', { cache: 'no-store' }).then((r) => r.json())
    setInfo(data)
  }

  useEffect(() => {
    void refresh()
  }, [])

  async function save() {
    setBusy(true)
    setMessage('')
    try {
      const res = await fetch('/api/admin/cookies', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cookie }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || 'save failed')
      setMessage('Збережено в SQLite')
      setCookie('')
      await refresh()
    } catch (error) {
      setMessage((error as Error).message)
    } finally {
      setBusy(false)
    }
  }

  async function refreshViaChrome() {
    setBusy(true)
    setMessage('Запуск dump:cookies…')
    try {
      const res = await fetch('/api/admin/jobs/cookies', { method: 'POST' })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || 'failed')
      setMessage('Куки оновлено через dump:cookies → SQLite')
      await refresh()
    } catch (error) {
      setMessage((error as Error).message)
    } finally {
      setBusy(false)
    }
  }

  if (auth === null) return <p className="text-muted">Завантаження…</p>
  if (!auth) {
    return (
      <p className="text-sm">
        Потрібен вхід. Перейдіть на <a className="underline" href="/admin">дашборд</a>.
      </p>
    )
  }

  return (
    <div className="space-y-4">
      <h2 className="m-0 text-lg font-semibold">Куки ДТЕК</h2>
      <p className="m-0 text-sm text-muted">
        Зберігаються в SQLite (<code>meta.dtekCookie</code>), не в <code>.env.local</code>. При старті
        кук немає — вставте з Chrome або оновіть через CDP. Якщо Node ловить Imperva 403 — потрібна
        свіжа сесія з браузера.
      </p>
      <div className="rounded-xl border border-line bg-panel p-4 text-sm">
        Статус:{' '}
        {info?.hasCookie
          ? `є (${info.length} символів${info.updatedAt ? ` · ${formatInTimeZone(info.updatedAt, timeZone)}` : ''})`
          : 'немає'}
        {info?.store ? ` · ${info.store}` : ''}
      </div>
      <textarea
        className="min-h-40 w-full rounded-xl border border-line bg-surface p-3 font-mono text-xs"
        placeholder="visid_incap_…=…; incap_ses_…=…; _csrf=…"
        value={cookie}
        onChange={(e) => setCookie(e.target.value)}
      />
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          disabled={busy || !cookie.trim()}
          className="rounded-lg bg-ink px-3 py-2 text-sm font-semibold text-panel disabled:opacity-50"
          onClick={save}
        >
          Зберегти вручну
        </button>
        <button
          type="button"
          disabled={busy}
          className="rounded-lg border border-line bg-surface px-3 py-2 text-sm font-semibold disabled:opacity-50"
          onClick={refreshViaChrome}
        >
          Оновити через Chrome/CDP
        </button>
      </div>
      {message && <p className="text-sm text-muted whitespace-pre-wrap">{message}</p>}
    </div>
  )
}
