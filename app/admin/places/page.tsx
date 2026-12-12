'use client'

import { useEffect, useState } from 'react'

type Place = {
  id: string
  label: string
  enabled?: boolean
  center: [number, number]
  zoom: number
  dtekCities: string[]
  osm: { areaId?: number; bbox?: number[]; file: string }
}

export default function AdminPlacesPage() {
  const [auth, setAuth] = useState<boolean | null>(null)
  const [places, setPlaces] = useState<Place[]>([])
  const [query, setQuery] = useState('')
  const [dtekHits, setDtekHits] = useState<string[]>([])
  const [osmHits, setOsmHits] = useState<Array<Record<string, unknown>>>([])
  const [selectedDtek, setSelectedDtek] = useState<string[]>([])
  const [draft, setDraft] = useState<Partial<Place> | null>(null)
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)

  async function refresh() {
    const status = await fetch('/api/admin/status', { cache: 'no-store' }).then((r) => r.json())
    setAuth(Boolean(status.authenticated))
    if (!status.authenticated) return
    const data = await fetch('/api/admin/places', { cache: 'no-store' }).then((r) => r.json())
    setPlaces(data.places || [])
  }

  useEffect(() => {
    void refresh()
  }, [])

  async function search() {
    setMessage('')
    const [dtek, osm] = await Promise.all([
      fetch(`/api/admin/places/search-dtek?q=${encodeURIComponent(query)}`).then((r) => r.json()),
      fetch(`/api/admin/places/nominatim?q=${encodeURIComponent(query)}`).then((r) => r.json()),
    ])
    setDtekHits(dtek.cities || [])
    setOsmHits(osm.results || [])
  }

  function pickOsm(row: Record<string, unknown>) {
    setDraft({
      id: String(row.id),
      label: String(row.label),
      center: row.center as [number, number],
      zoom: Number(row.zoom) || 13,
      dtekCities: selectedDtek,
      enabled: true,
      osm: row.osm as Place['osm'],
    })
  }

  async function save(startDump: boolean) {
    if (!draft?.id) return
    setBusy(true)
    setMessage('')
    try {
      const place = { ...draft, dtekCities: selectedDtek.length ? selectedDtek : draft.dtekCities || [] }
      if (!place.dtekCities?.length) throw new Error('оберіть хоча б одну назву ДТЕК')
      const res = await fetch('/api/admin/places', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ place, startDump }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || 'save failed')
      setMessage(
        data.dumpError
          ? `Збережено, але дамп: ${data.dumpError}`
          : startDump
            ? 'Збережено і запущено дамп'
            : 'Збережено в config/places.json',
      )
      setDraft(null)
      setSelectedDtek([])
      await refresh()
    } catch (error) {
      setMessage((error as Error).message)
    } finally {
      setBusy(false)
    }
  }

  async function toggleEnabled(place: Place) {
    await fetch('/api/admin/places', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: place.id, patch: { enabled: place.enabled === false } }),
    })
    await refresh()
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
    <div className="space-y-6">
      <div>
        <h2 className="m-0 text-lg font-semibold">Населені пункти</h2>
        <p className="mt-1 text-sm text-muted">
          Майстер: пошук точних імен у довіднику ДТЕК + Nominatim (areaId або bbox). Апострофи
          `'`/`’` і пари `смт`/`с-ще` часто обидва потрібні.
        </p>
      </div>

      <section className="space-y-3 rounded-xl border border-line bg-panel p-4">
        <h3 className="m-0 text-base font-semibold">Додати НП</h3>
        <div className="flex flex-wrap gap-2">
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="min-w-[16rem] flex-1 rounded-lg border border-line bg-white px-3 py-2"
            placeholder="Аули / Карнаухівка / …"
          />
          <button
            type="button"
            className="rounded-lg bg-ink px-3 py-2 text-sm font-semibold text-white"
            onClick={search}
          >
            Шукати
          </button>
        </div>

        <div className="grid gap-4 md:grid-cols-2">
          <div>
            <p className="mb-2 text-sm font-medium">ДТЕК (чекбокси)</p>
            <div className="max-h-48 space-y-1 overflow-auto rounded-lg border border-line bg-white p-2 text-sm">
              {dtekHits.map((name) => {
                const on = selectedDtek.includes(name)
                return (
                  <label key={name} className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={on}
                      onChange={() =>
                        setSelectedDtek((prev) =>
                          on ? prev.filter((n) => n !== name) : [...prev, name],
                        )
                      }
                    />
                    <span>{name}</span>
                  </label>
                )
              })}
              {!dtekHits.length && <p className="m-0 text-muted">Немає збігів у SQLite довіднику</p>}
            </div>
          </div>
          <div>
            <p className="mb-2 text-sm font-medium">OSM / Nominatim</p>
            <ul className="max-h-48 space-y-1 overflow-auto rounded-lg border border-line bg-white p-2 text-sm">
              {osmHits.map((row) => (
                <li key={String(row.displayName)}>
                  <button
                    type="button"
                    className="w-full rounded-md px-2 py-1 text-left hover:bg-page"
                    onClick={() => pickOsm(row)}
                  >
                    <span className="font-medium">{String(row.label)}</span>
                    <span className="block text-xs text-muted">{String(row.displayName)}</span>
                  </button>
                </li>
              ))}
              {!osmHits.length && <li className="text-muted">Немає результатів</li>}
            </ul>
          </div>
        </div>

        {draft && (
          <div className="space-y-2 rounded-lg border border-line bg-white p-3 text-sm">
            <p className="m-0 font-semibold">
              Чернетка: {draft.label} <code>({draft.id})</code>
            </p>
            <p className="m-0 text-muted">
              center [{draft.center?.join(', ')}] · zoom {draft.zoom} ·{' '}
              {draft.osm?.areaId
                ? `areaId ${draft.osm.areaId}`
                : `bbox ${JSON.stringify(draft.osm?.bbox)}`}
            </p>
            <p className="m-0">ДТЕК: {(selectedDtek.length ? selectedDtek : draft.dtekCities || []).join(', ') || '—'}</p>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={busy}
                className="rounded-lg bg-ink px-3 py-2 text-sm font-semibold text-white disabled:opacity-50"
                onClick={() => save(false)}
              >
                Зберегти
              </button>
              <button
                type="button"
                disabled={busy}
                className="rounded-lg border border-line px-3 py-2 text-sm font-semibold disabled:opacity-50"
                onClick={() => save(true)}
              >
                Зберегти + дамп
              </button>
            </div>
          </div>
        )}
        {message && <p className="m-0 text-sm text-muted">{message}</p>}
      </section>

      <section className="rounded-xl border border-line bg-panel p-4">
        <h3 className="m-0 text-base font-semibold">Поточні ({places.length})</h3>
        <ul className="mt-3 divide-y divide-line">
          {places.map((place) => (
            <li key={place.id} className="flex flex-wrap items-center justify-between gap-2 py-3 text-sm">
              <div>
                <strong>{place.label}</strong> <code className="text-xs">{place.id}</code>
                <div className="text-xs text-muted">{place.dtekCities.join(' · ')}</div>
              </div>
              <button
                type="button"
                className="rounded-lg border border-line px-3 py-1 text-xs font-semibold"
                onClick={() => toggleEnabled(place)}
              >
                {place.enabled === false ? 'Увімкнути' : 'Вимкнути'}
              </button>
            </li>
          ))}
        </ul>
      </section>
    </div>
  )
}
