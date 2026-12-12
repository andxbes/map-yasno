const STATUS = {
  yes: 'Світло є',
  no: 'Світла немає',
  maybe: 'Можливе відключення',
}

const STEP_MIN = 10
const DAY_STEPS = (24 * 60) / STEP_MIN
const PLACE_KEY = 'map-yasno-place'

const summary = document.querySelector('#summary')
const scheduleMeta = document.querySelector('#schedule-meta')
const list = document.querySelector('#groups')
const placeSelect = document.querySelector('#place')
const placeDock = document.querySelector('#place-dock')
const horizon = document.querySelector('#horizon')
const horizonDock = document.querySelector('#horizon-dock')
const horizonOn = document.querySelector('#horizon-on')
const horizonClock = document.querySelector('#horizon-clock')
const horizonClockDock = document.querySelector('#horizon-clock-dock')
const horizonRel = document.querySelector('#horizon-rel')
const horizonRelDock = document.querySelector('#horizon-rel-dock')
const lightGroups = document.querySelector('#light-groups')
const panelOpen = document.querySelector('#panel-open')
const panelClose = document.querySelector('#panel-close')
const panelBackdrop = document.querySelector('#panel-backdrop')

summary.textContent = 'Завантаження карти…'

const city = await fetch('/city.json').then((res) => {
  if (!res.ok) throw new Error('city.json')
  return res.json()
})

const places = Array.isArray(city.places) && city.places.length
  ? city.places
  : [
      {
        id: 'default',
        label: city.city || 'Карта',
        center: [34.61, 48.52],
        zoom: 12,
      },
    ]
const placeById = new Map(places.map((place) => [place.id, place]))
const storedPlaceId = localStorage.getItem(PLACE_KEY)
let activePlaceId =
  (placeById.has(storedPlaceId) && storedPlaceId) ||
  city.defaultPlaceId ||
  places[0].id

const groupById = new Map(city.groups.map((group) => [group.id, group]))
const selected = new Set()
let filterOn = true
let followNow = true
let selectedMinute = 0
let mapReady = false
let searchActive = -1
const searchInput = document.querySelector('#search')
const searchSuggest = document.querySelector('#search-suggest')

/** Per-place geometry cache; map sources show currently visible places. */
const splitPlaces =
  Boolean(city.splitPlaces) || places.some((place) => Array.isArray(place.bbox) && place.bbox.length === 4)
/** @type {Map<string, { features: object[], streets: object[] }>} */
const placeCache = new Map()
/** @type {Map<string, Promise<void>>} */
const placeLoading = new Map()
let streetFeatures = Array.isArray(city.streets) ? city.streets : []
let addressIndex = []
let mapIndex = []
let visiblePlaceIds = new Set()
let placesSyncTimer = 0
/** Drops stale syncVisiblePlaces results when zoom/pan fires again mid-fetch. */
let placesSyncGen = 0

const baseSummary = `${city.matchedBuildings.toLocaleString('uk')} будинків` +
  (city.matchedStreets
    ? ` · ${city.matchedStreets.toLocaleString('uk')} вулиць`
    : '') +
  ` на карті з ${city.dtekHouses.toLocaleString('uk')} адрес ДТЕК.`

function formatScheduleDay(isoDate) {
  if (!isoDate || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return isoDate || ''
  const [year, month, day] = isoDate.split('-').map(Number)
  return new Date(Date.UTC(year, month - 1, day)).toLocaleDateString('uk-UA', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  })
}

function renderScheduleMeta() {
  if (!scheduleMeta) return
  if (!city.today) {
    scheduleMeta.textContent = 'Графік: дата невідома'
    return
  }
  const day = formatScheduleDay(city.today)
  scheduleMeta.textContent = city.updatedAt
    ? `Графік на ${day} · оновлено ${city.updatedAt}`
    : `Графік на ${day}`
}

renderScheduleMeta()

/** Centroids for cheap viewport group counts (buildings + street corridors). */
function centroidIndex(features) {
  return (Array.isArray(features) ? features : []).flatMap((feature) => {
    const id = feature.properties?.group
    if (!id) return []
    const ring = feature.geometry?.coordinates?.[0]
    if (!Array.isArray(ring) || !ring.length) return []
    let lng = 0
    let lat = 0
    for (const point of ring) {
      lng += point[0]
      lat += point[1]
    }
    const n = ring.length
    return [{ id, lng: lng / n, lat: lat / n }]
  })
}

function rebuildAddressIndex(features) {
  const seen = new Set()
  const rows = []
  for (const feature of features || []) {
    const props = feature.properties || {}
    const street = String(props.street || '').trim()
    const house = String(props.house || '').trim()
    if (!street || !house) continue
    const placeId = props.placeId || ''
    const key = `${placeId}\n${street.toLowerCase()}\n${house.toLowerCase()}`
    if (seen.has(key)) continue
    seen.add(key)
    const center = geometryCentroid(feature.geometry)
    if (!center) continue
    rows.push({
      placeId,
      street,
      house,
      streetNorm: street.toLowerCase(),
      houseNorm: house.toLowerCase(),
      label: `${street}, ${house}`,
      placeLabel: placeById.get(placeId)?.label || props.city || '',
      lng: center.lng,
      lat: center.lat,
      feature,
    })
  }
  rows.sort((a, b) => a.street.localeCompare(b.street, 'uk') || a.house.localeCompare(b.house, 'uk'))
  addressIndex = rows
}

function publishVisiblePlaces() {
  const buildings = []
  const streets = []
  for (const id of visiblePlaceIds) {
    const pack = placeCache.get(id)
    if (!pack) continue
    buildings.push(...pack.features)
    streets.push(...pack.streets)
  }
  city.features = buildings
  streetFeatures = streets
  mapIndex = [...centroidIndex(buildings), ...centroidIndex(streets)]
  rebuildAddressIndex(buildings)
  if (mapReady && map.getSource('buildings')) {
    map.getSource('buildings').setData({ type: 'FeatureCollection', features: buildings })
    map.getSource('streets').setData({ type: 'FeatureCollection', features: streets })
    applyFilter()
    refreshViewportCounts()
    renderList()
    renderLightGroups()
  }
}

function bboxOverlaps(a, b) {
  return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1]
}

function placeDistance2(place, lng, lat) {
  const center = place.center || [lng, lat]
  const dx = center[0] - lng
  const dy = center[1] - lat
  return dx * dx + dy * dy
}

/** All places whose bbox hits the padded viewport (+ active). No fetch limit. */
function placesOverlappingView() {
  if (!splitPlaces) return ['__mono__']
  if (!mapReady) return activePlaceId ? [activePlaceId] : places.slice(0, 1).map((p) => p.id)

  const bounds = map.getBounds()
  const west = bounds.getWest()
  const south = bounds.getSouth()
  const east = bounds.getEast()
  const north = bounds.getNorth()
  const padX = Math.max(0.01, (east - west) * 0.15)
  const padY = Math.max(0.01, (north - south) * 0.15)
  const view = [west - padX, south - padY, east + padX, north + padY]

  const ids = places
    .filter((place) => Array.isArray(place.bbox) && bboxOverlaps(place.bbox, view))
    .map((place) => place.id)

  if (activePlaceId && !ids.includes(activePlaceId)) ids.push(activePlaceId)
  return ids
}

/**
 * Far zoom: only fetch closest N so we do not pull the whole oblast at once.
 * Already-cached places that still overlap stay visible even past this limit.
 */
function placesToFetch() {
  const ids = placesOverlappingView()
  if (!mapReady || !splitPlaces) return ids
  const zoom = map.getZoom()
  const limit = zoom < 9 ? 4 : zoom < 11 ? 8 : 20
  if (ids.length <= limit) return ids
  const center = map.getCenter()
  let next = [...ids]
    .map((id) => ({ id, d: placeDistance2(placeById.get(id) || {}, center.lng, center.lat) }))
    .sort((a, b) => a.d - b.d)
    .slice(0, limit)
    .map((row) => row.id)
  if (activePlaceId && !next.includes(activePlaceId)) {
    next = [activePlaceId, ...next.filter((id) => id !== activePlaceId)].slice(0, limit)
  }
  return next
}

async function loadPlaceChunk(id) {
  if (placeCache.has(id)) return
  if (placeLoading.has(id)) return placeLoading.get(id)
  const job = (async () => {
    const url = placeById.get(id)?.url || `/places/${id}.json`
    const res = await fetch(url, { cache: 'no-cache' })
    if (!res.ok) throw new Error(`place ${id} HTTP ${res.status}`)
    const data = await res.json()
    placeCache.set(id, {
      features: Array.isArray(data.features) ? data.features : [],
      streets: Array.isArray(data.streets) ? data.streets : [],
    })
  })().finally(() => {
    placeLoading.delete(id)
  })
  placeLoading.set(id, job)
  return job
}

async function syncVisiblePlaces() {
  if (!splitPlaces) {
    visiblePlaceIds = new Set(['__mono__'])
    publishVisiblePlaces()
    return
  }
  const gen = ++placesSyncGen
  const fetchIds = placesToFetch()
  await Promise.all(
    fetchIds.map((id) =>
      loadPlaceChunk(id).catch((error) => {
        console.warn(error.message || error)
      }),
    ),
  )
  if (gen !== placesSyncGen) return
  // Show every cached place still in view — do not unload neighbors when the
  // far-zoom fetch cap shrinks (that made lit villages flicker on zoom).
  const show = placesOverlappingView().filter((id) => placeCache.has(id))
  if (activePlaceId && placeCache.has(activePlaceId) && !show.includes(activePlaceId)) {
    show.push(activePlaceId)
  }
  visiblePlaceIds = new Set(show)
  publishVisiblePlaces()
}

function schedulePlacesSync() {
  if (placesSyncTimer) clearTimeout(placesSyncTimer)
  placesSyncTimer = setTimeout(() => {
    placesSyncTimer = 0
    void syncVisiblePlaces()
  }, 220)
}

let viewportCounts = new Map(city.groups.map((group) => [group.id, 0]))
/** Group ids whose light-interval accordion is open. Survives list re-renders. */
const expandedGroups = new Set()
let viewportSortTimer = 0

// Legacy monolithic map.json fallback.
if (!splitPlaces) {
  placeCache.set('__mono__', {
    features: Array.isArray(city.features) ? city.features : [],
    streets: Array.isArray(city.streets) ? city.streets : [],
  })
  visiblePlaceIds = new Set(['__mono__'])
  publishVisiblePlaces()
}

function fillPlaceSelects() {
  const html = places
    .map(
      (place) =>
        `<option value="${place.id}"${place.id === activePlaceId ? ' selected' : ''}>${place.label}</option>`,
    )
    .join('')
  placeSelect.innerHTML = html
  placeDock.innerHTML = html
}

function syncDocumentTitle() {
  const place = placeById.get(activePlaceId)
  document.title = `${place?.label || city.city || 'Карта'} · групи ДТЕК`
}

function focusPlace(placeId, { animate = true, persist = true } = {}) {
  const place = placeById.get(placeId) || places[0]
  if (!place) return
  activePlaceId = place.id
  placeSelect.value = place.id
  placeDock.value = place.id
  if (persist) localStorage.setItem(PLACE_KEY, place.id)
  syncDocumentTitle()
  if (!mapReady) return
  const center = place.center || [34.61, 48.52]
  const zoom = place.zoom ?? 12
  if (animate) map.flyTo({ center, zoom, essential: true })
  else map.jumpTo({ center, zoom })
  schedulePlacesSync()
}

function focusDetectedPlace(placeId, userCenter, { animate = true, persist = true } = {}) {
  const place = placeById.get(placeId) || places[0]
  if (!place) return
  activePlaceId = place.id
  placeSelect.value = place.id
  placeDock.value = place.id
  if (persist) localStorage.setItem(PLACE_KEY, place.id)
  syncDocumentTitle()
  if (!mapReady) return
  const center = Array.isArray(userCenter) && userCenter.length === 2
    ? userCenter
    : (place.center || [34.61, 48.52])
  const zoom = Math.min((place.zoom ?? 12) + 1, 15)
  if (animate) map.flyTo({ center, zoom, essential: true })
  else map.jumpTo({ center, zoom })
  schedulePlacesSync()
}

function haversineKm(a, b) {
  const toRad = (deg) => (deg * Math.PI) / 180
  const dLat = toRad(b[1] - a[1])
  const dLng = toRad(b[0] - a[0])
  const lat1 = toRad(a[1])
  const lat2 = toRad(b[1])
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2
  return 6371 * 2 * Math.asin(Math.sqrt(h))
}

function nearestPlace(lng, lat) {
  let best = places[0]
  let bestKm = Infinity
  for (const place of places) {
    const center = place.center || [34.61, 48.52]
    const km = haversineKm([lng, lat], center)
    if (km < bestKm) {
      bestKm = km
      best = place
    }
  }
  return { place: best, km: bestKm }
}

function maybeDetectPlace() {
  if (storedPlaceId && placeById.has(storedPlaceId)) return
  if (!navigator.geolocation) return
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      const userCenter = [pos.coords.longitude, pos.coords.latitude]
      const { place, km } = nearestPlace(...userCenter)
      if (!place || km > 80) return
      focusDetectedPlace(place.id, userCenter, { animate: true, persist: true })
    },
    () => {},
    { enableHighAccuracy: false, timeout: 8000, maximumAge: 60_000 },
  )
}

function buildingKey(feature) {
  const p = feature.properties || {}
  return `${p.placeId || ''}\n${p.street || ''}\n${p.house || ''}`
}

function statusAt(groupId, minute) {
  const slots = groupById.get(groupId)?.slots || []
  const slot = slots.find((item) => minute >= item.start && minute < item.end)
  return slot?.status || null
}

function nowMinute() {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Kyiv',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date())
  const hour = Number(parts.find((part) => part.type === 'hour').value)
  const minute = Number(parts.find((part) => part.type === 'minute').value)
  return hour * 60 + minute
}

function snapMinute(minute) {
  const capped = Math.min(24 * 60 - 1, Math.max(0, minute))
  return Math.min(DAY_STEPS - 1, Math.floor(capped / STEP_MIN)) * STEP_MIN
}

function clockLabel(minute) {
  const hour = Math.floor(minute / 60)
  const rest = minute % 60
  return `${String(hour).padStart(2, '0')}:${String(rest).padStart(2, '0')}`
}

function groupLabel(id) {
  return String(id || '').replace(/^GPV/i, '')
}

function relativeLabel(selectedMin, now) {
  const diff = snapMinute(selectedMin) - snapMinute(now)
  if (diff === 0) return 'зараз'
  const abs = Math.abs(diff)
  const hours = Math.floor(abs / 60)
  const mins = abs % 60
  const parts = []
  if (hours) {
    const mod10 = hours % 10
    const mod100 = hours % 100
    let word = 'годин'
    if (mod10 === 1 && mod100 !== 11) word = 'годину'
    else if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) word = 'години'
    parts.push(`${hours} ${word}`)
  }
  if (mins) parts.push(`${mins} хв`)
  const body = parts.join(' ')
  return diff > 0 ? `через ${body}` : `${body} тому`
}

function targetMinute() {
  return followNow ? nowMinute() : selectedMinute
}

function syncHorizonControls() {
  const sliderMinute = snapMinute(targetMinute())
  const step = String(sliderMinute / STEP_MIN)
  const clock = clockLabel(targetMinute())
  const rel = relativeLabel(targetMinute(), nowMinute())
  horizon.value = step
  horizonDock.value = step
  horizonClock.textContent = clock
  horizonClockDock.textContent = clock
  horizonRel.textContent = rel
  horizonRelDock.textContent = rel
  for (const node of document.querySelectorAll('[data-horizon]')) {
    node.classList.toggle('live', followNow)
  }
}

function groupIds(value) {
  return String(value || '')
    .split('|')
    .filter(Boolean)
}

function groupIsLit(groupId, minute) {
  return statusAt(groupId, minute) === 'yes'
}

function paintBar(group) {
  const markHalf = Math.floor(targetMinute() / 30)
  return `<span class="bar">${Array.from({ length: 48 }, (_, half) => {
    const status = statusAt(group.id, half * 30)
    const marked = half === markHalf ? ' mark' : ''
    return `<i class="${status || ''}${marked}"></i>`
  }).join('')}</span>`
}

function lightHoursLabel(group) {
  let minutes = 0
  for (const slot of group.slots || []) {
    if (slot.status === 'yes') minutes += Math.max(0, slot.end - slot.start)
  }
  const hours = minutes / 60
  const text = Number.isInteger(hours) ? String(hours) : hours.toFixed(1).replace(/\.0$/, '')
  return `${text} год світла`
}

/** Consecutive `yes` slots are already merged in the schedule payload. */
function lightWindows(group) {
  return (group.slots || []).filter((slot) => slot.status === 'yes' && slot.end > slot.start)
}

function intervalText(slot) {
  return `${clockLabel(slot.start)}–${clockLabel(slot.end)}`
}

function spanLabel(minutes) {
  const hours = Math.floor(minutes / 60)
  const mins = minutes % 60
  if (hours && mins) return `${hours} год ${mins} хв`
  if (hours) return `${hours} год`
  return `${mins} хв`
}

function foldPreview(windows) {
  const labels = windows.map(intervalText)
  if (labels.length <= 2) return labels.join(' · ')
  return `${labels[0]} · ${labels[1]} · +${labels.length - 2}`
}

function paintIntervals(group, minute) {
  return lightWindows(group)
    .map((slot) => {
      const on = minute >= slot.start && minute < slot.end
      return `<button type="button" class="interval${on ? ' now' : ''}" data-minute="${slot.start}" title="Показати на карті з ${intervalText(slot)}">${intervalText(slot)}<span>${spanLabel(slot.end - slot.start)}</span></button>`
    })
    .join('')
}

function refreshViewportCounts() {
  const next = new Map(city.groups.map((group) => [group.id, 0]))
  if (!mapReady) {
    viewportCounts = next
    return next
  }
  const bounds = map.getBounds()
  const west = bounds.getWest()
  const east = bounds.getEast()
  const south = bounds.getSouth()
  const north = bounds.getNorth()
  for (const row of mapIndex) {
    if (row.lng < west || row.lng > east || row.lat < south || row.lat > north) continue
    if (next.has(row.id)) next.set(row.id, next.get(row.id) + 1)
  }
  viewportCounts = next
  return next
}

function sortedGroups() {
  const minute = targetMinute()
  const counts = viewportCounts
  return [...city.groups].sort((a, b) => {
    if (filterOn) {
      const aLit = groupIsLit(a.id, minute) ? 1 : 0
      const bLit = groupIsLit(b.id, minute) ? 1 : 0
      if (aLit !== bLit) return bLit - aLit
    }
    const aView = counts.get(a.id) || 0
    const bView = counts.get(b.id) || 0
    if (aView !== bView) return bView - aView
    return (b.houses || 0) - (a.houses || 0)
  })
}

function scheduleViewportSort() {
  if (viewportSortTimer) clearTimeout(viewportSortTimer)
  viewportSortTimer = setTimeout(() => {
    viewportSortTimer = 0
    refreshViewportCounts()
    renderList()
    renderLightGroups()
  }, 120)
}

function renderList() {
  const minute = targetMinute()
  const scroll = list.scrollTop
  list.innerHTML = sortedGroups()
    .map((group) => {
      const onMap = group.onMap || 0
      const inView = viewportCounts.get(group.id) || 0
      const active = selected.has(group.id) ? ' active' : ''
      const empty = onMap ? '' : ' empty'
      const dark = filterOn && !groupIsLit(group.id, minute)
      const outOfView = inView === 0
      const off = dark || outOfView ? ' off' : ''
      const light = lightHoursLabel(group)
      const windows = lightWindows(group)
      const open = expandedGroups.has(group.id)
      const countTitle = `${inView.toLocaleString('uk')} у видимій області · ${onMap.toLocaleString('uk')} на карті · ${group.houses.toLocaleString('uk')} адрес ДТЕК · ${light}`
      const fold = windows.length
        ? `<details class="slots" data-fold="${group.id}"${open ? ' open' : ''}>
            <summary title="Інтервали, коли є світло">${foldPreview(windows)}</summary>
            <div class="intervals">${paintIntervals(group, minute)}</div>
          </details>`
        : `<p class="fold-static">Світла немає</p>`
      return `<li class="group-card${active}${empty}${off}">
        <button type="button" class="group${active}" data-group="${group.id}" title="${countTitle}">
          <span class="swatch" style="background:${group.color}"></span>
          <span class="name">${groupLabel(group.id)}</span>
          <span class="meta">
            <span class="light">${light}</span>
            <span class="count">${group.houses.toLocaleString('uk')}</span>
          </span>
          ${paintBar(group)}
        </button>
        ${fold}
      </li>`
    })
    .join('')
  list.scrollTop = scroll
}

function renderLightGroups() {
  // Chips are only for the «Де є світло» mode — otherwise a lit group keeps
  // showing up after the checkbox is turned off and other groups are selected.
  if (!filterOn) {
    lightGroups.innerHTML = ''
    return
  }
  const minute = targetMinute()
  const lit = sortedGroups().filter(
    (group) => (group.onMap || 0) > 0 && groupIsLit(group.id, minute),
  )
  if (!lit.length) {
    lightGroups.innerHTML = `<span class="chip-empty">Немає груп зі світлом о ${clockLabel(minute)}</span>`
    return
  }
  lightGroups.innerHTML = lit
    .map((group) => {
      const active = selected.has(group.id) ? ' active' : ''
      return `<button type="button" class="chip${active}" data-group="${group.id}">
        <span class="dot" style="background:${group.color}"></span>${groupLabel(group.id)}
      </button>`
    })
    .join('')
}

function refreshSummary() {
  const minute = targetMinute()
  if (!filterOn) {
    summary.textContent = `${baseSummary} Час на графіку ${clockLabel(minute)}${followNow ? ' (зараз)' : ''}.`
    return
  }
  const litKeys = new Set()
  for (const feature of city.features) {
    const id = feature.properties?.group
    if (!id || !groupIsLit(id, minute)) continue
    litKeys.add(buildingKey(feature))
  }
  const when = followNow ? 'зараз' : relativeLabel(minute, nowMinute())
  summary.textContent = `Світло ${when}, о ${clockLabel(minute)}. На карті ${litKeys.size.toLocaleString('uk')} будинків.`
}

function paintBuildings() {
  if (map.getLayer('buildings')) {
    map.setPaintProperty('buildings', 'fill-color', matchColor())
  }
  if (map.getLayer('streets')) {
    map.setPaintProperty('streets', 'fill-color', matchColor())
  }
  applyFilter()
}

function refreshView() {
  syncHorizonControls()
  refreshViewportCounts()
  renderList()
  renderLightGroups()
  refreshSummary()
  paintBuildings()
}

function setSelectedMinute(minute, { follow } = {}) {
  selectedMinute = snapMinute(minute)
  followNow = follow ?? false
  refreshView()
}

function jumpToNow() {
  selectedMinute = snapMinute(nowMinute())
  followNow = true
  refreshView()
}

/** Groups whose on/off edges the ± buttons and Ctrl +/− jump to (selection, else all painted groups). */
function nudgeGroupIds() {
  if (selected.size) return [...selected]
  return city.groups.filter((group) => (group.onMap || 0) > 0).map((group) => group.id)
}

/** Minutes where any of the groups changes yes/no (slot boundaries). */
function transitionMinutes(groupIds) {
  const marks = new Set()
  for (const id of groupIds) {
    for (const slot of groupById.get(id)?.slots || []) {
      if (slot.start > 0) marks.add(slot.start)
      if (slot.end > 0 && slot.end < 24 * 60) marks.add(slot.end)
    }
  }
  return [...marks].sort((a, b) => a - b)
}

/** ±1: jump to previous/next light switch, not ±10 min. Wraps within the day. */
function nudgeMinute(direction) {
  const step = direction < 0 ? -1 : 1
  const base = snapMinute(followNow ? nowMinute() : selectedMinute)
  const bounds = transitionMinutes(nudgeGroupIds())
  if (!bounds.length) {
    setSelectedMinute(base + step * STEP_MIN, { follow: false })
    return
  }
  let next = null
  if (step > 0) {
    next = bounds.find((minute) => minute > base)
  } else {
    for (let i = bounds.length - 1; i >= 0; i -= 1) {
      if (bounds[i] < base) {
        next = bounds[i]
        break
      }
    }
  }
  if (next == null) return
  setSelectedMinute(next, { follow: false })
}

function setPanelOpen(open) {
  document.body.classList.toggle('panel-open', open)
  panelOpen.setAttribute('aria-expanded', open ? 'true' : 'false')
  document.querySelector('#panel').setAttribute('aria-hidden', open ? 'false' : 'true')
  panelBackdrop.hidden = !open
}

fillPlaceSelects()
syncDocumentTitle()
horizon.min = '0'
horizon.max = String(DAY_STEPS - 1)
horizon.step = '1'
horizonDock.min = horizon.min
horizonDock.max = horizon.max
horizonDock.step = horizon.step
horizonOn.checked = filterOn
selectedMinute = snapMinute(nowMinute())
syncHorizonControls()
renderList()
renderLightGroups()
refreshSummary()

const map = new maplibregl.Map({
  container: 'map',
  style: 'https://tiles.openfreemap.org/styles/positron',
  center: placeById.get(activePlaceId)?.center || [34.61, 48.52],
  zoom: placeById.get(activePlaceId)?.zoom ?? 12,
})
map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'top-right')
map.keyboard.disable()
const compass = document.querySelector('.maplibregl-ctrl-compass')
if (compass) {
  const label = 'Скинути нахил і поворот'
  compass.title = label
  compass.setAttribute('aria-label', label)
}
mapReady = true

function matchColor() {
  if (selected.size === 1) {
    const id = [...selected][0]
    return groupById.get(id)?.color || '#a8a29e'
  }
  const expr = ['match', ['get', 'group']]
  for (const group of city.groups) expr.push(group.id, group.color)
  expr.push('#a8a29e')
  return expr
}

/** «Де є світло»: each feature copy belongs to one `group` — hide dark queues only. */
function lightFilter() {
  const minute = targetMinute()
  const dark = city.groups
    .filter((group) => !groupIsLit(group.id, minute))
    .map((group) => group.id)
  if (!dark.length) return []
  return [['!', ['in', ['get', 'group'], ['literal', dark]]]]
}

function selectedFilter() {
  if (!selected.size) return null
  return ['in', ['get', 'group'], ['literal', [...selected]]]
}

function layerFilter() {
  const filters = ['all']
  const byGroup = selectedFilter()
  if (byGroup) filters.push(byGroup)
  if (filterOn) filters.push(...lightFilter())
  return filters.length > 1 ? filters : null
}

function applyFilter() {
  const next = layerFilter()
  if (map.getLayer('buildings')) {
    map.setFilter('buildings', next)
    map.setFilter('buildings-line', next)
  }
  if (map.getLayer('streets')) map.setFilter('streets', next)
  if (map.getLayer('streets-outline')) map.setFilter('streets-outline', next)
}

function geometryCentroid(geometry) {
  if (!geometry) return null
  let points = []
  if (geometry.type === 'Polygon') points = geometry.coordinates?.[0] || []
  else if (geometry.type === 'MultiPolygon') points = geometry.coordinates?.[0]?.[0] || []
  else if (geometry.type === 'LineString') points = geometry.coordinates || []
  else if (geometry.type === 'Point') return { lng: geometry.coordinates[0], lat: geometry.coordinates[1] }
  if (!points.length) return null
  let lng = 0
  let lat = 0
  for (const point of points) {
    lng += point[0]
    lat += point[1]
  }
  return { lng: lng / points.length, lat: lat / points.length }
}

function parseAddressQuery(raw) {
  const q = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
  if (!q) return { street: '', house: '' }
  const matched = q.match(/^(.*?)[,]\s*(\S+)$/) || q.match(/^(.*\D)\s+(\d\S*)$/)
  if (matched) {
    return { street: matched[1].trim(), house: matched[2].trim() }
  }
  return { street: q, house: '' }
}

function suggestAddresses(raw, limit = 8) {
  const { street, house } = parseAddressQuery(raw)
  if (street.length < 2) return []
  const scored = []
  for (const row of addressIndex) {
    if (row.placeId && row.placeId !== activePlaceId) continue
    if (!row.streetNorm.includes(street)) continue
    if (house && !row.houseNorm.includes(house)) continue
    let score = 0
    if (row.streetNorm.startsWith(street)) score += 20
    else if (row.streetNorm.includes(` ${street}`)) score += 12
    else score += 4
    if (house) {
      if (row.houseNorm === house) score += 30
      else if (row.houseNorm.startsWith(house)) score += 18
      else score += 6
    }
    scored.push({ row, score })
  }
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      a.row.street.localeCompare(b.row.street, 'uk') ||
      a.row.house.localeCompare(b.row.house, 'uk'),
  )
  return scored.slice(0, limit).map((item) => item.row)
}

function hideSearchSuggest() {
  searchActive = -1
  searchSuggest.hidden = true
  searchSuggest.innerHTML = ''
  searchInput.setAttribute('aria-expanded', 'false')
}

function renderSearchSuggest(rows) {
  if (!rows.length) {
    hideSearchSuggest()
    return
  }
  searchActive = -1
  searchSuggest.hidden = false
  searchInput.setAttribute('aria-expanded', 'true')
  searchSuggest.innerHTML = rows
    .map((row, index) => {
      const sub = row.placeLabel ? `<span class="suggest-sub">${row.placeLabel}</span>` : ''
      return `<li role="option" id="search-opt-${index}">
        <button type="button" data-suggest="${index}" aria-selected="false">
          <span class="suggest-main">${row.label}</span>
          ${sub}
        </button>
      </li>`
    })
    .join('')
}

function markSearchActive(rows) {
  const buttons = [...searchSuggest.querySelectorAll('[data-suggest]')]
  for (const [index, button] of buttons.entries()) {
    button.setAttribute('aria-selected', index === searchActive ? 'true' : 'false')
  }
  if (searchActive >= 0) {
    buttons[searchActive]?.scrollIntoView({ block: 'nearest' })
    searchInput.setAttribute('aria-activedescendant', `search-opt-${searchActive}`)
  } else {
    searchInput.removeAttribute('aria-activedescendant')
  }
}

async function focusAddress(row) {
  if (!row || !mapReady) return
  hideSearchSuggest()
  searchInput.value = row.label
  if (row.placeId && row.placeId !== activePlaceId) {
    focusPlace(row.placeId, { animate: false, persist: true })
  }
  if (splitPlaces && row.placeId) {
    try {
      await loadPlaceChunk(row.placeId)
      visiblePlaceIds.add(row.placeId)
      publishVisiblePlaces()
    } catch (error) {
      console.warn(error.message || error)
    }
  }
  const bounds = new maplibregl.LngLatBounds()
  extendBounds(bounds, row.feature.geometry)
  if (!bounds.isEmpty()) {
    map.fitBounds(bounds, { padding: 64, maxZoom: 18, duration: 800 })
  } else {
    map.flyTo({ center: [row.lng, row.lat], zoom: 18, essential: true })
  }
  showFeaturePopup(row.feature, [row.lng, row.lat])
  setPanelOpen(false)
}

function featuresForSelected({ placeId = null } = {}) {
  const pool = [...city.features, ...streetFeatures]
  const seen = new Set()
  return pool.filter((feature) => {
    if (placeId && feature.properties.placeId !== placeId) return false
    if (selected.size && !selected.has(feature.properties.group)) return false
    const key = `${feature.properties.kind || ''}\n${buildingKey(feature)}\n${feature.properties.street || ''}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function extendBounds(bounds, geometry) {
  if (!geometry) return
  if (geometry.type === 'Polygon' || geometry.type === 'MultiPolygon') {
    const rings =
      geometry.type === 'Polygon'
        ? [geometry.coordinates[0] || []]
        : (geometry.coordinates || []).map((poly) => poly[0] || [])
    for (const ring of rings) {
      for (const point of ring) bounds.extend(point)
    }
  } else if (geometry.type === 'LineString') {
    for (const point of geometry.coordinates || []) bounds.extend(point)
  }
}

/** Fit only within the currently selected settlement — never jump to another city. */
function fitToSelected() {
  if (!selected.size) return
  const features = featuresForSelected({ placeId: activePlaceId })
  if (!features.length) return
  const bounds = new maplibregl.LngLatBounds()
  for (const feature of features) extendBounds(bounds, feature.geometry)
  if (!bounds.isEmpty()) map.fitBounds(bounds, { padding: 48, maxZoom: 15 })
}

let popupSeq = 0
/** @type {maplibregl.Popup | null} */
let activePopup = null

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function normHouseClient(value) {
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

/** @type {Map<string, { feature: object, lng: number, lat: number }>} */
let outageHouseIndex = new Map()

function ringCentroid(ring) {
  if (!Array.isArray(ring) || !ring.length) return null
  let lng = 0
  let lat = 0
  let n = 0
  for (const point of ring) {
    if (!Array.isArray(point) || point.length < 2) continue
    lng += point[0]
    lat += point[1]
    n += 1
  }
  if (!n) return null
  return { lng: lng / n, lat: lat / n }
}

function featureCentroid(feature) {
  const geometry = feature?.geometry
  if (!geometry) return null
  if (geometry.type === 'Polygon') return ringCentroid(geometry.coordinates?.[0])
  if (geometry.type === 'MultiPolygon') return ringCentroid(geometry.coordinates?.[0]?.[0])
  return null
}

function clearOutageHighlight() {
  outageHouseIndex = new Map()
  if (!mapReady) return
  if (map.getSource('outage-hl')) {
    map.getSource('outage-hl').setData({ type: 'FeatureCollection', features: [] })
  }
  if (map.getSource('outage-hl-labels')) {
    map.getSource('outage-hl-labels').setData({ type: 'FeatureCollection', features: [] })
  }
}

function activeOutageRows(payload) {
  return Object.entries(payload?.houses || {})
    .filter(([, row]) => row?.active)
    .map(([house, row]) => ({ house, row }))
    .sort((a, b) => String(a.house).localeCompare(String(b.house), 'uk', { numeric: true }))
}

function paintOutageHighlight(payload, placeId) {
  if (!mapReady || !map.getSource('outage-hl')) return []
  const aliases = new Set((payload.aliases || []).map((name) => String(name)))
  const activeHouses = new Set()
  for (const [house, row] of Object.entries(payload.houses || {})) {
    if (row?.active) activeHouses.add(normHouseClient(house))
  }
  if (!aliases.size || !activeHouses.size) {
    clearOutageHighlight()
    return []
  }
  const features = (city.features || []).filter((feature) => {
    const props = feature.properties || {}
    if (props.kind === 'street') return false
    if (placeId && props.placeId && props.placeId !== placeId) return false
    if (!aliases.has(String(props.street || ''))) return false
    return activeHouses.has(normHouseClient(props.house))
  })
  // One outline per building footprint (multi-group copies share geometry).
  const seen = new Set()
  const unique = []
  const labels = []
  outageHouseIndex = new Map()
  for (const feature of features) {
    const key = buildingKey(feature)
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(feature)
    const center = featureCentroid(feature)
    const house = String(feature.properties?.house || '')
    if (center && house) {
      outageHouseIndex.set(normHouseClient(house), {
        feature,
        lng: center.lng,
        lat: center.lat,
      })
      labels.push({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [center.lng, center.lat] },
        properties: { house },
      })
    }
  }
  map.getSource('outage-hl').setData({ type: 'FeatureCollection', features: unique })
  if (map.getSource('outage-hl-labels')) {
    map.getSource('outage-hl-labels').setData({ type: 'FeatureCollection', features: labels })
  }
  return unique
}

function fitOutageHighlight(features) {
  if (!mapReady || !features?.length) return
  const bounds = new maplibregl.LngLatBounds()
  for (const feature of features) extendBounds(bounds, feature.geometry)
  if (bounds.isEmpty()) return
  map.fitBounds(bounds, {
    padding: features.length === 1 ? 100 : 72,
    maxZoom: features.length === 1 ? 18 : 17,
    duration: 700,
  })
}

function focusOutageHouse(house) {
  const hit = outageHouseIndex.get(normHouseClient(house))
  if (!hit) return false
  map.flyTo({ center: [hit.lng, hit.lat], zoom: Math.max(map.getZoom(), 18), essential: true })
  showFeaturePopup(hit.feature, [hit.lng, hit.lat])
  return true
}

function lookupLiveHouse(payload, house) {
  if (!payload?.houses || house == null || house === '') return null
  const exact = payload.houses[house]
  if (exact) return exact
  const want = normHouseClient(house)
  for (const [key, row] of Object.entries(payload.houses)) {
    if (normHouseClient(key) === want) return row
  }
  return null
}

function liveOutageHtml(payload, props, { loading = false, error = null } = {}) {
  if (loading) {
    return `<div class="live-outage loading">Уточнення з ДТЕК…</div>`
  }
  if (error) {
    return `<div class="live-outage err">${escapeHtml(error)}</div>`
  }
  if (!payload) return ''
  const houseRow = props.house ? lookupLiveHouse(payload, props.house) : null
  const active = activeOutageRows(payload)
  const parts = []
  if (houseRow?.active) {
    parts.push(
      `<div class="live-outage">` +
        `<div class="live-title">${escapeHtml(houseRow.subType || 'Уточнення відключення')}</div>` +
        `<div>${escapeHtml(houseRow.start || '?')} → ${escapeHtml(houseRow.end || '?')}</div>` +
        (houseRow.groups?.length
          ? `<div class="sub">${escapeHtml(houseRow.groups.map(groupLabel).join(', '))}</div>`
          : '') +
        `</div>`,
    )
  } else if (props.house) {
    parts.push(`<div class="live-outage muted">Немає live-уточнення по цьому будинку (лише графік групи)</div>`)
  }
  if (active.length) {
    const chips = active
      .map(({ house, row }) => {
        const onMap = outageHouseIndex.has(normHouseClient(house))
        const title = escapeHtml(row.subType || 'уточнення')
        const cls = onMap ? 'live-house' : 'live-house off-map'
        const tip = onMap ? title : `${title} (немає контуру на карті)`
        return `<button type="button" class="${cls}" data-outage-house="${escapeHtml(house)}" title="${tip}">${escapeHtml(house)}</button>`
      })
      .join('')
    parts.push(
      `<div class="live-outage houses">` +
        `<div class="live-title">Аварійні / уточнення на вулиці</div>` +
        `<div class="live-house-list">${chips}</div>` +
        `</div>`,
    )
  }
  const stamp = payload.updateTimestamp
    ? ` · ДТЕК ${escapeHtml(payload.updateTimestamp)}`
    : ''
  const cache = payload.cached ? ' · кеш' : ''
  parts.push(
    `<div class="sub">На вулиці live: ${payload.activeCount || 0} з ${payload.houseCount || 0}${stamp}${cache}</div>`,
  )
  return parts.join('')
}

function popupBaseHtml(feature, liveBlock = '') {
  const props = feature.properties
  const isStreet = props.kind === 'street' || !props.house
  // Streets are painted per segment → label only that queue. Buildings may be true multi.
  const allGroups = isStreet
    ? [props.group].filter(Boolean)
    : Array.isArray(props.groups)
      ? props.groups
      : String(props.groups || props.group || '')
          .split('|')
          .filter(Boolean)
  const groups = selected.size
    ? [
        ...allGroups.filter((id) => selected.has(id)),
        ...allGroups.filter((id) => !selected.has(id)),
      ]
    : allGroups
  const minute = targetMinute()
  const cityLine = props.city ? `<div class="sub">${escapeHtml(props.city)}</div>` : ''
  const title = isStreet
    ? escapeHtml(props.street)
    : `${escapeHtml(props.street)}, ${escapeHtml(props.house)}`
  const lines = groups
    .map((id) => {
      const item = groupById.get(id)
      const muted = selected.size && !selected.has(id) ? ' style="opacity:.55"' : ''
      return `<div${muted}><b style="color:${item?.color || '#111'}" title="${escapeHtml(id)}">${groupLabel(id)}</b> · ${STATUS[statusAt(id, minute)] || 'немає слота'}</div>`
    })
    .join('')
  const multiNote = !isStreet && allGroups.length > 1 ? ' · кілька груп' : ''
  return `<div class="popup"><b>${title}</b>${cityLine}<div>${lines}</div><div class="sub">${clockLabel(minute)}${multiNote}</div>${liveBlock}</div>`
}

async function fetchStreetOutages(cityName, streetName) {
  const url = new URL('/api/street-outages', location.origin)
  url.searchParams.set('city', cityName)
  url.searchParams.set('street', streetName)
  const res = await fetch(url)
  const data = await res.json().catch(() => null)
  if (!res.ok || !data?.ok) {
    const error = new Error(data?.error || `HTTP ${res.status}`)
    error.blocked = Boolean(data?.blocked)
    error.geoBlocked = Boolean(data?.geoBlocked)
    throw error
  }
  return data
}

function showFeaturePopup(feature, lngLat) {
  const props = feature.properties || {}
  const seq = ++popupSeq
  if (activePopup) activePopup.remove()
  clearOutageHighlight()

  const popup = new maplibregl.Popup({ closeButton: false, maxWidth: '300px' })
    .setLngLat(lngLat)
    .setHTML(popupBaseHtml(feature, liveOutageHtml(null, props, { loading: true })))
    .addTo(map)
  activePopup = popup
  popup.on('close', () => {
    if (activePopup === popup) activePopup = null
    if (seq === popupSeq) clearOutageHighlight()
  })

  const cityName = props.city
  const streetName = props.street
  if (!cityName || !streetName) {
    popup.setHTML(popupBaseHtml(feature, liveOutageHtml(null, props, { error: 'Немає міста/вулиці для запиту' })))
    return
  }

  void fetchStreetOutages(cityName, streetName)
    .then((payload) => {
      if (seq !== popupSeq || activePopup !== popup) return
      const highlighted = paintOutageHighlight(payload, props.placeId)
      popup.setHTML(popupBaseHtml(feature, liveOutageHtml(payload, props)))
      // Street click / multi-house: zoom so the live ones are actually visible.
      if (highlighted.length && (props.kind === 'street' || !props.house || highlighted.length > 1)) {
        fitOutageHighlight(highlighted)
      }
    })
    .catch((error) => {
      if (seq !== popupSeq || activePopup !== popup) return
      const message = error.geoBlocked
        ? 'ДТЕК блокує IP сервера (Imperva Error 15 / geo) — не порт карти'
        : error.blocked
          ? 'ДТЕК зараз блокує запит (WAF)'
          : error.message || 'Не вдалося взяти уточнення'
      popup.setHTML(popupBaseHtml(feature, liveOutageHtml(null, props, { error: message })))
    })
}

function toggleGroup(id) {
  if (selected.has(id)) selected.delete(id)
  else selected.add(id)
  renderList()
  renderLightGroups()
  paintBuildings()
  fitToSelected()
}

map.on('style.load', () => {
  for (const layer of map.getStyle().layers) {
    const sourceLayer = layer['source-layer'] || ''
    if (sourceLayer === 'building' || /building/i.test(layer.id)) {
      map.setLayoutProperty(layer.id, 'visibility', 'none')
    }
  }

  map.addSource('streets', {
    type: 'geojson',
    data: { type: 'FeatureCollection', features: streetFeatures },
  })
  // Light fills so basemap street names stay readable; multi copies are even softer
  // (same geometry stacked per queue would otherwise blot out labels).
  map.addLayer({
    id: 'streets',
    type: 'fill',
    source: 'streets',
    paint: {
      'fill-color': matchColor(),
      'fill-opacity': ['case', ['get', 'multi'], 0.18, 0.28],
    },
  })
  map.addLayer({
    id: 'streets-outline',
    type: 'line',
    source: 'streets',
    paint: {
      'line-color': ['case', ['get', 'multi'], '#111', '#fff'],
      'line-width': 1,
      'line-opacity': 0.4,
    },
  })

  map.addSource('buildings', {
    type: 'geojson',
    data: { type: 'FeatureCollection', features: city.features || [] },
  })
  map.addLayer({
    id: 'buildings',
    type: 'fill',
    source: 'buildings',
    paint: {
      'fill-color': matchColor(),
      'fill-opacity': ['case', ['get', 'multi'], 0.42, 0.55],
    },
  })
  map.addLayer({
    id: 'buildings-line',
    type: 'line',
    source: 'buildings',
    paint: {
      'line-color': ['case', ['get', 'multi'], '#111', '#fff'],
      'line-width': ['case', ['get', 'multi'], 1.8, 1.1],
      'line-opacity': 0.75,
    },
  })
  map.addSource('outage-hl', {
    type: 'geojson',
    data: { type: 'FeatureCollection', features: [] },
  })
  map.addSource('outage-hl-labels', {
    type: 'geojson',
    data: { type: 'FeatureCollection', features: [] },
  })
  map.addLayer({
    id: 'outage-hl-fill',
    type: 'fill',
    source: 'outage-hl',
    paint: {
      'fill-color': '#dc2626',
      'fill-opacity': 0.45,
    },
  })
  map.addLayer({
    id: 'outage-hl-line',
    type: 'line',
    source: 'outage-hl',
    paint: {
      'line-color': '#7f1d1d',
      'line-width': 3.2,
      'line-opacity': 1,
    },
  })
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
  focusPlace(activePlaceId, { animate: false, persist: Boolean(storedPlaceId) })
  maybeDetectPlace()
  void syncVisiblePlaces().then(() => {
    applyFilter()
    refreshViewportCounts()
    renderList()
    renderLightGroups()
  })

  map.on('moveend', () => {
    scheduleViewportSort()
    schedulePlacesSync()
  })
  map.on('zoomend', () => {
    scheduleViewportSort()
    schedulePlacesSync()
  })

  const hitLayers = ['buildings', 'streets']
  map.on('click', (event) => {
    const feature = map.queryRenderedFeatures(event.point, { layers: hitLayers })[0]
    if (!feature) {
      if (activePopup) activePopup.remove()
      activePopup = null
      clearOutageHighlight()
      return
    }
    showFeaturePopup(feature, event.lngLat)
  })
  map.on('mousemove', (event) => {
    const hit = map.queryRenderedFeatures(event.point, { layers: hitLayers }).length > 0
    map.getCanvas().style.cursor = hit ? 'pointer' : ''
  })
})

function onPlaceChange(event) {
  focusPlace(event.target.value, { animate: true, persist: true })
}

placeSelect.addEventListener('change', onPlaceChange)
placeDock.addEventListener('change', onPlaceChange)

horizonOn.addEventListener('change', () => {
  filterOn = horizonOn.checked
  refreshView()
})

function onHorizonInput(event) {
  setSelectedMinute(Number(event.target.value) * STEP_MIN, { follow: false })
}

horizon.addEventListener('input', onHorizonInput)
horizonDock.addEventListener('input', onHorizonInput)

horizonClock.addEventListener('click', jumpToNow)
horizonClockDock.addEventListener('click', jumpToNow)

for (const button of document.querySelectorAll('[data-nudge]')) {
  button.addEventListener('click', () => {
    nudgeMinute(Number(button.dataset.nudge) || 0)
  })
}

// MapLibre 4.7 restarts each keydown from the live zoom, so holding +/− lands on the same step.
// Own the keys: Ctrl +/− steps the schedule, bare +/− zooms (and repeats), arrows pan.
const PAN_PX = 100
const BEARING_STEP = 15
const PITCH_STEP = 10
const KEY_REPEAT_MS = 180

let zoomTarget = null
let pitchTarget = null
let bearingTarget = null
let zoomRepeatAt = 0
let pitchRepeatAt = 0
let bearingRepeatAt = 0

function allowKeyRepeat(event, readyAt) {
  if (!event.repeat) return true
  return performance.now() >= readyAt
}

function blocksMapKeys(el) {
  if (!(el instanceof HTMLElement)) return false
  if (el.isContentEditable) return true
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) return true
  if (el instanceof HTMLInputElement && el.type !== 'checkbox' && el.type !== 'radio') return true
  return false
}

/** Same keys MapLibre zooms with, plus a literal +/− on other layouts. */
function plusMinusDirection(event) {
  switch (event.code) {
    case 'NumpadAdd':
    case 'Equal':
      return 1
    case 'NumpadSubtract':
    case 'Minus':
      return -1
    default:
      break
  }
  if (event.key === '+' || event.key === '=') return 1
  if (event.key === '-' || event.key === '_') return -1
  return 0
}

function easeMap(options) {
  map.easeTo({
    duration: 300,
    easing: (t) => t * (2 - t),
    essential: true,
    ...options,
  })
}

document.addEventListener(
  'keydown',
  (event) => {
    const zoomDir = plusMinusDirection(event)
    if ((event.ctrlKey || event.metaKey) && !event.altKey && zoomDir) {
      if (blocksMapKeys(event.target)) return
      event.preventDefault()
      event.stopPropagation()
      if (!event.repeat) nudgeMinute(zoomDir)
      return
    }
    if (event.altKey || event.ctrlKey || event.metaKey) return
    if (blocksMapKeys(event.target)) return

    if (zoomDir) {
      event.preventDefault()
      event.stopPropagation()
      if (!allowKeyRepeat(event, zoomRepeatAt)) return
      zoomRepeatAt = performance.now() + KEY_REPEAT_MS
      const step = event.shiftKey ? 2 : 1
      if (zoomTarget == null) zoomTarget = map.getZoom()
      zoomTarget = Math.min(map.getMaxZoom(), Math.max(map.getMinZoom(), zoomTarget + zoomDir * step))
      easeMap({ zoom: zoomTarget })
      return
    }

    let xDir = 0
    let yDir = 0
    if (event.key === 'ArrowLeft') xDir = -1
    else if (event.key === 'ArrowRight') xDir = 1
    else if (event.key === 'ArrowUp') yDir = -1
    else if (event.key === 'ArrowDown') yDir = 1
    else return

    event.preventDefault()
    event.stopPropagation()

    if (event.shiftKey && xDir) {
      if (!allowKeyRepeat(event, bearingRepeatAt)) return
      bearingRepeatAt = performance.now() + KEY_REPEAT_MS
      if (bearingTarget == null) bearingTarget = map.getBearing()
      bearingTarget += xDir * BEARING_STEP
      easeMap({ bearing: bearingTarget })
      return
    }
    if (event.shiftKey && yDir) {
      if (!allowKeyRepeat(event, pitchRepeatAt)) return
      pitchRepeatAt = performance.now() + KEY_REPEAT_MS
      if (pitchTarget == null) pitchTarget = map.getPitch()
      // ArrowUp pitches up (look toward the horizon), ArrowDown flattens.
      pitchTarget = Math.min(
        map.getMaxPitch(),
        Math.max(map.getMinPitch(), pitchTarget + -yDir * PITCH_STEP),
      )
      easeMap({ pitch: pitchTarget })
      return
    }

    pitchTarget = null
    bearingTarget = null
    easeMap({
      center: map.getCenter(),
      offset: [-xDir * PAN_PX, -yDir * PAN_PX],
    })
  },
  true,
)

document.addEventListener('keyup', (event) => {
  if (plusMinusDirection(event)) zoomTarget = null
  if (event.key === 'ArrowUp' || event.key === 'ArrowDown') pitchTarget = null
  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') bearingTarget = null
})

list.addEventListener('toggle', (event) => {
  const details = event.target
  if (!(details instanceof HTMLDetailsElement)) return
  const id = details.dataset.fold
  if (!id) return
  if (details.open) expandedGroups.add(id)
  else expandedGroups.delete(id)
}, true)

list.addEventListener('click', (event) => {
  const jump = event.target.closest('[data-minute]')
  if (jump) {
    setSelectedMinute(Number(jump.dataset.minute), { follow: false })
    return
  }
  if (event.target.closest('summary, .fold-static')) return
  const button = event.target.closest('[data-group]')
  if (!button) return
  toggleGroup(button.dataset.group)
})

lightGroups.addEventListener('click', (event) => {
  const button = event.target.closest('[data-group]')
  if (!button) return
  toggleGroup(button.dataset.group)
})

document.querySelector('#show-all').addEventListener('click', () => {
  selected.clear()
  filterOn = true
  horizonOn.checked = true
  searchInput.value = ''
  hideSearchSuggest()
  jumpToNow()
  setPanelOpen(false)
})

searchInput.addEventListener('input', () => {
  const rows = suggestAddresses(searchInput.value)
  renderSearchSuggest(rows)
})

searchSuggest.addEventListener('click', (event) => {
  const button = event.target.closest('[data-suggest]')
  if (!button) return
  const rows = suggestAddresses(searchInput.value)
  focusAddress(rows[Number(button.dataset.suggest)])
})

searchInput.addEventListener('keydown', (event) => {
  const rows = searchSuggest.hidden ? [] : suggestAddresses(searchInput.value)
  if (event.key === 'ArrowDown') {
    if (!rows.length) return
    event.preventDefault()
    if (searchSuggest.hidden) renderSearchSuggest(rows)
    searchActive = Math.min(rows.length - 1, searchActive + 1)
    markSearchActive(rows)
    return
  }
  if (event.key === 'ArrowUp') {
    if (!rows.length) return
    event.preventDefault()
    searchActive = Math.max(-1, searchActive - 1)
    markSearchActive(rows)
    return
  }
  if (event.key === 'Enter') {
    if (!rows.length) {
      const fallback = suggestAddresses(searchInput.value)
      if (fallback[0]) {
        event.preventDefault()
        focusAddress(fallback[0])
      }
      return
    }
    event.preventDefault()
    focusAddress(rows[searchActive >= 0 ? searchActive : 0])
    return
  }
  if (event.key === 'Escape') {
    hideSearchSuggest()
  }
})

document.addEventListener('click', (event) => {
  const outageBtn = event.target.closest('[data-outage-house]')
  if (outageBtn) {
    event.preventDefault()
    event.stopPropagation()
    const house = outageBtn.getAttribute('data-outage-house')
    if (house && !outageBtn.classList.contains('off-map')) focusOutageHouse(house)
    return
  }
  if (event.target.closest('.search-wrap')) return
  hideSearchSuggest()
})

panelOpen.addEventListener('click', () => setPanelOpen(true))
panelClose.addEventListener('click', () => setPanelOpen(false))
panelBackdrop.addEventListener('click', () => setPanelOpen(false))

function tickClock() {
  if (followNow) refreshView()
  else {
    const rel = relativeLabel(selectedMinute, nowMinute())
    horizonRel.textContent = rel
    horizonRelDock.textContent = rel
  }
}

function armMinuteTimer() {
  const delay = 60_000 - (Date.now() % 60_000) + 100
  setTimeout(() => {
    tickClock()
    setInterval(tickClock, 60_000)
  }, delay)
}

armMinuteTimer()

/** After server cron refreshes map.json, reload the tab so sidebar date/slots catch up. */
let scheduleReloadArmed = false

async function checkScheduleMeta() {
  if (scheduleReloadArmed) return
  try {
    const res = await fetch('/schedule-meta.json', { cache: 'no-store' })
    if (!res.ok) return
    const meta = await res.json()
    if (!meta?.today) return
    if (meta.today === city.today && meta.updatedAt === city.updatedAt) return
    // Meta can briefly lead city.json while map:build still runs — wait until both match.
    const cityRes = await fetch('/city.json', { cache: 'no-store' })
    if (!cityRes.ok) return
    const next = await cityRes.json()
    if (next?.today !== meta.today || next?.updatedAt !== meta.updatedAt) {
      console.info('schedule: meta ahead of city.json, waiting for build', meta, {
        cityToday: next?.today,
        cityUpdatedAt: next?.updatedAt,
      })
      return
    }
    scheduleReloadArmed = true
    console.info('schedule: newer map on disk', meta, '— reloading')
    location.reload()
  } catch {
    // server mid-restart / offline
  }
}

setInterval(checkScheduleMeta, 60_000)
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') void checkScheduleMeta()
})

if (window.matchMedia('(max-width: 800px)').matches) setPanelOpen(false)
