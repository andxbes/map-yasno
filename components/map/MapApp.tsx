'use client'

import * as maplibre from 'maplibre-gl'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  DAY_STEPS,
  PLACE_KEY,
  STEP_MIN,
  STATUS,
  type Group,
  clockLabel,
  formatScheduleDay,
  groupIsLit,
  groupLabel,
  layerFilter,
  lightWindows,
  matchColor,
  nowMinute,
  relativeLabel,
  snapMinute,
  statusAt,
  transitionMinutes,
} from '../../lib/map/schedule'

type MapLibreMap = maplibre.Map
type MapLibrePopup = maplibre.Popup
type Feature = {
  type?: string
  geometry?: { type?: string; coordinates?: number[][] | number[][][] }
  properties?: Record<string, unknown> | null
}

type Place = {
  id: string
  label: string
  center: [number, number]
  zoom: number
  bbox?: [number, number, number, number]
  url?: string
}

type CityManifest = {
  city: string
  defaultPlaceId?: string
  places: Place[]
  splitPlaces?: boolean
  today?: string
  tomorrow?: string | null
  hasTomorrow?: boolean
  updatedAt?: string | null
  matchedBuildings: number
  matchedStreets?: number
  dtekHouses: number
  groups: Group[]
  features?: Feature[]
  streets?: Feature[]
}

type PlacePack = { features: Feature[]; streets: Feature[] }

function bboxOverlaps(a: number[], b: number[]) {
  return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1]
}

export default function MapApp() {
  const mapNode = useRef<HTMLDivElement | null>(null)
  const mapRef = useRef<MapLibreMap | null>(null)
  const popupRef = useRef<MapLibrePopup | null>(null)
  const placeCache = useRef<globalThis.Map<string, PlacePack>>(new globalThis.Map())
  const placeLoading = useRef<globalThis.Map<string, Promise<void>>>(new globalThis.Map())
  const visiblePlaceIds = useRef(new Set<string>())

  const [city, setCity] = useState<CityManifest | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [activePlaceId, setActivePlaceId] = useState('')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [filterOn, setFilterOn] = useState(true)
  const [followNow, setFollowNow] = useState(true)
  const [selectedMinute, setSelectedMinute] = useState(0)
  const [scheduleDay, setScheduleDay] = useState<'today' | 'tomorrow'>('today')
  const [panelOpen, setPanelOpen] = useState(false)
  const [tick, setTick] = useState(0)
  const [search, setSearch] = useState('')
  const [buildings, setBuildings] = useState<Feature[]>([])
  const [streets, setStreets] = useState<Feature[]>([])
  const [viewportCounts, setViewportCounts] = useState<globalThis.Map<string, number>>(new globalThis.Map())
  const [mapReady, setMapReady] = useState(false)

  const places = city?.places?.length
    ? city.places
    : city
      ? [{ id: 'default', label: city.city || 'Карта', center: [34.61, 48.52] as [number, number], zoom: 12 }]
      : []
  const placeById = useMemo(
    () => new globalThis.Map(places.map((p) => [p.id, p] as const)),
    [places],
  )
  const groupById = useMemo(
    () => new globalThis.Map((city?.groups || []).map((g) => [g.id, g] as const)),
    [city],
  )
  const groups = city?.groups || []
  const splitPlaces = Boolean(city?.splitPlaces) || places.some((p) => Array.isArray(p.bbox) && p.bbox.length === 4)

  const minute =
    scheduleDay === 'tomorrow'
      ? snapMinute(selectedMinute)
      : followNow
        ? nowMinute()
        : selectedMinute

  const publishVisible = useCallback(() => {
    const nextBuildings: Feature[] = []
    const nextStreets: Feature[] = []
    for (const id of visiblePlaceIds.current) {
      const pack = placeCache.current.get(id)
      if (!pack) continue
      nextBuildings.push(...pack.features)
      nextStreets.push(...pack.streets)
    }
    setBuildings(nextBuildings)
    setStreets(nextStreets)
    const map = mapRef.current
    if (map?.getSource('buildings')) {
      ;(map.getSource('buildings') as maplibre.GeoJSONSource).setData({
        type: 'FeatureCollection',
        features: nextBuildings as never,
      })
      ;(map.getSource('streets') as maplibre.GeoJSONSource).setData({
        type: 'FeatureCollection',
        features: nextStreets as never,
      })
    }
  }, [])

  const loadPlaceChunk = useCallback(
    async (id: string) => {
      if (placeCache.current.has(id)) return
      if (placeLoading.current.has(id)) return placeLoading.current.get(id)
      const job = (async () => {
        const url = placeById.get(id)?.url || `/api/places/${id}`
        const res = await fetch(url, { cache: 'no-cache' })
        if (!res.ok) throw new Error(`place ${id}`)
        const data = await res.json()
        placeCache.current.set(id, {
          features: Array.isArray(data.features) ? data.features : [],
          streets: Array.isArray(data.streets) ? data.streets : [],
        })
      })().finally(() => placeLoading.current.delete(id))
      placeLoading.current.set(id, job)
      return job
    },
    [placeById],
  )

  const syncVisiblePlaces = useCallback(async () => {
    const map = mapRef.current
    if (!map || !city) return
    let ids: string[]
    if (!splitPlaces) {
      ids = ['__mono__']
      if (!placeCache.current.has('__mono__')) {
        placeCache.current.set('__mono__', {
          features: city.features || [],
          streets: city.streets || [],
        })
      }
    } else {
      const bounds = map.getBounds()
      const west = bounds.getWest()
      const south = bounds.getSouth()
      const east = bounds.getEast()
      const north = bounds.getNorth()
      const padX = Math.max(0.01, (east - west) * 0.15)
      const padY = Math.max(0.01, (north - south) * 0.15)
      const view = [west - padX, south - padY, east + padX, north + padY]
      ids = places
        .filter((place) => Array.isArray(place.bbox) && bboxOverlaps(place.bbox, view))
        .map((p) => p.id)
      if (activePlaceId && !ids.includes(activePlaceId)) ids.push(activePlaceId)
      const zoom = map.getZoom()
      const limit = zoom < 9 ? 4 : zoom < 11 ? 8 : 20
      if (ids.length > limit) {
        const center = map.getCenter()
        ids = [...ids]
          .map((id) => {
            const place = placeById.get(id)
            const c = place?.center || [center.lng, center.lat]
            const dx = c[0] - center.lng
            const dy = c[1] - center.lat
            return { id, d: dx * dx + dy * dy }
          })
          .sort((a, b) => a.d - b.d)
          .slice(0, limit)
          .map((row) => row.id)
        if (activePlaceId && !ids.includes(activePlaceId)) {
          ids = [activePlaceId, ...ids.filter((id) => id !== activePlaceId)].slice(0, limit)
        }
      }
      await Promise.all(ids.map((id) => loadPlaceChunk(id).catch(() => undefined)))
      // keep already-cached overlapping places visible
      const display = new Set(ids)
      for (const id of placeCache.current.keys()) {
        const place = placeById.get(id)
        if (place?.bbox && bboxOverlaps(place.bbox, view)) display.add(id)
      }
      ids = [...display]
    }
    visiblePlaceIds.current = new Set(ids)
    publishVisible()
  }, [activePlaceId, city, loadPlaceChunk, placeById, places, publishVisible, splitPlaces])

  const applyFilter = useCallback(() => {
    const map = mapRef.current
    if (!map?.getLayer('buildings')) return
    const filter = layerFilter(selected, filterOn, minute, groups, groupById, scheduleDay)
    const color = matchColor(selected, groups)
    for (const id of ['buildings', 'buildings-line', 'streets', 'streets-outline']) {
      if (!map.getLayer(id)) continue
      map.setFilter(id, filter as maplibre.FilterSpecification)
      if (id === 'buildings' || id === 'streets') {
        map.setPaintProperty(id, 'fill-color', color as never)
      } else if (id === 'buildings-line' || id === 'streets-outline') {
        map.setPaintProperty(id, 'line-color', color as never)
      }
    }
  }, [filterOn, groupById, groups, minute, scheduleDay, selected])

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const res = await fetch('/api/city', { cache: 'no-store' })
        if (!res.ok) throw new Error('Немає map.json — зробіть npm run map:build')
        const data = (await res.json()) as CityManifest
        if (cancelled) return
        setCity(data)
        const stored = typeof window !== 'undefined' ? localStorage.getItem(PLACE_KEY) : null
        const ids = new Set((data.places || []).map((p) => p.id))
        const initial =
          (stored && ids.has(stored) && stored) ||
          data.defaultPlaceId ||
          data.places?.[0]?.id ||
          'default'
        setActivePlaceId(initial)
        setSelectedMinute(snapMinute(nowMinute()))
      } catch (err) {
        if (!cancelled) setError((err as Error).message)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    if (!city || !mapNode.current || mapRef.current) return
    const place = placeById.get(activePlaceId) || places[0]
    const map = new maplibre.Map({
      container: mapNode.current,
      style: 'https://tiles.openfreemap.org/styles/positron',
      center: place?.center || [34.61, 48.52],
      zoom: place?.zoom || 12,
      attributionControl: true,
    })
    map.addControl(new maplibre.NavigationControl({ visualizePitch: true }), 'top-right')
    mapRef.current = map
    popupRef.current = new maplibre.Popup({ closeButton: true, maxWidth: '320px' })

    map.on('load', () => {
      for (const layer of map.getStyle().layers || []) {
        if (layer['source-layer'] === 'building' || /building/i.test(layer.id)) {
          map.setLayoutProperty(layer.id, 'visibility', 'none')
        }
      }
      map.addSource('streets', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } })
      map.addSource('buildings', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } })
      map.addLayer({
        id: 'streets',
        type: 'fill',
        source: 'streets',
        paint: {
          'fill-color': '#a8a29e',
          'fill-opacity': ['case', ['get', 'multi'], 0.18, 0.28],
        },
      })
      map.addLayer({
        id: 'streets-outline',
        type: 'line',
        source: 'streets',
        paint: { 'line-color': '#a8a29e', 'line-width': 1, 'line-opacity': 0.5 },
      })
      map.addLayer({
        id: 'buildings',
        type: 'fill',
        source: 'buildings',
        paint: {
          'fill-color': '#a8a29e',
          'fill-opacity': ['case', ['get', 'multi'], 0.42, 0.55],
        },
      })
      map.addLayer({
        id: 'buildings-line',
        type: 'line',
        source: 'buildings',
        paint: { 'line-color': '#a8a29e', 'line-width': 1, 'line-opacity': 0.7 },
      })
      setMapReady(true)
    })

    map.on('click', (event: maplibre.MapMouseEvent) => {
      const features = map.queryRenderedFeatures(event.point, { layers: ['buildings', 'streets'] })
      const feature = features[0]
      if (!feature || !popupRef.current) return
      const props = feature.properties || {}
      const groupIds = String(props.groups || props.group || '')
        .split('|')
        .filter(Boolean)
      const m = scheduleDay === 'tomorrow' ? snapMinute(selectedMinute) : followNow ? nowMinute() : selectedMinute
      const rows = groupIds
        .map((id) => {
          const st = statusAt(groupById, id, m, scheduleDay)
          return `<div><strong>${groupLabel(id)}</strong> — ${st ? STATUS[st as keyof typeof STATUS] || st : '—'}</div>`
        })
        .join('')
      const title = [props.street, props.house].filter(Boolean).join(', ')
      popupRef.current
        .setLngLat(event.lngLat)
        .setHTML(
          `<div class="space-y-1"><div class="font-semibold">${title || 'Обʼєкт'}</div><div class="text-muted">${props.city || ''}</div>${rows}<div class="text-xs text-muted">${clockLabel(m)}</div></div>`,
        )
        .addTo(map)
      if (props.city && props.street) {
        void fetch(
          `/api/street-outages?city=${encodeURIComponent(String(props.city))}&street=${encodeURIComponent(String(props.street))}`,
        )
          .then((r) => r.json())
          .then((data) => {
            if (!data?.ok && !data?.houses) return
            const houses = Array.isArray(data.houses) ? data.houses : []
            const active = houses.filter((h: { active?: boolean }) => h.active)
            if (!active.length) return
            const extra = active
              .slice(0, 12)
              .map((h: { house?: string; reason?: string }) => `${h.house || '?'}: ${h.reason || 'уточнення'}`)
              .join('<br/>')
            const root = popupRef.current?.getElement()?.querySelector('.maplibregl-popup-content')
            if (root) {
              const div = document.createElement('div')
              div.className = 'mt-2 border-t border-line pt-2 text-xs text-red-700'
              div.innerHTML = `<strong>Live ДТЕК</strong><br/>${extra}`
              root.appendChild(div)
            }
          })
          .catch(() => undefined)
      }
    })

    return () => {
      map.remove()
      mapRef.current = null
      setMapReady(false)
    }
    // intentionally once after city load
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [city])

  useEffect(() => {
    if (!mapReady) return
    void syncVisiblePlaces()
    const map = mapRef.current
    if (!map) return
    const onMove = () => {
      void syncVisiblePlaces()
    }
    map.on('moveend', onMove)
    map.on('zoomend', onMove)
    return () => {
      map.off('moveend', onMove)
      map.off('zoomend', onMove)
    }
  }, [mapReady, syncVisiblePlaces])

  useEffect(() => {
    applyFilter()
  }, [applyFilter, buildings, streets])

  useEffect(() => {
    if (scheduleDay === 'tomorrow') return
    const id = window.setInterval(() => setTick((n) => n + 1), 30_000)
    return () => clearInterval(id)
  }, [scheduleDay])

  useEffect(() => {
    const id = window.setInterval(async () => {
      try {
        const meta = await fetch('/api/schedule-meta', { cache: 'no-store' }).then((r) => r.json())
        if (!city) return
        if (meta.today !== city.today || meta.updatedAt !== city.updatedAt) {
          const fresh = await fetch('/api/city', { cache: 'no-store' }).then((r) => r.json())
          if (fresh.today === meta.today && fresh.updatedAt === meta.updatedAt) {
            window.location.reload()
          }
        }
      } catch {
        // ignore
      }
    }, 60_000)
    return () => clearInterval(id)
  }, [city])

  useEffect(() => {
    const map = mapRef.current
    if (!map || !mapReady) return
    const bounds = map.getBounds()
    const counts = new globalThis.Map<string, number>()
    for (const feature of [...buildings, ...streets]) {
      const id = String(feature.properties?.group || '')
      if (!id) continue
      const coords = feature.geometry?.coordinates?.[0] as number[][] | undefined
      if (!coords?.length) continue
      let lng = 0
      let lat = 0
      for (const point of coords) {
        lng += point[0]
        lat += point[1]
      }
      lng /= coords.length
      lat /= coords.length
      if (
        lng >= bounds.getWest() &&
        lng <= bounds.getEast() &&
        lat >= bounds.getSouth() &&
        lat <= bounds.getNorth()
      ) {
        counts.set(id, (counts.get(id) || 0) + 1)
      }
    }
    setViewportCounts(counts)
  }, [buildings, streets, mapReady, tick, minute])

  function focusPlace(id: string) {
    setActivePlaceId(id)
    localStorage.setItem(PLACE_KEY, id)
    const place = placeById.get(id)
    const map = mapRef.current
    if (place && map) {
      map.flyTo({ center: place.center, zoom: place.zoom, essential: true })
    }
    void syncVisiblePlaces()
  }

  function toggleGroup(id: string) {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function jumpToNow() {
    setFollowNow(true)
    setSelectedMinute(snapMinute(nowMinute()))
    setScheduleDay('today')
  }

  function onHorizonChange(value: number) {
    setFollowNow(false)
    setSelectedMinute(snapMinute(value * STEP_MIN))
  }

  function nudge(dir: -1 | 1) {
    const ids = selected.size
      ? [...selected]
      : groups.filter((g) => (g.onMap || 0) > 0).map((g) => g.id)
    const marks = transitionMinutes(ids, groupById, scheduleDay)
    const current = snapMinute(scheduleDay === 'tomorrow' ? selectedMinute : followNow ? nowMinute() : selectedMinute)
    setFollowNow(false)
    if (!marks.length) {
      setSelectedMinute(snapMinute(current + dir * STEP_MIN))
      return
    }
    if (dir > 0) {
      const next = marks.find((m) => m > current)
      if (next != null) setSelectedMinute(snapMinute(next))
    } else {
      const prev = [...marks].reverse().find((m) => m < current)
      if (prev != null) setSelectedMinute(snapMinute(prev))
    }
  }

  const sortedGroups = useMemo(() => {
    return [...groups].sort((a, b) => {
      if (filterOn) {
        const al = groupIsLit(groupById, a.id, minute, scheduleDay) ? 1 : 0
        const bl = groupIsLit(groupById, b.id, minute, scheduleDay) ? 1 : 0
        if (al !== bl) return bl - al
      }
      const av = viewportCounts.get(a.id) || 0
      const bv = viewportCounts.get(b.id) || 0
      if (av !== bv) return bv - av
      return (b.houses || 0) - (a.houses || 0)
    })
  }, [filterOn, groupById, groups, minute, scheduleDay, viewportCounts])

  const litGroups = sortedGroups.filter((g) => groupIsLit(groupById, g.id, minute, scheduleDay))

  const addressHits = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (q.length < 2) return []
    const seen = new Set<string>()
    const rows: { label: string; lng: number; lat: number }[] = []
    for (const feature of buildings) {
      const props = feature.properties || {}
      const street = String(props.street || '')
      const house = String(props.house || '')
      if (!street || !house) continue
      const label = `${street}, ${house}`
      if (!label.toLowerCase().includes(q)) continue
      const key = `${props.placeId}\n${street}\n${house}`
      if (seen.has(key)) continue
      seen.add(key)
      const ring = feature.geometry?.coordinates?.[0] as number[][] | undefined
      if (!ring?.length) continue
      let lng = 0
      let lat = 0
      for (const p of ring) {
        lng += p[0]
        lat += p[1]
      }
      rows.push({ label, lng: lng / ring.length, lat: lat / ring.length })
      if (rows.length >= 12) break
    }
    return rows
  }, [buildings, search])

  if (error) {
    return <div className="flex h-dvh items-center justify-center p-6 text-center text-red-700">{error}</div>
  }
  if (!city) {
    return <div className="flex h-dvh items-center justify-center text-muted">Завантаження карти…</div>
  }

  const dayIso = scheduleDay === 'tomorrow' ? city.tomorrow : city.today
  const horizonStep = Math.min(DAY_STEPS - 1, Math.floor(minute / STEP_MIN))
  const summary = `${city.matchedBuildings.toLocaleString('uk')} будинків` +
    (city.matchedStreets ? ` · ${city.matchedStreets.toLocaleString('uk')} вулиць` : '') +
    ` на карті з ${city.dtekHouses.toLocaleString('uk')} адрес ДТЕК.`

  const panel = (
    <>
      <div className="flex items-center justify-between px-4 pt-3">
        <p className="m-0 text-[11px] font-bold uppercase tracking-[0.08em] text-muted">ДТЕК ДнЕМ</p>
        <button
          type="button"
          className="text-2xl leading-none text-muted md:hidden"
          aria-label="Закрити"
          onClick={() => setPanelOpen(false)}
        >
          ×
        </button>
      </div>
      <header className="space-y-2 px-4 pb-2 pt-2">
        <label className="flex flex-col gap-1">
          <span className="text-[11px] font-bold uppercase tracking-[0.06em] text-muted">Населений пункт</span>
          <select
            className="w-full rounded-[10px] border border-line bg-white px-2.5 py-2 text-lg font-semibold"
            value={activePlaceId}
            onChange={(e) => focusPlace(e.target.value)}
          >
            {places.map((place) => (
              <option key={place.id} value={place.id}>
                {place.label}
              </option>
            ))}
          </select>
        </label>
        <div className="flex gap-2">
          <button
            type="button"
            className={`flex-1 rounded-lg border px-2 py-1.5 text-sm font-semibold ${
              scheduleDay === 'today' ? 'border-ink bg-ink text-white' : 'border-line bg-white'
            }`}
            onClick={() => setScheduleDay('today')}
          >
            Сьогодні
          </button>
          <button
            type="button"
            disabled={!city.hasTomorrow}
            className={`flex-1 rounded-lg border px-2 py-1.5 text-sm font-semibold disabled:cursor-not-allowed disabled:opacity-40 ${
              scheduleDay === 'tomorrow' ? 'border-ink bg-ink text-white' : 'border-line bg-white'
            }`}
            onClick={() => {
              setScheduleDay('tomorrow')
              setFollowNow(false)
            }}
          >
            Завтра
          </button>
        </div>
        <p className="m-0 text-sm text-muted">
          {dayIso
            ? `Графік на ${formatScheduleDay(dayIso)}${city.updatedAt ? ` · оновлено ${city.updatedAt}` : ''}`
            : 'Графік: дата невідома'}
        </p>
        <p className="m-0 text-sm text-muted">{summary}</p>
      </header>

      <div className="space-y-2 border-y border-line px-4 py-3">
        <div className="flex items-center justify-between gap-2">
          <label className="flex items-center gap-2 text-sm font-medium">
            <input type="checkbox" checked={filterOn} onChange={(e) => setFilterOn(e.target.checked)} />
            Де є світло
          </label>
          <button
            type="button"
            className="rounded-lg border border-line bg-white px-2 py-1 text-sm font-semibold"
            onClick={jumpToNow}
            title="До поточного часу"
          >
            {clockLabel(minute)}
          </button>
        </div>
        <div className="flex items-center gap-2">
          <button type="button" className="rounded-lg border border-line px-2 py-1 font-bold" onClick={() => nudge(-1)}>
            −
          </button>
          <input
            type="range"
            min={0}
            max={DAY_STEPS - 1}
            step={1}
            value={horizonStep}
            className="w-full"
            aria-label="Час на графіку"
            onChange={(e) => onHorizonChange(Number(e.target.value))}
          />
          <button type="button" className="rounded-lg border border-line px-2 py-1 font-bold" onClick={() => nudge(1)}>
            +
          </button>
        </div>
        <div className="flex justify-between text-xs text-muted">
          <span>00:00</span>
          <span>{relativeLabel(minute, nowMinute())}</span>
          <span>23:50</span>
        </div>
      </div>

      <div className="flex gap-2 px-4 py-2">
        <div className="relative min-w-0 flex-1">
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Вулиця або дім"
            className="w-full rounded-[10px] border border-line bg-white px-2.5 py-2 text-sm"
          />
          {addressHits.length > 0 && (
            <ul className="absolute z-20 mt-1 max-h-48 w-full overflow-auto rounded-lg border border-line bg-white shadow">
              {addressHits.map((hit) => (
                <li key={`${hit.label}-${hit.lng}`}>
                  <button
                    type="button"
                    className="block w-full px-3 py-2 text-left text-sm hover:bg-page"
                    onClick={() => {
                      mapRef.current?.flyTo({ center: [hit.lng, hit.lat], zoom: 17, essential: true })
                      setSearch('')
                    }}
                  >
                    {hit.label}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
        <button
          type="button"
          className="rounded-[10px] border border-line bg-white px-3 text-sm font-semibold"
          onClick={() => {
            setSelected(new Set())
            setFilterOn(true)
            setSearch('')
            jumpToNow()
          }}
        >
          Усі
        </button>
      </div>

      <ul className="m-0 min-h-0 flex-1 list-none overflow-y-auto p-0">
        {sortedGroups.map((group) => {
          const lit = groupIsLit(groupById, group.id, minute, scheduleDay)
          const inView = (viewportCounts.get(group.id) || 0) > 0
          const dim = (filterOn && !lit) || !inView
          const windows = lightWindows(group, scheduleDay)
          return (
            <li key={group.id} className={`border-b border-line ${dim ? 'opacity-45' : ''}`}>
              <button
                type="button"
                className={`flex w-full items-center gap-3 px-4 py-3 text-left ${selected.has(group.id) ? 'bg-stone-100' : ''}`}
                onClick={() => toggleGroup(group.id)}
              >
                <span className="h-3 w-3 shrink-0 rounded-full" style={{ background: group.color }} />
                <span className="min-w-0 flex-1">
                  <span className="block font-semibold">{groupLabel(group.id)}</span>
                  <span className="block text-xs text-muted">
                    {group.houses.toLocaleString('uk')} адрес · у кадрі {viewportCounts.get(group.id) || 0}
                  </span>
                </span>
                <span className={`text-xs font-semibold ${lit ? 'text-yes' : 'text-muted'}`}>
                  {lit ? 'світло' : statusAt(groupById, group.id, minute, scheduleDay) || '—'}
                </span>
              </button>
              {windows.length > 0 && (
                <details className="px-4 pb-3">
                  <summary className="cursor-pointer text-xs text-muted">Інтервали світла</summary>
                  <div className="mt-2 flex flex-wrap gap-1">
                    {windows.map((slot) => (
                      <button
                        key={`${group.id}-${slot.start}`}
                        type="button"
                        className="rounded-md border border-line bg-white px-2 py-0.5 text-xs"
                        onClick={() => {
                          setFollowNow(false)
                          setSelectedMinute(snapMinute(slot.start))
                        }}
                      >
                        {clockLabel(slot.start)}–{clockLabel(slot.end)}
                      </button>
                    ))}
                  </div>
                  <div className="mt-2 flex h-2 overflow-hidden rounded bg-stone-200">
                    {Array.from({ length: 48 }, (_, half) => {
                      const st = statusAt(groupById, group.id, half * 30, scheduleDay)
                      const bg = st === 'yes' ? 'bg-yes' : st === 'maybe' ? 'bg-maybe' : 'bg-transparent'
                      return <span key={half} className={`min-w-0 flex-1 ${bg}`} />
                    })}
                  </div>
                </details>
              )}
            </li>
          )
        })}
      </ul>
    </>
  )

  return (
    <div className="relative h-dvh md:grid md:grid-cols-[320px_1fr]">
      <aside
        className={`fixed inset-y-0 left-0 z-30 flex w-[min(100%,320px)] flex-col border-r border-line bg-panel transition-transform md:static md:translate-x-0 ${
          panelOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        {panel}
      </aside>
      {panelOpen && (
        <button
          type="button"
          className="fixed inset-0 z-20 bg-black/30 md:hidden"
          aria-label="Закрити панель"
          onClick={() => setPanelOpen(false)}
        />
      )}

      <div ref={mapNode} className="h-full min-h-dvh w-full md:min-h-0" />

      <button
        type="button"
        className="fixed bottom-[calc(7.5rem+env(safe-area-inset-bottom))] right-3 z-20 rounded-full border border-line bg-panel px-4 py-2 text-sm font-semibold shadow md:hidden"
        onClick={() => setPanelOpen(true)}
      >
        Групи
      </button>

      <div className="fixed inset-x-0 bottom-0 z-20 space-y-2 border-t border-line bg-dock p-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] backdrop-blur md:hidden">
        <select
          className="w-full rounded-[10px] border border-line bg-white px-2.5 py-2 text-base font-semibold"
          value={activePlaceId}
          onChange={(e) => focusPlace(e.target.value)}
        >
          {places.map((place) => (
            <option key={place.id} value={place.id}>
              {place.label}
            </option>
          ))}
        </select>
        <div className="flex items-center gap-2">
          <button type="button" className="rounded-lg border border-line px-2 py-1 font-bold" onClick={() => nudge(-1)}>
            −
          </button>
          <input
            type="range"
            min={0}
            max={DAY_STEPS - 1}
            value={horizonStep}
            className="w-full"
            onChange={(e) => onHorizonChange(Number(e.target.value))}
          />
          <button type="button" className="rounded-lg border border-line px-2 py-1 font-bold" onClick={() => nudge(1)}>
            +
          </button>
          <button type="button" className="rounded-lg border border-line px-2 py-1 text-sm font-semibold" onClick={jumpToNow}>
            {clockLabel(minute)}
          </button>
        </div>
        {city.hasTomorrow && (
          <div className="flex gap-2">
            <button
              type="button"
              className={`flex-1 rounded-lg border px-2 py-1 text-xs font-semibold ${scheduleDay === 'today' ? 'border-ink bg-ink text-white' : 'border-line'}`}
              onClick={() => setScheduleDay('today')}
            >
              Сьогодні
            </button>
            <button
              type="button"
              className={`flex-1 rounded-lg border px-2 py-1 text-xs font-semibold ${scheduleDay === 'tomorrow' ? 'border-ink bg-ink text-white' : 'border-line'}`}
              onClick={() => {
                setScheduleDay('tomorrow')
                setFollowNow(false)
              }}
            >
              Завтра
            </button>
          </div>
        )}
        <div className="flex flex-wrap gap-1">
          {litGroups.slice(0, 12).map((group) => (
            <button
              key={group.id}
              type="button"
              className="rounded-full border border-line bg-white px-2 py-0.5 text-xs font-semibold"
              style={{ borderColor: group.color }}
              onClick={() => toggleGroup(group.id)}
            >
              {groupLabel(group.id)}
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}
