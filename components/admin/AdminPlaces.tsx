'use client'

import { useEffect, useState } from 'react'
import { pickDtekCitiesForLabel } from '@/lib/ua-search'

type Place = {
  id: string
  label: string
  enabled?: boolean
  center: [number, number]
  zoom: number
  dtekCities: string[]
  osm: { areaId?: number; bbox?: number[]; file: string }
}

async function readJson(res: Response) {
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`)
  }
  return data
}

export default function AdminPlaces() {
  const [auth, setAuth] = useState<boolean | null>(null)
  const [places, setPlaces] = useState<Place[]>([])
  const [query, setQuery] = useState('')
  const [dtekHits, setDtekHits] = useState<string[]>([])
  const [osmHits, setOsmHits] = useState<Array<Record<string, unknown>>>([])
  const [selectedDtek, setSelectedDtek] = useState<string[]>([])
  const [manualDtek, setManualDtek] = useState('')
  const [draft, setDraft] = useState<Partial<Place> | null>(null)
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const [searching, setSearching] = useState(false)

  function addDtekName(raw: string) {
    const name = String(raw || '').trim()
    if (!name) return
    setSelectedDtek((prev) => (prev.includes(name) ? prev : [...prev, name]))
    setManualDtek('')
  }

  function resolveDtekCities() {
    const fromManual = String(manualDtek || '').trim()
    const list = [...selectedDtek]
    if (fromManual && !list.includes(fromManual)) list.push(fromManual)
    return list
  }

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

  async function searchDtek(q: string) {
    const res = await fetch(`/api/admin/places/search-dtek?q=${encodeURIComponent(q)}`, {
      cache: 'no-store',
    })
    const data = await readJson(res)
    return {
      cities: Array.isArray(data.cities) ? (data.cities as string[]) : [],
      source: data.source as string | undefined,
      error: data.error as string | undefined,
    }
  }

  async function search() {
    setMessage('')
    setSearching(true)
    try {
      const [dtek, osmRes] = await Promise.all([
        searchDtek(query),
        fetch(`/api/admin/places/nominatim?q=${encodeURIComponent(query)}`, {
          cache: 'no-store',
        }).then(readJson),
      ])
      const cities = dtek.cities
      setDtekHits(cities)
      setOsmHits(osmRes.results || [])
      const auto = pickDtekCitiesForLabel(cities, query)
      if (auto.length) {
        setSelectedDtek((prev) => [...new Set([...prev, ...auto])])
      }
      if (dtek.source === 'dtek') {
        setMessage(`Довідник ДТЕК підтягнуто з сайту (${cities.length} збіг(ів) за запитом)`)
      } else if (dtek.source === 'error') {
        setMessage(`ДТЕК live: ${dtek.error || 'помилка'} — введіть назву вручну або перевірте куки`)
      } else if (!cities.length) {
        setMessage('У довіднику ДТЕК немає збігів — введіть точну назву вручну (напр. с. Єлизаветівка)')
      }
    } catch (error) {
      setMessage((error as Error).message)
      setDtekHits([])
    } finally {
      setSearching(false)
    }
  }

  async function pickOsm(row: Record<string, unknown>) {
    const label = String(row.label)
    let dtekCities = resolveDtekCities()
    if (!dtekCities.length) {
      try {
        const { cities } = await searchDtek(label)
        setDtekHits(cities)
        dtekCities = pickDtekCitiesForLabel(cities, label)
        if (dtekCities.length) setSelectedDtek(dtekCities)
      } catch {
        // keep empty — save will ask to add a name
      }
    }
    setDraft({
      id: String(row.id),
      label,
      center: row.center as [number, number],
      zoom: Number(row.zoom) || 13,
      dtekCities,
      enabled: true,
      osm: row.osm as Place['osm'],
    })
  }

  async function save(startDump: boolean) {
    if (!draft?.id) return
    setBusy(true)
    setMessage('')
    try {
      const dtekCities = resolveDtekCities()
      const place = { ...draft, dtekCities: dtekCities.length ? dtekCities : draft.dtekCities || [] }
      if (!place.dtekCities?.length) {
        throw new Error('оберіть хоча б одну назву ДТЕК (чекбокс або «Додати назву»)')
      }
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
            : 'Збережено в SQLite',
      )
      setDraft(null)
      setSelectedDtek([])
      setManualDtek('')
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
          Майстер: Nominatim (areaId/bbox, bias біля Кам&apos;янського) + точна назва ДТЕК як
          на сайті (напр. <code>м. Кам&apos;янське</code>). Якщо одноіменних багато — додайте
          район/область у запит (напр. <code>Українка Дніпропетровська</code>). Апострофи й
          пари <code>смт</code>/<code>с-ще</code> часто обидва потрібні.
        </p>
      </div>

      <section className="space-y-3 rounded-xl border border-line bg-panel p-4">
        <h3 className="m-0 text-base font-semibold">Додати НП</h3>
        <div className="flex flex-wrap gap-2">
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="min-w-[16rem] flex-1 rounded-lg border border-line bg-surface px-3 py-2"
            placeholder="Аули / Карнаухівка / …"
          />
          <button
            type="button"
            className="rounded-lg bg-ink px-3 py-2 text-sm font-semibold text-panel"
            disabled={searching}
            onClick={search}
          >
            {searching ? 'Шукаю…' : 'Шукати'}
          </button>
        </div>

        <div className="grid gap-4 md:grid-cols-2">
          <div>
            <p className="mb-2 text-sm font-medium">ДТЕК</p>
            <div className="mb-2 flex flex-wrap gap-2">
              <input
                value={manualDtek}
                onChange={(e) => setManualDtek(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    addDtekName(manualDtek)
                  }
                }}
                className="min-w-[12rem] flex-1 rounded-lg border border-line bg-surface px-3 py-2 text-sm"
                placeholder="м. Кам'янське"
              />
              <button
                type="button"
                className="rounded-lg border border-line px-3 py-2 text-sm font-semibold"
                onClick={() => addDtekName(manualDtek)}
              >
                Додати назву
              </button>
            </div>
            <div className="max-h-48 space-y-1 overflow-auto rounded-lg border border-line bg-surface p-2 text-sm">
              {selectedDtek.map((name) => (
                <label key={`sel-${name}`} className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked
                    onChange={() => setSelectedDtek((prev) => prev.filter((n) => n !== name))}
                  />
                  <span>{name}</span>
                </label>
              ))}
              {dtekHits
                .filter((name) => !selectedDtek.includes(name))
                .map((name) => (
                  <label key={name} className="flex items-center gap-2">
                    <input type="checkbox" checked={false} onChange={() => addDtekName(name)} />
                    <span>{name}</span>
                  </label>
                ))}
              {!dtekHits.length && !selectedDtek.length && (
                <p className="m-0 text-muted">
                  {searching
                    ? 'Шукаємо в довіднику ДТЕК…'
                    : 'Немає збігів у списку — натисніть «Шукати» або впишіть точну назву з ДТЕК (с. / смт / с-ще) і «Додати назву».'}
                </p>
              )}
            </div>
          </div>
          <div>
            <p className="mb-2 text-sm font-medium">OSM / Nominatim</p>
            <ul className="max-h-72 space-y-1 overflow-auto rounded-lg border border-line bg-surface p-2 text-sm">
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
          <div className="space-y-2 rounded-lg border border-line bg-surface p-3 text-sm">
            <p className="m-0 font-semibold">
              Чернетка: {draft.label} <code>({draft.id})</code>
            </p>
            <p className="m-0 text-muted">
              center [{draft.center?.join(', ')}] · zoom {draft.zoom} ·{' '}
              {draft.osm?.areaId
                ? `areaId ${draft.osm.areaId}`
                : `bbox ${JSON.stringify(draft.osm?.bbox)}`}
            </p>
            <p className="m-0">
              ДТЕК:{' '}
              {(resolveDtekCities().length ? resolveDtekCities() : draft.dtekCities || []).join(', ') ||
                '—'}
            </p>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={busy}
                className="rounded-lg bg-ink px-3 py-2 text-sm font-semibold text-panel disabled:opacity-50"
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
