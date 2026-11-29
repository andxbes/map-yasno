const STATUS = {
  yes: 'Світло є',
  no: 'Світла немає',
  maybe: 'Можливе відключення',
}

const STEP_MIN = 10
const DAY_STEPS = (24 * 60) / STEP_MIN
const PLACE_KEY = 'map-yasno-place'

const summary = document.querySelector('#summary')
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
let query = ''
let filterOn = true
let followNow = true
let selectedMinute = 0
let twins = new Map()
let mapReady = false

const streetFeatures = Array.isArray(city.streets) ? city.streets : []
const baseSummary = `${city.matchedBuildings.toLocaleString('uk')} будинків` +
  (city.matchedStreets
    ? ` · ${city.matchedStreets.toLocaleString('uk')} вулиць`
    : '') +
  ` на карті з ${city.dtekHouses.toLocaleString('uk')} адрес ДТЕК. Графік ${city.today || ''}.`

/** Centroids for cheap viewport group counts (buildings only). */
const buildingIndex = (Array.isArray(city.features) ? city.features : []).flatMap((feature) => {
  const ids = groupIds(feature.properties?.groups)
  if (!ids.length) return []
  const ring = feature.geometry?.coordinates?.[0]
  if (!Array.isArray(ring) || !ring.length) return []
  let lng = 0
  let lat = 0
  for (const point of ring) {
    lng += point[0]
    lat += point[1]
  }
  const n = ring.length
  return [{ ids, lng: lng / n, lat: lat / n }]
})
let viewportCounts = new Map(city.groups.map((group) => [group.id, 0]))
let viewportSortTimer = 0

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

/** Same address set on the map → paired queues (дві лінії). Deferred so first paint isn't blocked. */
function buildTwins() {
  const sets = new Map(city.groups.map((group) => [group.id, new Set()]))
  for (const [index, feature] of city.features.entries()) {
    for (const id of groupIds(feature.properties.groups)) {
      sets.get(id)?.add(index)
    }
  }
  const next = new Map()
  const ids = city.groups.map((group) => group.id)
  for (let i = 0; i < ids.length; i += 1) {
    for (let j = i + 1; j < ids.length; j += 1) {
      const left = sets.get(ids[i])
      const right = sets.get(ids[j])
      if (!left?.size || left.size !== right.size) continue
      let same = true
      for (const key of left) {
        if (!right.has(key)) {
          same = false
          break
        }
      }
      if (!same) continue
      next.set(ids[i], ids[j])
      next.set(ids[j], ids[i])
    }
  }
  twins = next
  renderList()
  renderLightGroups()
  refreshSummary()
  paintBuildings()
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

/** Twin queues (same addresses) → lit if either is lit; otherwise every group must be lit. */
function hasLight(groups, minute) {
  if (!groups.length) return false
  if (groups.length === 2 && twins.get(groups[0]) === groups[1]) {
    return groups.some((id) => statusAt(id, minute) === 'yes')
  }
  return groups.every((id) => statusAt(id, minute) === 'yes')
}

/** For list sort/dimming: a twin counts as lit while its partner has light. */
function groupEffectivelyLit(groupId, minute) {
  if (statusAt(groupId, minute) === 'yes') return true
  const other = twins.get(groupId)
  return Boolean(other && statusAt(other, minute) === 'yes')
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
  for (const row of buildingIndex) {
    if (row.lng < west || row.lng > east || row.lat < south || row.lat > north) continue
    for (const id of row.ids) {
      if (next.has(id)) next.set(id, next.get(id) + 1)
    }
  }
  viewportCounts = next
  return next
}

function sortedGroups() {
  const minute = targetMinute()
  const counts = viewportCounts
  return [...city.groups].sort((a, b) => {
    if (filterOn) {
      const aLit = groupEffectivelyLit(a.id, minute) ? 1 : 0
      const bLit = groupEffectivelyLit(b.id, minute) ? 1 : 0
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
  list.innerHTML = sortedGroups()
    .map((group) => {
      const onMap = group.onMap || 0
      const inView = viewportCounts.get(group.id) || 0
      const active = selected.has(group.id) ? ' active' : ''
      const empty = onMap ? '' : ' empty'
      const dark = filterOn && !groupEffectivelyLit(group.id, minute)
      const outOfView = inView === 0
      const off = dark || outOfView ? ' off' : ''
      const twin = twins.get(group.id)
      const twinNote = twin ? ` · ті самі адреси що ${groupLabel(twin)}` : ''
      const light = lightHoursLabel(group)
      const countTitle = `${inView.toLocaleString('uk')} у видимій області · ${onMap.toLocaleString('uk')} на карті · ${group.houses.toLocaleString('uk')} адрес ДТЕК · ${light}${twinNote}`
      return `<li><button type="button" class="group${active}${empty}${off}" data-group="${group.id}" title="${countTitle}">
        <span class="swatch" style="background:${group.color}"></span>
        <span class="name">${groupLabel(group.id)}${
          twin ? `<span class="twin">↔ ${groupLabel(twin)}</span>` : ''
        }</span>
        <span class="meta">
          <span class="light">${light}</span>
          <span class="count">${group.houses.toLocaleString('uk')}</span>
        </span>
        ${paintBar(group)}
      </button></li>`
    })
    .join('')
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
    (group) => (group.onMap || 0) > 0 && groupEffectivelyLit(group.id, minute),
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
  const shown = city.features.filter((feature) =>
    hasLight(groupIds(feature.properties.groups), minute),
  ).length
  const when = followNow ? 'зараз' : relativeLabel(minute, nowMinute())
  summary.textContent = `Світло ${when}, о ${clockLabel(minute)}. На карті ${shown.toLocaleString('uk')} будинків.`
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

function nudgeMinute(steps) {
  const base = followNow ? nowMinute() : selectedMinute
  setSelectedMinute(base + steps * STEP_MIN, { follow: false })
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
map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right')
mapReady = true

function matchColor() {
  if (selected.size === 1) {
    const id = [...selected][0]
    return groupById.get(id)?.color || '#a8a29e'
  }
  if (selected.size > 1) {
    // Prefer a selected queue's color, not another (possibly lit) primary on the feature.
    const wrapped = ['concat', '|', ['get', 'groups'], '|']
    const expr = ['case']
    for (const id of selected) {
      expr.push(
        ['>=', ['index-of', `|${id}|`, wrapped], 0],
        groupById.get(id)?.color || '#a8a29e',
      )
    }
    expr.push('#a8a29e')
    return expr
  }
  const expr = ['match', ['get', 'group']]
  for (const group of city.groups) expr.push(group.id, group.color)
  expr.push('#a8a29e')
  return expr
}

/**
 * «Де є світло»:
 * - streets: only the painted primary `group` (minority second queue on a shared
 *   street name must not hide the whole corridor)
 * - buildings, no selection: twin pair → either lit; otherwise every group lit
 * - buildings, with selection: lit if any *selected* group on the feature is lit
 *   (so selecting 6.1 is not blocked by twin 16.1 being dark, and vice versa)
 */
function lightFilter({ primaryOnly = false } = {}) {
  const minute = targetMinute()
  const lit = city.groups
    .filter((group) => statusAt(group.id, minute) === 'yes')
    .map((group) => group.id)
  const dark = city.groups
    .filter((group) => statusAt(group.id, minute) !== 'yes')
    .map((group) => group.id)

  if (primaryOnly) {
    if (!dark.length) return []
    return [['!', ['in', ['get', 'group'], ['literal', dark]]]]
  }

  const wrapped = ['concat', '|', ['get', 'groups'], '|']

  if (selected.size) {
    const litSelected = [...selected].filter((id) => lit.includes(id))
    if (!litSelected.length) return [['boolean', false]]
    return [
      [
        'any',
        ...litSelected.map((id) => ['>=', ['index-of', `|${id}|`, wrapped], 0]),
      ],
    ]
  }

  if (!dark.length) return []

  const hide = []
  const handledTwins = new Set()
  for (const id of dark) {
    const other = twins.get(id)
    if (other) {
      const key = [id, other].sort().join('\0')
      if (handledTwins.has(key)) continue
      handledTwins.add(key)
      if (dark.includes(other)) {
        // Both twin queues dark → hide features that list either id.
        hide.push([
          'all',
          ['==', ['index-of', `|${id}|`, wrapped], -1],
          ['==', ['index-of', `|${other}|`, wrapped], -1],
        ])
      }
      // Partner lit → twin OR: do not hide just because this id is dark.
      continue
    }
    hide.push(['==', ['index-of', `|${id}|`, wrapped], -1])
  }
  return hide
}

function selectedFilter() {
  if (!selected.size) return null
  // Match any listed group — twin streets keep primary=6.1, so primary-only
  // matching would permanently hide 16.1 corridors.
  const wrapped = ['concat', '|', ['get', 'groups'], '|']
  return [
    'any',
    ...[...selected].map((id) => ['>=', ['index-of', `|${id}|`, wrapped], 0]),
  ]
}

function layerFilter({ includeHouse = true, primaryLight = false } = {}) {
  const filters = ['all']
  const byGroup = selectedFilter()
  if (byGroup) filters.push(byGroup)
  if (query) {
    const parts = [['>=', ['index-of', query, ['downcase', ['get', 'street']]], 0]]
    if (includeHouse) {
      parts.push(['>=', ['index-of', query, ['downcase', ['to-string', ['get', 'house']]]], 0])
    }
    filters.push(['any', ...parts])
  }
  if (filterOn) filters.push(...lightFilter({ primaryOnly: primaryLight }))
  return filters.length > 1 ? filters : null
}

function applyFilter() {
  const buildingFilter = layerFilter({ includeHouse: true, primaryLight: false })
  const streetFilter = layerFilter({ includeHouse: false, primaryLight: true })
  if (map.getLayer('buildings')) {
    map.setFilter('buildings', buildingFilter)
    map.setFilter('buildings-line', buildingFilter)
  }
  if (map.getLayer('streets')) map.setFilter('streets', streetFilter)
  if (map.getLayer('streets-outline')) map.setFilter('streets-outline', streetFilter)
}

function featuresForSelected({ placeId = null } = {}) {
  const pool = [...city.features, ...streetFeatures]
  return pool.filter((feature) => {
    if (placeId && feature.properties.placeId !== placeId) return false
    if (!selected.size) return true
    return groupIds(feature.properties.groups).some((id) => selected.has(id))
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

function showFeaturePopup(feature, lngLat) {
  const props = feature.properties
  const allGroups = Array.isArray(props.groups)
    ? props.groups
    : String(props.groups || '')
        .split('|')
        .filter(Boolean)
  // When groups are selected, lead with those — don't let a lit twin dominate the popup.
  const groups = selected.size
    ? [
        ...allGroups.filter((id) => selected.has(id)),
        ...allGroups.filter((id) => !selected.has(id)),
      ]
    : allGroups
  const minute = targetMinute()
  const cityLine = props.city ? `<div class="sub">${props.city}</div>` : ''
  const title =
    props.kind === 'street' || !props.house
      ? props.street
      : `${props.street}, ${props.house}`
  const lines = groups
    .map((id) => {
      const item = groupById.get(id)
      const muted = selected.size && !selected.has(id) ? ' style="opacity:.55"' : ''
      return `<div${muted}><b style="color:${item?.color || '#111'}" title="${id}">${groupLabel(id)}</b> · ${STATUS[statusAt(id, minute)] || 'немає слота'}</div>`
    })
    .join('')
  const extra =
    props.kind === 'street' && props.houses
      ? ` · ${Number(props.houses).toLocaleString('uk')} адрес ДТЕК`
      : ''
  const multiNote = allGroups.length > 1 ? ' · кілька груп' : ''
  new maplibregl.Popup({ closeButton: false, maxWidth: '280px' })
    .setLngLat(lngLat)
    .setHTML(
      `<div class="popup"><b>${title}</b>${cityLine}<div>${lines}</div><div class="sub">${clockLabel(minute)}${extra}${multiNote}</div></div>`,
    )
    .addTo(map)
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
  // Streets under buildings: corridors for coverage, houses on top with clearer outlines
  map.addLayer({
    id: 'streets',
    type: 'fill',
    source: 'streets',
    paint: {
      'fill-color': matchColor(),
      'fill-opacity': 0.38,
    },
  })
  map.addLayer({
    id: 'streets-outline',
    type: 'line',
    source: 'streets',
    paint: {
      'line-color': ['case', ['get', 'multi'], '#111', '#fff'],
      'line-width': 1,
      'line-opacity': 0.55,
    },
  })

  map.addSource('buildings', {
    type: 'geojson',
    data: { type: 'FeatureCollection', features: city.features },
  })
  map.addLayer({
    id: 'buildings',
    type: 'fill',
    source: 'buildings',
    paint: {
      'fill-color': matchColor(),
      'fill-opacity': 0.88,
    },
  })
  map.addLayer({
    id: 'buildings-line',
    type: 'line',
    source: 'buildings',
    paint: {
      'line-color': ['case', ['get', 'multi'], '#111', '#fff'],
      'line-width': ['case', ['get', 'multi'], 1.8, 1.1],
    },
  })
  focusPlace(activePlaceId, { animate: false, persist: Boolean(storedPlaceId) })
  maybeDetectPlace()
  applyFilter()
  refreshViewportCounts()
  renderList()
  renderLightGroups()

  map.on('moveend', scheduleViewportSort)
  map.on('zoomend', scheduleViewportSort)

  const hitLayers = ['buildings', 'streets']
  map.on('click', (event) => {
    const feature = map.queryRenderedFeatures(event.point, { layers: hitLayers })[0]
    if (!feature) return
    showFeaturePopup(feature, event.lngLat)
  })
  map.on('mousemove', (event) => {
    const hit = map.queryRenderedFeatures(event.point, { layers: hitLayers }).length > 0
    map.getCanvas().style.cursor = hit ? 'pointer' : ''
  })
})

queueMicrotask(() => {
  if (typeof requestIdleCallback === 'function') requestIdleCallback(buildTwins, { timeout: 1500 })
  else setTimeout(buildTwins, 0)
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

// Arrow keys nudge the schedule (±10 min). Capture before MapLibre pans the map.
document.addEventListener(
  'keydown',
  (event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    if (event.altKey || event.ctrlKey || event.metaKey) return
    const el = event.target
    if (el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) return
    if (el instanceof HTMLInputElement && el.type !== 'range' && el.type !== 'checkbox') return
    event.preventDefault()
    nudgeMinute(event.key === 'ArrowRight' ? 1 : -1)
  },
  true,
)

list.addEventListener('click', (event) => {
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
  query = ''
  filterOn = true
  horizonOn.checked = true
  document.querySelector('#search').value = ''
  jumpToNow()
  setPanelOpen(false)
})

document.querySelector('#search').addEventListener('input', (event) => {
  query = event.target.value.trim().toLowerCase()
  applyFilter()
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

if (window.matchMedia('(max-width: 800px)').matches) setPanelOpen(false)
