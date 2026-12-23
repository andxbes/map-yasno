'use client'

import * as maplibre from 'maplibre-gl'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import ThemeToggle from '@/components/ThemeToggle'
import {
  DAY_STEPS,
  PLACE_KEY,
  STEP_MIN,
  STATUS,
  type Group,
  activeSlots,
  alignCitySchedule,
  clockLabel,
  formatDurationUk,
  formatLightHoursBadge,
  formatScheduleDay,
  groupIsLit,
  groupLabel,
  layerFilter,
  lightMinutes,
  lightWindows,
  matchColor,
  nowMinute,
  relativeLabel,
  snapMinute,
  sortGroupsByReplacement,
  statusAt,
  transitionMinutes,
  withDistinctGroupColors,
} from '@/lib/map/schedule'
import {
  THEME_EVENT,
  mapStyleUrl,
  resolveTheme,
  type ThemeChangeDetail,
} from '@/lib/theme'

/** Sidebar city select, CSV, and address search share this height. */
const SIDEBAR_CONTROL_H = 'h-[38px]'
/** Same gap between a field and the control beside it. */
const SIDEBAR_FIELD_GAP = 'gap-2'
/** Side inset matches the gap between controls. */
const SIDEBAR_PAD_X = 'px-2'
/** Native select arrow sits on the right edge; we draw our own with the same inset as the label. */
const PLACE_SELECT_CLASS =
  'w-full appearance-none rounded-[10px] border border-line bg-surface py-0 pl-2.5 pr-8 font-semibold'

type GroupSortMode = 'default' | 'replace'

function GroupSortIcon() {
  return (
    <svg viewBox="0 0 16 16" className="h-4 w-4" aria-hidden>
      <path
        d="M3 4.5h10M5 8h6M7 11.5h2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
    </svg>
  )
}

function PlaceSelectChevron() {
  return (
    <span
      aria-hidden
      className="pointer-events-none absolute inset-y-0 right-2.5 flex items-center text-ink"
    >
      <svg viewBox="0 0 12 12" className="h-3 w-3" fill="none" stroke="currentColor" strokeWidth="1.6">
        <path d="M2.5 4.5 6 8 9.5 4.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </span>
  )
}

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

type PlacePack = {
  features: Feature[]
  streets: Feature[]
  streetsReady?: boolean
  buildingsReady?: boolean
}

type LoadPhase = 'manifest' | 'basemap' | 'places' | 'ready'

/** MapLibre compact attribution starts expanded (`compact-show`); keep only the “i” until click. */
function collapseCompactAttribution(map: MapLibreMap) {
  const el = map.getContainer().querySelector('.maplibregl-ctrl-attrib')
  if (!el || el.classList.contains('maplibregl-attrib-empty')) return false
  el.classList.add('maplibregl-compact')
  el.classList.remove('maplibregl-compact-show')
  return true
}

const LOAD_PHASE_HINT: Record<LoadPhase, string> = {
  manifest: 'Маніфест…',
  basemap: 'Підложка карти…',
  places: 'Адреси…',
  ready: '',
}

/** Halo so group labels stay readable on the day-chart row background. */
const GROUP_TEXT_SHADOW =
  '[text-shadow:0_0_1px_var(--panel)] dark:[text-shadow:0_0_2px_var(--panel),0_0_4px_var(--panel),0_1px_1px_var(--panel)]'

type LiveHouseRow = {
  house?: string
  active?: boolean
  subType?: string | null
  start?: string | null
  end?: string | null
  groups?: string[]
}

type StreetOutagesPayload = {
  ok?: boolean
  houses?: Record<string, LiveHouseRow> | LiveHouseRow[]
  aliases?: string[]
  activeCount?: number
  houseCount?: number
  updateTimestamp?: string | null
  cached?: boolean
  error?: string
  blocked?: boolean
  geoBlocked?: boolean
}

function bboxOverlaps(a: number[], b: number[]) {
  return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1]
}

function escapeHtml(value: unknown) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function normHouseClient(value: unknown) {
  return String(value || '')
    .toUpperCase()
    .replace(/\s+/g, '')
    .replace(/[.\-_/]/g, '')
    .replace(/A/g, 'А')
    .replace(/B/g, 'В')
    .replace(/C/g, 'С')
    .replace(/E/g, 'Е')
    .replace(/H/g, 'Н')
    .replace(/I/g, 'І')
    .replace(/K/g, 'К')
    .replace(/M/g, 'М')
    .replace(/O/g, 'О')
    .replace(/P/g, 'Р')
    .replace(/T/g, 'Т')
    .replace(/X/g, 'Х')
}

function buildingKey(feature: Feature) {
  const p = feature.properties || {}
  return `${p.placeId || ''}\n${p.street || ''}\n${p.house || ''}`
}

function ringCentroid(ring: number[][] | undefined) {
  if (!Array.isArray(ring) || !ring.length) return null
  let lng = 0
  let lat = 0
  let n = 0
  for (const pt of ring) {
    if (!Array.isArray(pt) || pt.length < 2) continue
    lng += Number(pt[0])
    lat += Number(pt[1])
    n += 1
  }
  if (!n) return null
  return { lng: lng / n, lat: lat / n }
}

function featureCentroid(feature: Feature) {
  const geometry = feature?.geometry
  if (!geometry) return null
  if (geometry.type === 'Polygon') return ringCentroid(geometry.coordinates?.[0] as number[][] | undefined)
  if (geometry.type === 'MultiPolygon') {
    return ringCentroid((geometry.coordinates?.[0] as number[][][] | undefined)?.[0])
  }
  return null
}

function extendBounds(bounds: maplibre.LngLatBounds, geometry: Feature['geometry']) {
  if (!geometry) return
  if (geometry.type === 'Polygon' || geometry.type === 'MultiPolygon') {
    const rings =
      geometry.type === 'Polygon'
        ? [geometry.coordinates?.[0] || []]
        : (geometry.coordinates || []).map((poly) => (poly as number[][][])[0] || [])
    for (const ring of rings) {
      for (const point of ring as number[][]) {
        if (Array.isArray(point) && point.length >= 2) bounds.extend([point[0], point[1]])
      }
    }
  } else if ((geometry as { type?: string }).type === 'LineString') {
    for (const point of ((geometry as { coordinates?: number[][] }).coordinates as number[][]) || []) {
      if (Array.isArray(point) && point.length >= 2) bounds.extend([point[0], point[1]])
    }
  }
}

function LightFilterButton({ on, onToggle }: { on: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      className={`inline-flex h-7 w-7 items-center justify-center rounded-md border cursor-pointer ${
        on
          ? 'border-amber-600 bg-amber-300 text-amber-950 dark:border-amber-400/70 dark:bg-amber-400/15 dark:text-amber-400'
          : 'border-line bg-surface text-muted'
      }`}
      title="Де є світло"
      aria-label="Де є світло"
      aria-pressed={on}
      onClick={onToggle}
    >
      <svg viewBox="0 0 32 32" className="h-5 w-5" aria-hidden="true">
        <path
          d="M16 4.2c-4 0-7.2 3.15-7.2 7.05 0 2.45 1.25 4.6 3.2 5.85.5.32.85.8.85 1.35v.75h6.3v-.75c0-.55.35-1.03.85-1.35 1.95-1.25 3.2-3.4 3.2-5.85C23.2 7.35 20 4.2 16 4.2Z"
          fill={on ? 'currentColor' : 'none'}
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinejoin="round"
        />
        <path
          d="M12.9 20.2h6.2M13.4 22.1h5.2M14.1 24h3.8"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
        />
        {on ? <circle cx="16" cy="10.6" r="1.45" className="fill-amber-50 dark:fill-amber-100" /> : null}
        {on ? null : (
          <path
            d="M8 8.2 24 24.2"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
          />
        )}
      </svg>
    </button>
  )
}

function contrastOnHex(hex: string): string {
  const raw = String(hex || '').replace('#', '')
  if (raw.length < 6) return '#fffcf7'
  const r = Number.parseInt(raw.slice(0, 2), 16)
  const g = Number.parseInt(raw.slice(2, 4), 16)
  const b = Number.parseInt(raw.slice(4, 6), 16)
  const y = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255
  return y > 0.55 ? '#1c1917' : '#fffcf7'
}

function housesRecord(raw: StreetOutagesPayload['houses']): Record<string, LiveHouseRow> {
  if (!raw) return {}
  if (Array.isArray(raw)) {
    const out: Record<string, LiveHouseRow> = {}
    for (const row of raw) {
      const key = String(row.house || '')
      if (key) out[key] = row
    }
    return out
  }
  return raw
}

function lookupLiveHouse(payload: StreetOutagesPayload | null, house: unknown) {
  const houses = housesRecord(payload?.houses)
  if (!payload || house == null || house === '') return null
  const exact = houses[String(house)]
  if (exact) return exact
  const want = normHouseClient(house)
  for (const [key, row] of Object.entries(houses)) {
    if (normHouseClient(key) === want) return row
  }
  return null
}

function isStreetFeature(props: Record<string, unknown>) {
  return props.kind === 'street' || !props.house
}

/** Group of the clicked polygon. A street click covers the whole street, not one segment group. */
function clickedGroupId(props: Record<string, unknown>) {
  if (isStreetFeature(props)) return ''
  return String(props.group || '')
}

function rowHasGroup(row: LiveHouseRow | null | undefined, groupId: string) {
  if (!groupId) return true
  const groups = Array.isArray(row?.groups) ? row.groups.map(String) : []
  return groups.includes(groupId)
}

export default function MapApp() {
  const mapNode = useRef<HTMLDivElement | null>(null)
  const mapRef = useRef<MapLibreMap | null>(null)
  const popupRef = useRef<MapLibrePopup | null>(null)
  const placeCache = useRef<globalThis.Map<string, PlacePack>>(new globalThis.Map())
  const placeLoading = useRef<globalThis.Map<string, Promise<void>>>(new globalThis.Map())
  const visiblePlaceIds = useRef(new Set<string>())
  const popupSeqRef = useRef(0)
  const outageHouseIndexRef = useRef(
    new globalThis.Map<string, { feature: Feature; lng: number; lat: number }>(),
  )
  const showFeaturePopupRef = useRef<
    ((feature: Feature, lngLat: maplibre.LngLatLike) => void) | null
  >(null)
  const selectedRef = useRef(new Set<string>())
  const filterOnRef = useRef(true)
  const scheduleDayRef = useRef<'today' | 'tomorrow'>('today')
  const followNowRef = useRef(true)
  const selectedMinuteRef = useRef(0)
  const groupByIdRef = useRef(new globalThis.Map<string, Group>())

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
  const [groupSort, setGroupSort] = useState<GroupSortMode>('default')
  const [buildings, setBuildings] = useState<Feature[]>([])
  const [streets, setStreets] = useState<Feature[]>([])
  const [viewportCounts, setViewportCounts] = useState<globalThis.Map<string, number>>(new globalThis.Map())
  const [mapReady, setMapReady] = useState(false)
  const [styleLoaded, setStyleLoaded] = useState(false)
  const [loadPhase, setLoadPhase] = useState<LoadPhase>('basemap')
  const installOverlaysRef = useRef<(() => void) | null>(null)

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

  selectedRef.current = selected
  filterOnRef.current = filterOn
  scheduleDayRef.current = scheduleDay
  followNowRef.current = followNow
  selectedMinuteRef.current = selectedMinute
  groupByIdRef.current = groupById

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

  const loadPlaceChunk = useCallback(async (id: string, opts: { buildings?: boolean } = {}) => {
    const wantBuildings = opts.buildings !== false
    const existing = placeCache.current.get(id)
    if (existing?.streetsReady && (!wantBuildings || existing.buildingsReady)) return
    const key = `${id}:${wantBuildings ? 'full' : 'streets'}`
    if (placeLoading.current.has(key)) return placeLoading.current.get(key)
    const job = (async () => {
      // Streets first (~smaller) so the map becomes usable before 3MB of building polygons.
      if (!existing?.streetsReady) {
        const res = await fetch(`/api/places/${id}?part=streets`)
        if (!res.ok) throw new Error(`place ${id} streets`)
        const data = await res.json()
        placeCache.current.set(id, {
          features: existing?.features || [],
          streets: Array.isArray(data.streets) ? data.streets : [],
          streetsReady: true,
          buildingsReady: existing?.buildingsReady || false,
        })
        if (visiblePlaceIds.current.has(id) || visiblePlaceIds.current.size === 0) {
          publishVisible()
        }
      }
      if (wantBuildings && !placeCache.current.get(id)?.buildingsReady) {
        const res = await fetch(`/api/places/${id}?part=buildings`)
        if (!res.ok) throw new Error(`place ${id} buildings`)
        const data = await res.json()
        const prev = placeCache.current.get(id)
        placeCache.current.set(id, {
          features: Array.isArray(data.features) ? data.features : [],
          streets: prev?.streets || [],
          streetsReady: true,
          buildingsReady: true,
        })
        if (visiblePlaceIds.current.has(id)) publishVisible()
      }
    })().finally(() => placeLoading.current.delete(key))
    placeLoading.current.set(key, job)
    return job
  }, [publishVisible])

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
    const color = matchColor(selected, groups, resolveTheme() === 'light' ? '#57534e' : '#a8a29e')
    for (const id of ['buildings', 'buildings-line', 'streets', 'streets-outline']) {
      if (!map.getLayer(id)) continue
      map.setFilter(id, filter as maplibre.FilterSpecification)
      if (id === 'buildings' || id === 'streets') {
        map.setPaintProperty(id, 'fill-color', color as never)
      } else if (id === 'buildings-line' || id === 'streets-outline') {
        map.setPaintProperty(id, 'line-color', color as never)
      }
    }
    // Live outage overlay sits above the schedule layers and must obey the same
    // "Де є світло" / selected-group filter, otherwise hidden houses pop back in.
    for (const id of ['outage-hl-fill', 'outage-hl-line', 'outage-hl-dot', 'outage-hl-text']) {
      if (!map.getLayer(id)) continue
      map.setFilter(id, filter as maplibre.FilterSpecification)
    }
  }, [filterOn, groupById, groups, minute, scheduleDay, selected])

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const res = await fetch('/api/city', { cache: 'no-store' })
        if (!res.ok) {
          throw new Error('Немає map.json — в адмінці натисніть «Побудувати карту» (або redo груп)')
        }
        const data = (await res.json()) as CityManifest
        if (cancelled) return
        setCity(
          alignCitySchedule({
            ...data,
            groups: withDistinctGroupColors(
              Array.isArray(data.groups) ? data.groups : [],
              resolveTheme(),
            ),
          }),
        )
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

  // Prefetch active settlement: streets ASAP (usable map), buildings in background.
  useEffect(() => {
    if (!city || !activePlaceId) return
    const split =
      Boolean(city.splitPlaces) ||
      (city.places || []).some((p) => Array.isArray(p.bbox) && p.bbox.length === 4)
    if (!split) return
    void (async () => {
      await loadPlaceChunk(activePlaceId, { buildings: false }).catch(() => undefined)
      void loadPlaceChunk(activePlaceId, { buildings: true }).catch(() => undefined)
    })()
  }, [city, activePlaceId, loadPlaceChunk])

  // Start MapLibre immediately (parallel with /api/city); DTEK layers come later.
  useEffect(() => {
    if (!mapNode.current || mapRef.current) return
    // Next/webpack often breaks the default worker resolve path.
    maplibre.setWorkerUrl('/maplibre-gl-worker.mjs')
    let basemapUrl = mapStyleUrl(resolveTheme())
    const map = new maplibre.Map({
      container: mapNode.current,
      style: basemapUrl,
      center: [34.61, 48.52],
      zoom: 12,
      attributionControl: { compact: true },
    })
    map.addControl(new maplibre.NavigationControl({ visualizePitch: true }), 'top-right')
    mapRef.current = map
    let attribCollapsed = false
    const collapseAttribOnce = () => {
      if (attribCollapsed) return
      if (collapseCompactAttribution(map)) attribCollapsed = true
    }
    collapseAttribOnce()
    map.on('sourcedata', collapseAttribOnce)

    const hideBasemapBuildings = () => {
      for (const layer of map.getStyle().layers || []) {
        if (layer['source-layer'] === 'building' || /building/i.test(layer.id)) {
          map.setLayoutProperty(layer.id, 'visibility', 'none')
        }
      }
    }

    const installOverlayLayers = () => {
      hideBasemapBuildings()
      if (!map.getSource('streets')) {
        map.addSource('streets', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } })
      }
      if (!map.getSource('buildings')) {
        map.addSource('buildings', {
          type: 'geojson',
          data: { type: 'FeatureCollection', features: [] },
        })
      }
      if (!map.getSource('outage-hl')) {
        map.addSource('outage-hl', {
          type: 'geojson',
          data: { type: 'FeatureCollection', features: [] },
        })
      }
      if (!map.getSource('outage-hl-labels')) {
        map.addSource('outage-hl-labels', {
          type: 'geojson',
          data: { type: 'FeatureCollection', features: [] },
        })
      }
      const light = resolveTheme() === 'light'
      const fallback = light ? '#57534e' : '#a8a29e'
      if (!map.getLayer('streets')) {
        map.addLayer({
          id: 'streets',
          type: 'fill',
          source: 'streets',
          paint: {
            'fill-color': fallback,
            'fill-opacity': light ? ['case', ['get', 'multi'], 0.42, 0.58] : ['case', ['get', 'multi'], 0.18, 0.28],
          },
        })
      }
      if (!map.getLayer('streets-outline')) {
        map.addLayer({
          id: 'streets-outline',
          type: 'line',
          source: 'streets',
          paint: {
            'line-color': fallback,
            'line-width': light ? 1.5 : 1,
            'line-opacity': light ? 0.9 : 0.5,
          },
        })
      }
      if (!map.getLayer('buildings')) {
        map.addLayer({
          id: 'buildings',
          type: 'fill',
          source: 'buildings',
          paint: {
            'fill-color': fallback,
            'fill-opacity': light ? ['case', ['get', 'multi'], 0.72, 0.84] : ['case', ['get', 'multi'], 0.42, 0.55],
          },
        })
      }
      if (!map.getLayer('buildings-line')) {
        map.addLayer({
          id: 'buildings-line',
          type: 'line',
          source: 'buildings',
          paint: {
            'line-color': fallback,
            'line-width': light ? 1.5 : 1,
            'line-opacity': light ? 0.95 : 0.7,
          },
        })
      }
      if (!map.getLayer('outage-hl-fill')) {
        map.addLayer({
          id: 'outage-hl-fill',
          type: 'fill',
          source: 'outage-hl',
          paint: { 'fill-color': '#dc2626', 'fill-opacity': 0.45 },
        })
      }
      if (!map.getLayer('outage-hl-line')) {
        map.addLayer({
          id: 'outage-hl-line',
          type: 'line',
          source: 'outage-hl',
          paint: { 'line-color': '#7f1d1d', 'line-width': 3.2, 'line-opacity': 1 },
        })
      }
      if (!map.getLayer('outage-hl-dot')) {
        map.addLayer({
          id: 'outage-hl-dot',
          type: 'circle',
          source: 'outage-hl-labels',
          paint: {
            'circle-radius': 7,
            'circle-color': '#fecaca',
            'circle-stroke-color': '#7f1d1d',
            'circle-stroke-width': 2,
          },
        })
      }
      if (!map.getLayer('outage-hl-text')) {
        map.addLayer({
          id: 'outage-hl-text',
          type: 'symbol',
          source: 'outage-hl-labels',
          layout: {
            'text-field': ['get', 'house'],
            'text-size': 12,
            'text-font': ['Noto Sans Bold', 'Open Sans Bold', 'Arial Unicode MS Bold'],
            'text-offset': [0, 1.15],
            'text-anchor': 'top',
            'text-allow-overlap': true,
            'text-ignore-placement': true,
          },
          paint: {
            'text-color': '#7f1d1d',
            'text-halo-color': '#fff7ed',
            'text-halo-width': 1.6,
          },
        })
      }
    }

    const restoreOverlayData = () => {
      publishVisible()
      // filters/colors re-applied by the applyFilter effect when mapReady flips
    }

    const clearOutageHighlight = () => {
      outageHouseIndexRef.current = new globalThis.Map()
      const empty = { type: 'FeatureCollection', features: [] as never[] }
      if (map.getSource('outage-hl')) {
        ;(map.getSource('outage-hl') as maplibre.GeoJSONSource).setData(empty as never)
      }
      if (map.getSource('outage-hl-labels')) {
        ;(map.getSource('outage-hl-labels') as maplibre.GeoJSONSource).setData(empty as never)
      }
    }

    const scheduleMinuteNow = () => {
      const day = scheduleDayRef.current
      return day === 'tomorrow'
        ? snapMinute(selectedMinuteRef.current)
        : followNowRef.current
          ? nowMinute()
          : selectedMinuteRef.current
    }

    const featureShownOnMap = (feature: Feature) => {
      const group = String(feature.properties?.group || '')
      if (!group) return false
      if (selectedRef.current.size && !selectedRef.current.has(group)) return false
      if (
        filterOnRef.current &&
        !groupIsLit(groupByIdRef.current, group, scheduleMinuteNow(), scheduleDayRef.current)
      ) {
        return false
      }
      return true
    }

    const paintOutageHighlight = (
      payload: StreetOutagesPayload,
      placeId: unknown,
      groupId: string,
    ) => {
      if (!map.getSource('outage-hl')) return [] as Feature[]
      const aliases = new Set((payload.aliases || []).map((name) => String(name)))
      const activeHouses = new Set<string>()
      for (const [house, row] of Object.entries(housesRecord(payload.houses))) {
        if (row?.active) activeHouses.add(normHouseClient(house))
      }
      if (!aliases.size || !activeHouses.size) {
        clearOutageHighlight()
        return []
      }
      const pooled: Feature[] = []
      for (const pack of placeCache.current.values()) pooled.push(...pack.features)
      const features = pooled.filter((feature) => {
        const props = feature.properties || {}
        if (props.kind === 'street') return false
        if (placeId && props.placeId && props.placeId !== placeId) return false
        if (groupId && String(props.group || '') !== groupId) return false
        if (!featureShownOnMap(feature)) return false
        if (!aliases.has(String(props.street || ''))) return false
        return activeHouses.has(normHouseClient(props.house))
      })
      const seen = new Set<string>()
      const unique: Feature[] = []
      const labels: Feature[] = []
      outageHouseIndexRef.current = new globalThis.Map()
      for (const feature of features) {
        const key = buildingKey(feature)
        if (seen.has(key)) continue
        seen.add(key)
        unique.push(feature)
        const center = featureCentroid(feature)
        const house = String(feature.properties?.house || '')
        if (center && house) {
          outageHouseIndexRef.current.set(normHouseClient(house), {
            feature,
            lng: center.lng,
            lat: center.lat,
          })
          labels.push({
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [center.lng, center.lat] } as never,
            properties: { house, group: String(feature.properties?.group || '') },
          })
        }
      }
      ;(map.getSource('outage-hl') as maplibre.GeoJSONSource).setData({
        type: 'FeatureCollection',
        features: unique as never,
      })
      if (map.getSource('outage-hl-labels')) {
        ;(map.getSource('outage-hl-labels') as maplibre.GeoJSONSource).setData({
          type: 'FeatureCollection',
          features: labels as never,
        })
      }
      return unique
    }

    const fitOutageHighlight = (features: Feature[]) => {
      if (!features.length) return
      const bounds = new maplibre.LngLatBounds()
      for (const feature of features) extendBounds(bounds, feature.geometry)
      if (bounds.isEmpty()) return
      map.fitBounds(bounds, {
        padding: features.length === 1 ? 100 : 72,
        maxZoom: features.length === 1 ? 18 : 17,
        duration: 700,
      })
    }

    const liveBox =
      'mt-2 rounded-lg border px-2.5 py-2 text-[13px]'
    const liveBoxWarn = `${liveBox} border-orange-300 bg-orange-50 text-orange-800 dark:border-orange-500/50 dark:bg-orange-950/40 dark:text-orange-200`
    const liveBoxMuted = `${liveBox} border-line bg-page font-normal text-muted`
    const liveBoxErr = `${liveBox} border-red-200 bg-red-50 text-red-800 dark:border-red-500/40 dark:bg-red-950/40 dark:text-red-200`
    const liveBoxHouses = `${liveBox} border-red-300 bg-red-50 text-red-900 dark:border-red-400/60 dark:bg-red-950/35 dark:text-red-100`
    const liveTitle = 'mb-0.5 font-semibold'
    const liveSub = 'text-xs text-muted'
    const liveChip =
      'appearance-none cursor-pointer rounded-md border border-red-600 bg-surface px-1.5 py-0.5 text-xs font-semibold text-red-700 hover:bg-page dark:border-red-400 dark:text-red-200'
    const liveChipOff = `${liveChip} cursor-default border-dashed opacity-70 hover:bg-surface`

    const houseMappedOnStreet = (
      payload: StreetOutagesPayload,
      house: unknown,
      placeId: unknown,
      groupId: string,
    ) => {
      const aliases = new Set((payload.aliases || []).map((name) => String(name)))
      const want = normHouseClient(house)
      if (!want || !aliases.size) return false
      for (const pack of placeCache.current.values()) {
        for (const feature of pack.features) {
          const props = feature.properties || {}
          if (props.kind === 'street') continue
          if (placeId && props.placeId && props.placeId !== placeId) continue
          if (groupId && String(props.group || '') !== groupId) continue
          if (!aliases.has(String(props.street || ''))) continue
          if (normHouseClient(props.house) === want) return true
        }
      }
      return false
    }

    const liveOutageHtml = (
      payload: StreetOutagesPayload | null,
      props: Record<string, unknown>,
      opts: { loading?: boolean; error?: string | null } = {},
    ) => {
      if (opts.loading) return `<div class="${liveBoxMuted}">Уточнення з ДТЕК…</div>`
      if (opts.error) return `<div class="${liveBoxErr}">${escapeHtml(opts.error)}</div>`
      if (!payload) return ''
      const houseRow = props.house ? lookupLiveHouse(payload, props.house) : null
      const streetClick = isStreetFeature(props)
      const groupId = clickedGroupId(props)
      const streetRows = Object.entries(housesRecord(payload.houses)).filter(([, row]) =>
        rowHasGroup(row, groupId),
      )
      const active = streetRows
        .filter(([, row]) => row?.active)
        .map(([house, row]) => ({ house, row }))
        .filter(({ house }) => {
          const key = normHouseClient(house)
          if (outageHouseIndexRef.current.has(key)) return true
          // Street click keeps every live house in the list, including one hidden
          // by «Де є світло». A house click stays within the clicked group and
          // drops houses that are on the map but currently hidden.
          if (streetClick) return true
          return !houseMappedOnStreet(payload, house, props.placeId, groupId)
        })
        .sort((a, b) => String(a.house).localeCompare(String(b.house), 'uk', { numeric: true }))
      const parts: string[] = []
      if (houseRow?.active) {
        parts.push(
          `<div class="${liveBoxWarn}">` +
            `<div class="${liveTitle}">${escapeHtml(houseRow.subType || 'Уточнення відключення')}</div>` +
            `<div>${escapeHtml(houseRow.start || '?')} → ${escapeHtml(houseRow.end || '?')}</div>` +
            (houseRow.groups?.length
              ? `<div class="${liveSub}">${escapeHtml(houseRow.groups.map(groupLabel).join(', '))}</div>`
              : '') +
            `</div>`,
        )
      } else if (props.house) {
        parts.push(
          `<div class="${liveBoxMuted}">Немає live-уточнення по цьому будинку (лише графік групи)</div>`,
        )
      }
      if (active.length) {
        const chips = active
          .map(({ house, row }) => {
            const onMap = outageHouseIndexRef.current.has(normHouseClient(house))
            const title = escapeHtml(row.subType || 'уточнення')
            const cls = onMap ? liveChip : liveChipOff
            const tip = onMap
              ? title
              : streetClick
                ? `${title} (зараз не видно на карті)`
                : `${title} (немає контуру на карті)`
            return `<button type="button" class="${cls}" data-outage-house="${escapeHtml(house)}" title="${tip}">${escapeHtml(house)}</button>`
          })
          .join('')
        parts.push(
          `<div class="${liveBoxHouses}">` +
            `<div class="${liveTitle}">${streetClick ? 'Аварійні / уточнення на вулиці' : 'Аварійні / уточнення цієї групи на вулиці'}</div>` +
            `<div class="mt-1.5 flex max-h-40 flex-wrap gap-1 overflow-x-hidden overflow-y-auto">${chips}</div>` +
            `</div>`,
        )
      }
      const stamp = payload.updateTimestamp
        ? ` · ДТЕК ${escapeHtml(payload.updateTimestamp)}`
        : ''
      const cache = payload.cached ? ' · кеш' : ''
      const groupActive = streetRows.filter(([, row]) => row?.active).length
      const liveLabel = streetClick
        ? `На вулиці live: ${payload.activeCount || 0} з ${payload.houseCount || 0}`
        : `У групі live: ${groupActive} з ${streetRows.length}`
      parts.push(`<div class="${liveSub}">${liveLabel}${stamp}${cache}</div>`)
      return parts.join('')
    }

    const popupBaseHtml = (feature: Feature, liveBlock = '', liveGroups?: string[] | null) => {
      const props = feature.properties || {}
      const isStreet = props.kind === 'street' || !props.house
      const mappedGroups = Array.isArray(props.groups)
        ? props.groups.map(String)
        : String(props.groups || props.group || '')
            .split('|')
            .filter(Boolean)
      // Map polygons keep the groups from the last map:build. Live getHomeNum
      // is what the house belongs to right now, including a second queue.
      const allGroups = isStreet
        ? [props.group].filter(Boolean).map(String)
        : liveGroups?.length
          ? liveGroups.map(String)
          : mappedGroups
      const selectedNow = selectedRef.current
      const groupsOrdered = selectedNow.size
        ? [
            ...allGroups.filter((id) => selectedNow.has(id)),
            ...allGroups.filter((id) => !selectedNow.has(id)),
          ]
        : allGroups
      const day = scheduleDayRef.current
      const m =
        day === 'tomorrow'
          ? snapMinute(selectedMinuteRef.current)
          : followNowRef.current
            ? nowMinute()
            : selectedMinuteRef.current
      const gmap = groupByIdRef.current
      const cityLine = props.city ? `<div class="${liveSub}">${escapeHtml(props.city)}</div>` : ''
      const title = isStreet
        ? escapeHtml(props.street)
        : `${escapeHtml(props.street)}, ${escapeHtml(props.house)}`
      const lines = groupsOrdered
        .map((id) => {
          const item = gmap.get(id)
          const st = statusAt(gmap, id, m, day)
          const dim = selectedNow.size && !selectedNow.has(id) ? 'opacity-50' : ''
          const statusText = st ? STATUS[st as keyof typeof STATUS] || st : 'немає слота'
          return `<div class="${dim}"><b style="color:${item?.color || '#111'}" title="${escapeHtml(id)}">${escapeHtml(groupLabel(id))}</b> · ${escapeHtml(statusText)}</div>`
        })
        .join('')
      const multiNote = !isStreet && allGroups.length > 1 ? ' · кілька груп' : ''
      return `<div><b>${title}</b>${cityLine}<div>${lines}</div><div class="${liveSub}">${clockLabel(m)}${multiNote}</div>${liveBlock}</div>`
    }

    const showFeaturePopup = (feature: Feature, lngLat: maplibre.LngLatLike) => {
      const props = feature.properties || {}
      const seq = ++popupSeqRef.current
      popupRef.current?.remove()
      clearOutageHighlight()

      const popup = new maplibre.Popup({ closeButton: true, maxWidth: '300px' })
        .setLngLat(lngLat)
        .setHTML(popupBaseHtml(feature, liveOutageHtml(null, props, { loading: true })))
        .addTo(map)
      popupRef.current = popup
      popup.on('close', () => {
        if (popupRef.current === popup) popupRef.current = null
        if (seq === popupSeqRef.current) clearOutageHighlight()
      })

      const cityName = props.city
      const streetName = props.street
      if (!cityName || !streetName) {
        popup.setHTML(
          popupBaseHtml(feature, liveOutageHtml(null, props, { error: 'Немає міста/вулиці для запиту' })),
        )
        return
      }

      void fetch(
        `/api/street-outages?city=${encodeURIComponent(String(cityName))}&street=${encodeURIComponent(String(streetName))}`,
      )
        .then(async (res) => {
          const data = (await res.json().catch(() => null)) as StreetOutagesPayload | null
          if (seq !== popupSeqRef.current || popupRef.current !== popup) return
          if (!res.ok || !data?.ok) {
            const message = data?.geoBlocked
              ? 'ДТЕК блокує IP сервера (Imperva Error 15 / geo) — не порт карти'
              : data?.blocked
                ? 'ДТЕК зараз блокує запит (WAF)'
                : data?.error || `HTTP ${res.status}`
            popup.setHTML(popupBaseHtml(feature, liveOutageHtml(null, props, { error: message })))
            return
          }
          const highlighted = paintOutageHighlight(data, props.placeId, clickedGroupId(props))
          const liveRow = props.house ? lookupLiveHouse(data, props.house) : null
          popup.setHTML(popupBaseHtml(feature, liveOutageHtml(data, props), liveRow?.groups))
          // Only auto-frame when the click was on the street itself. House clicks
          // must stay put — fitting all street outages yank you down a long avenue.
          if (highlighted.length && (props.kind === 'street' || !props.house)) {
            fitOutageHighlight(highlighted)
          }
        })
        .catch((error: Error & { blocked?: boolean; geoBlocked?: boolean }) => {
          if (seq !== popupSeqRef.current || popupRef.current !== popup) return
          const message = error.geoBlocked
            ? 'ДТЕК блокує IP сервера (Imperva Error 15 / geo) — не порт карти'
            : error.blocked
              ? 'ДТЕК зараз блокує запит (WAF)'
              : error.message || 'Не вдалося взяти уточнення'
          popup.setHTML(popupBaseHtml(feature, liveOutageHtml(null, props, { error: message })))
        })
    }

    showFeaturePopupRef.current = showFeaturePopup
    installOverlaysRef.current = installOverlayLayers

    map.on('load', () => {
      hideBasemapBuildings()
      collapseAttribOnce()
      setStyleLoaded(true)
      setLoadPhase((phase) => (phase === 'ready' || phase === 'places' ? phase : 'basemap'))
    })

    map.on('click', (event: maplibre.MapMouseEvent) => {
      if (!map.getLayer('buildings') || !map.getLayer('streets')) return
      // Prefer a building when the point hits both: street corridors are wide and
      // otherwise steal the click, then fitBounds jumps to every live outage.
      const buildingLayers = ['outage-hl-fill', 'buildings'].filter((id) => map.getLayer(id))
      const buildingHit = map.queryRenderedFeatures(event.point, { layers: buildingLayers })[0] as
        | Feature
        | undefined
      const streetHit = map.queryRenderedFeatures(event.point, { layers: ['streets'] })[0] as
        | Feature
        | undefined
      const feature = buildingHit || streetHit
      if (!feature) return
      showFeaturePopup(feature, event.lngLat)
    })

    const onDocClick = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null
      const outageBtn = target?.closest?.('[data-outage-house]') as HTMLElement | null
      if (!outageBtn) return
      event.preventDefault()
      event.stopPropagation()
      if (outageBtn.classList.contains('off-map')) return
      const house = outageBtn.getAttribute('data-outage-house')
      if (!house) return
      const hit = outageHouseIndexRef.current.get(normHouseClient(house))
      if (!hit) return
      map.flyTo({
        center: [hit.lng, hit.lat],
        zoom: Math.max(map.getZoom(), 18),
        essential: true,
      })
      showFeaturePopup(hit.feature, [hit.lng, hit.lat])
    }
    document.addEventListener('click', onDocClick)

    const onThemeChange = (event: Event) => {
      const detail = (event as CustomEvent<ThemeChangeDetail>).detail
      const nextUrl = mapStyleUrl(detail?.resolved || resolveTheme())
      if (nextUrl === basemapUrl) return
      basemapUrl = nextUrl
      popupRef.current?.remove()
      popupRef.current = null
      clearOutageHighlight()
      setMapReady(false)
      setStyleLoaded(false)
      setLoadPhase('basemap')
      map.once('style.load', () => {
        hideBasemapBuildings()
        setStyleLoaded(true)
        if (installOverlaysRef.current) {
          installOverlaysRef.current()
          restoreOverlayData()
          setMapReady(true)
        }
      })
      map.setStyle(nextUrl, { diff: false })
    }
    window.addEventListener(THEME_EVENT, onThemeChange)

    const onThemeColors = (event: Event) => {
      const resolved = (event as CustomEvent<ThemeChangeDetail>).detail?.resolved || resolveTheme()
      setCity((prev) =>
        prev ? { ...prev, groups: withDistinctGroupColors(prev.groups, resolved) } : prev,
      )
    }
    window.addEventListener(THEME_EVENT, onThemeColors)

    return () => {
      window.removeEventListener(THEME_EVENT, onThemeChange)
      window.removeEventListener(THEME_EVENT, onThemeColors)
      document.removeEventListener('click', onDocClick)
      map.off('sourcedata', collapseAttribOnce)
      showFeaturePopupRef.current = null
      installOverlaysRef.current = null
      clearOutageHighlight()
      map.remove()
      mapRef.current = null
      popupRef.current = null
      setStyleLoaded(false)
      setMapReady(false)
    }
  }, [])

  // Manifest ready + basemap style loaded → install DTEK layers, jump to place.
  useEffect(() => {
    if (!city || !styleLoaded || !mapRef.current || mapReady) return
    installOverlaysRef.current?.()
    const place = placeById.get(activePlaceId) || places[0]
    if (place) {
      mapRef.current.jumpTo({ center: place.center, zoom: place.zoom })
    }
    setMapReady(true)
  }, [city, styleLoaded, mapReady, activePlaceId, placeById, places])

  useEffect(() => {
    if (!mapReady) return
    let cancelled = false
    setLoadPhase((phase) => (phase === 'ready' ? phase : 'places'))
    void (async () => {
      // Prefer streets-only first so corridors appear before heavy building polygons.
      if (splitPlaces && activePlaceId) {
        await loadPlaceChunk(activePlaceId, { buildings: false }).catch(() => undefined)
        visiblePlaceIds.current = new Set([activePlaceId])
        publishVisible()
        if (!cancelled) setLoadPhase('ready')
        void loadPlaceChunk(activePlaceId, { buildings: true })
          .then(() => syncVisiblePlaces())
          .catch(() => undefined)
      } else {
        await syncVisiblePlaces()
        if (!cancelled) setLoadPhase('ready')
      }
    })()
    const map = mapRef.current
    if (!map) return
    const onMove = () => {
      void syncVisiblePlaces()
    }
    map.on('moveend', onMove)
    map.on('zoomend', onMove)
    return () => {
      cancelled = true
      map.off('moveend', onMove)
      map.off('zoomend', onMove)
    }
  }, [mapReady, syncVisiblePlaces, splitPlaces, activePlaceId, loadPlaceChunk, publishVisible])

  useEffect(() => {
    applyFilter()
  }, [applyFilter, buildings, streets])

  useEffect(() => {
    if (scheduleDay === 'tomorrow') return
    const id = window.setInterval(() => setTick((n) => n + 1), 30_000)
    return () => clearInterval(id)
  }, [scheduleDay])

  // Overnight tab: promote yesterday's tomorrow as soon as Kyiv date rolls.
  useEffect(() => {
    const roll = () => {
      setCity((prev) => {
        if (!prev) return prev
        const aligned = alignCitySchedule(prev)
        return aligned.today === prev.today && aligned.hasTomorrow === prev.hasTomorrow ? prev : aligned
      })
    }
    roll()
    const id = window.setInterval(roll, 15_000)
    return () => clearInterval(id)
  }, [])

  useEffect(() => {
    if (!city?.today) return
    setScheduleDay('today')
    setFollowNow(true)
    setSelectedMinute(snapMinute(nowMinute()))
  }, [city?.today])

  useEffect(() => {
    const id = window.setInterval(async () => {
      try {
        const meta = await fetch('/api/schedule-meta', { cache: 'no-store' }).then((r) => r.json())
        if (!city) return
        if (meta.today !== city.today || meta.updatedAt !== city.updatedAt) {
          const bust = encodeURIComponent(String(meta.updatedAt || Date.now()))
          const fresh = alignCitySchedule(
            (await fetch(`/api/city?v=${bust}`, { cache: 'no-store' }).then((r) => r.json())) as CityManifest,
          )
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
    if (groupSort === 'replace') return sortGroupsByReplacement(groups, scheduleDay)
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
  }, [filterOn, groupById, groupSort, groups, minute, scheduleDay, viewportCounts])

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

  const dayIso = city ? (scheduleDay === 'tomorrow' ? city.tomorrow : city.today) : null
  const horizonStep = Math.min(DAY_STEPS - 1, Math.floor(minute / STEP_MIN))
  const showLoader = loadPhase !== 'ready'

  const panelSkeleton = (
    <>
      <div className={`flex items-center justify-between gap-2 ${SIDEBAR_PAD_X} pt-3`}>
        <p className="m-0 text-[11px] font-bold uppercase tracking-[0.08em] text-muted">ДТЕК ДнЕМ</p>
        <ThemeToggle compact className="px-2 py-1 text-xs" />
      </div>
      <div className={`space-y-3 ${SIDEBAR_PAD_X} py-4`}>
        <div className="h-4 w-2/5 animate-pulse rounded bg-line" />
        <div className={`${SIDEBAR_CONTROL_H} w-full animate-pulse rounded-[10px] bg-line`} />
        <div className="flex gap-2">
          <div className="h-9 flex-1 animate-pulse rounded-lg bg-line" />
          <div className="h-9 flex-1 animate-pulse rounded-lg bg-line" />
        </div>
        <div className="h-4 w-4/5 animate-pulse rounded bg-line" />
      </div>
      <div className="mx-2 h-24 animate-pulse rounded-xl bg-line" />
      <div className={`mt-4 space-y-2 ${SIDEBAR_PAD_X}`}>
        {Array.from({ length: 6 }, (_, i) => (
          <div key={i} className="h-12 animate-pulse rounded-lg bg-line" />
        ))}
      </div>
    </>
  )

  const panel = !city ? (
    panelSkeleton
  ) : (
    <>
      <div className={`flex items-center justify-between gap-2 ${SIDEBAR_PAD_X} pt-3`}>
        <p className="m-0 text-[11px] font-bold uppercase tracking-[0.08em] text-muted">ДТЕК ДнЕМ</p>
        <div className="flex items-center gap-2">
          <ThemeToggle compact className="px-2 py-1 text-xs" />
          <button
            type="button"
            className="text-2xl leading-none text-muted md:hidden"
            aria-label="Закрити"
            onClick={() => setPanelOpen(false)}
          >
            ×
          </button>
        </div>
      </div>
      <header className={`space-y-2 ${SIDEBAR_PAD_X} pb-2 pt-2`}>
        <div className="flex flex-col gap-1">
          <span className="text-[11px] font-bold uppercase tracking-[0.06em] text-muted">Населений пункт</span>
          <div className={`flex items-center ${SIDEBAR_FIELD_GAP}`}>
            <div className="relative min-w-0 flex-1">
              <select
                aria-label="Населений пункт"
                className={`${SIDEBAR_CONTROL_H} ${PLACE_SELECT_CLASS} text-lg`}
                value={activePlaceId}
                onChange={(e) => focusPlace(e.target.value)}
              >
                {places.map((place) => (
                  <option key={place.id} value={place.id}>
                    {place.label}
                  </option>
                ))}
              </select>
              <PlaceSelectChevron />
            </div>
            {activePlaceId ? (
              <a
                href={`/api/places/${encodeURIComponent(activePlaceId)}/groups.csv`}
                download={`${activePlaceId}-groups.csv`}
                title="CSV груп"
                aria-label="CSV груп"
                className={`inline-flex ${SIDEBAR_CONTROL_H} w-[38px] shrink-0 items-center justify-center rounded-[10px] border border-line bg-surface text-xs font-semibold text-ink hover:bg-page`}
              >
                CSV
              </a>
            ) : null}
          </div>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            className={`rounded-md border px-2 py-0.5 text-xs font-semibold ${
              scheduleDay === 'today' ? 'border-ink bg-ink text-panel' : 'border-line bg-surface'
            }`}
            onClick={() => setScheduleDay('today')}
          >
            Сьогодні
          </button>
          <button
            type="button"
            disabled={!city.hasTomorrow}
            className={`rounded-md border px-2 py-0.5 text-xs font-semibold disabled:cursor-not-allowed disabled:opacity-40 ${
              scheduleDay === 'tomorrow' ? 'border-ink bg-ink text-panel' : 'border-line bg-surface'
            }`}
            onClick={() => {
              setScheduleDay('tomorrow')
              setFollowNow(false)
            }}
          >
            Завтра
          </button>
          <p
            className="m-0 min-w-0 flex-1 truncate text-right text-[11px] leading-4 text-muted"
            title={
              dayIso
                ? `Графік на ${formatScheduleDay(dayIso)}${city.updatedAt ? ` · оновлено ${city.updatedAt}` : ''}`
                : 'Графік: дата невідома'
            }
          >
            {dayIso
              ? `${formatScheduleDay(dayIso)}${
                  city.updatedAt ? ` · ${String(city.updatedAt).trim().split(/\s+/).pop()}` : ''
                }`
              : 'дата невідома'}
          </p>
        </div>
      </header>

      <div className={`space-y-0.5 border-y border-line ${SIDEBAR_PAD_X} py-1.5`}>
        <div className="flex items-center gap-1.5">
          <LightFilterButton on={filterOn} onToggle={() => setFilterOn((value) => !value)} />
          <button
            type="button"
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-line text-lg font-bold leading-none cursor-pointer"
            onClick={() => nudge(-1)}
            aria-label="Раніше"
          >
            −
          </button>
          <input
            type="range"
            min={0}
            max={DAY_STEPS - 1}
            step={1}
            value={horizonStep}
            className="h-4 min-w-0 flex-1 accent-ink"
            aria-label="Час на графіку"
            onChange={(e) => onHorizonChange(Number(e.target.value))}
          />
          <button
            type="button"
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-line text-lg font-bold leading-none cursor-pointer"
            onClick={() => nudge(1)}
            aria-label="Пізніше"
          >
            +
          </button>
          <button
            type="button"
            className="rounded-md border border-line bg-surface px-1.5 py-1 text-xs font-semibold cursor-pointer"
            onClick={jumpToNow}
            title="До поточного часу"
          >
            {clockLabel(minute)}
          </button>
        </div>
        <div className="flex justify-between text-[10px] leading-3 text-muted">
          <span>00:00</span>
          <span>{relativeLabel(minute, nowMinute())}</span>
          <span>23:50</span>
        </div>
      </div>

      <div className={`flex items-center ${SIDEBAR_FIELD_GAP} ${SIDEBAR_PAD_X} py-2`}>
        <button
          type="button"
          className={`${SIDEBAR_CONTROL_H} shrink-0 rounded-[10px] border border-line bg-surface px-3 text-sm font-semibold cursor-pointer`}
          onClick={() => {
            setSelected(new Set())
            setFilterOn(true)
            setSearch('')
            jumpToNow()
          }}
        >
          Усі
        </button>
        <div className="relative min-w-0 flex-1">
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Вулиця або дім"
            className={`${SIDEBAR_CONTROL_H} w-full rounded-[10px] border border-line bg-surface px-2.5 py-2 text-sm`}
          />
          {addressHits.length > 0 && (
            <ul className="absolute z-20 mt-1 max-h-48 w-full overflow-auto rounded-lg border border-line bg-surface shadow">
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
        <div className={`relative ${SIDEBAR_CONTROL_H} w-[38px] shrink-0`}>
          <select
            aria-label="Сортування груп"
            title={groupSort === 'replace' ? 'Хто кого підміняє' : 'Звичайний порядок'}
            className={`peer ${SIDEBAR_CONTROL_H} w-[38px] cursor-pointer appearance-none rounded-[10px] border text-transparent [&>option]:bg-surface [&>option]:text-ink ${
              groupSort === 'replace' ? 'border-ink bg-ink' : 'border-line bg-surface'
            }`}
            value={groupSort}
            onChange={(event) => setGroupSort(event.target.value === 'replace' ? 'replace' : 'default')}
          >
            <option value="default">Звичайний порядок</option>
            <option value="replace">Хто кого підміняє</option>
          </select>
          <span
            aria-hidden
            className={`pointer-events-none absolute inset-0 flex items-center justify-center ${
              groupSort === 'replace' ? 'text-panel' : 'text-ink'
            }`}
          >
            <GroupSortIcon />
          </span>
        </div>
      </div>

      <ul className="m-0 min-h-0 flex-1 list-none overflow-y-auto p-0">
        {sortedGroups.map((group) => {
          const lit = groupIsLit(groupById, group.id, minute, scheduleDay)
          const inView = (viewportCounts.get(group.id) || 0) > 0
          const dim = (filterOn && !lit) || !inView
          const slots = activeSlots(group, scheduleDay)
          const windows = lightWindows(group, scheduleDay)
          const dayLightMin = slots.length ? lightMinutes(group, scheduleDay) : null
          const dayLight = dayLightMin != null ? formatDurationUk(dayLightMin) : null
          const dayLightBadge = dayLightMin != null ? formatLightHoursBadge(dayLightMin) : null
          const dayLightTitle = dayLight ? `Світло за добу: ${dayLight}` : undefined
          const open = selected.has(group.id)
          return (
            <li
              key={group.id}
              className="relative overflow-hidden border-b border-line"
            >
              {slots.length > 0 && (
                <div className={`pointer-events-none absolute inset-0 flex ${dim ? 'opacity-85 dark:opacity-45' : ''}`} aria-hidden>
                  {Array.from({ length: 48 }, (_, half) => {
                    const st = statusAt(groupById, group.id, half * 30, scheduleDay)
                    const bg =
                      st === 'yes'
                        ? 'bg-yes/50 dark:bg-yes/35'
                        : st === 'maybe'
                          ? 'bg-maybe/45 dark:bg-maybe/35'
                          : 'bg-transparent'
                    return <span key={half} className={`min-w-0 flex-1 ${bg}`} />
                  })}
                </div>
              )}
              {slots.length > 0 && (
                <span
                  className="pointer-events-none absolute inset-y-0 z-[1] w-1 -translate-x-1/2 bg-[#ff2a2a]/90"
                  style={{ left: `${(Math.min(minute, 24 * 60) / (24 * 60)) * 100}%` }}
                  aria-hidden
                />
              )}
              <button
                type="button"
                className={`relative z-[2] flex w-full items-center gap-3 ${SIDEBAR_PAD_X} py-3 text-left cursor-pointer ${open ? 'bg-page/40' : ''} ${dim ? 'opacity-85 dark:opacity-45' : ''}`}
                onClick={() => toggleGroup(group.id)}
              >
                <span
                  className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[10px] font-bold leading-none"
                  style={{ background: group.color, color: contrastOnHex(group.color) }}
                  title={dayLightTitle}
                  aria-label={dayLightTitle}
                >
                  {dayLightBadge || ''}
                </span>
                <span className="min-w-0 flex-1">
                  <span className={`block font-semibold text-ink ${GROUP_TEXT_SHADOW}`}>{groupLabel(group.id)}</span>
                  <span className={`block text-xs text-ink ${GROUP_TEXT_SHADOW}`}>
                    {group.houses.toLocaleString('uk')} адрес · у кадрі {viewportCounts.get(group.id) || 0}
                  </span>
                </span>
                <span className={`text-xs font-semibold ${GROUP_TEXT_SHADOW} ${lit ? 'text-ink' : 'text-muted'}`}>
                  {lit ? 'світло' : statusAt(groupById, group.id, minute, scheduleDay) || '—'}
                </span>
              </button>
              {open && slots.length > 0 && (
                <div className={`relative ${SIDEBAR_PAD_X} pb-2`}>
                  {windows.length > 0 ? (
                    <div className="flex flex-wrap gap-1">
                      {windows.map((slot) => (
                        <button
                          key={`${group.id}-${slot.start}`}
                          type="button"
                          className="rounded-md border border-line bg-surface/90 px-2 py-0.5 text-xs"
                          onClick={() => {
                            setFollowNow(false)
                            setSelectedMinute(snapMinute(slot.start))
                          }}
                        >
                          {clockLabel(slot.start)}–{clockLabel(slot.end)}
                        </button>
                      ))}
                    </div>
                  ) : (
                    <p className={`m-0 text-xs text-ink ${GROUP_TEXT_SHADOW}`}>Світла за графіком немає</p>
                  )}
                </div>
              )}
            </li>
          )
        })}
      </ul>
    </>
  )

  return (
    <div className="fixed inset-0 grid overflow-hidden md:grid-cols-[320px_minmax(0,1fr)] md:grid-rows-[minmax(0,1fr)]">
      <aside
        className={`fixed inset-y-0 left-0 z-30 flex h-full min-h-0 max-h-dvh w-[min(100%,320px)] flex-col overflow-hidden border-r border-line bg-panel transition-transform md:static md:max-h-none md:w-auto md:translate-x-0 ${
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

      <div ref={mapNode} className="h-full min-h-0 w-full bg-page" />

      {showLoader && (
        <div
          className="pointer-events-none absolute inset-0 z-40 flex items-center justify-center bg-page/55 p-4 backdrop-blur-[2px]"
          aria-live="polite"
          aria-busy="true"
        >
          <div className="pointer-events-auto flex min-w-[12rem] max-w-xs flex-col items-center gap-3 rounded-2xl border border-line bg-panel px-6 py-5 shadow-lg">
            <div
              className="h-9 w-9 animate-spin rounded-full border-2 border-line border-t-ink"
              aria-hidden
            />
            <p className="m-0 text-sm font-semibold text-ink">Завантаження карти</p>
            <p className="m-0 text-xs text-muted">{LOAD_PHASE_HINT[loadPhase]}</p>
          </div>
        </div>
      )}

      {city && (
        <>
          <button
            type="button"
            className="fixed top-3 left-3 z-20 rounded-full border border-line bg-panel px-3 py-2 text-xs leading-none font-semibold shadow md:hidden cursor-pointer"
            onClick={() => setPanelOpen(true)}
          >
            Групи
          </button>

          <div className="fixed inset-x-0 bottom-0 z-20 space-y-2 border-t border-line bg-dock p-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] backdrop-blur md:hidden">
            <div className="flex items-stretch gap-3">
              <div className="relative min-w-0 flex-1">
                <select
                  aria-label="Населений пункт"
                  className={`h-11 ${PLACE_SELECT_CLASS} text-base cursor-pointer`}
                  value={activePlaceId}
                  onChange={(e) => focusPlace(e.target.value)}
                >
                  {places.map((place) => (
                    <option key={place.id} value={place.id}>
                      {place.label}
                    </option>
                  ))}
                </select>
                <PlaceSelectChevron />
              </div>
              {activePlaceId ? (
                <a
                  href={`/api/places/${encodeURIComponent(activePlaceId)}/groups.csv`}
                  download={`${activePlaceId}-groups.csv`}
                  title="CSV груп"
                  aria-label="CSV груп"
                  className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-[10px] border border-line bg-surface text-xs font-semibold text-ink"
                >
                  CSV
                </a>
              ) : null}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-line text-xl font-bold leading-none cursor-pointer"
                onClick={() => nudge(-1)}
                aria-label="Раніше"
              >
                −
              </button>
              <input
                type="range"
                min={0}
                max={DAY_STEPS - 1}
                value={horizonStep}
                className="w-full accent-ink"
                onChange={(e) => onHorizonChange(Number(e.target.value))}
              />
              <button
                type="button"
                className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-line text-xl font-bold leading-none cursor-pointer"
                onClick={() => nudge(1)}
                aria-label="Пізніше"
              >
                +
              </button>
              <button type="button" className="rounded-lg border border-line px-2 py-1 text-sm font-semibold cursor-pointer" onClick={jumpToNow}>
                {clockLabel(minute)}
              </button>
            </div>
            {city.hasTomorrow && (
              <div className="flex gap-2">
                <button
                  type="button"
                  className={`flex-1 rounded-lg border px-2 py-1 text-xs font-semibold ${scheduleDay === 'today' ? 'border-ink bg-ink text-panel' : 'border-line'}`}
                  onClick={() => setScheduleDay('today')}
                >
                  Сьогодні
                </button>
                <button
                  type="button"
                  className={`flex-1 rounded-lg border px-2 py-1 text-xs font-semibold ${scheduleDay === 'tomorrow' ? 'border-ink bg-ink text-panel' : 'border-line'}`}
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
                  className="rounded-full border border-line bg-surface px-2 py-0.5 text-xs font-semibold cursor-pointer"
                  style={{ borderColor: group.color }}
                  onClick={() => toggleGroup(group.id)}
                >
                  {groupLabel(group.id)}
                </button>
              ))}
            </div>
          </div>
        </>
      )}
    </div>
  )
}
