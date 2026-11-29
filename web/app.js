const STATUS = {
  yes: 'Світло є',
  no: 'Світла немає',
  maybe: 'Можливе відключення',
}

const STEP_MIN = 10
const DAY_STEPS = (24 * 60) / STEP_MIN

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
const storedPlaceId = localStorage.getItem('map-yasno-place')
const initialPlace =
  placeById.get(storedPlaceId) ||
  placeById.get(city.defaultPlaceId) ||
  places[0]

const groupById = new Map(city.groups.map((group) => [group.id, group]))
const selected = new Set()
let query = ''
let filterOn = true
let followNow = true
let selectedMinute = 0
let activePlaceId = initialPlace.id

/** Same address set on the map → paired queues (дві лінії), e.g. 6.1 ↔ 16.1. */
function buildTwins() {
  const sets = new Map(city.groups.map((group) => [group.id, new Set()]))
  for (const [index, feature] of city.features.entries()) {
    for (const id of groupIds(feature.properties.groups)) {
      sets.get(id)?.add(index)
    }
  }
  const twins = new Map()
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
      twins.set(ids[i], ids[j])
      twins.set(ids[j], ids[i])
    }
  }
  return twins
}

const twins = buildTwins()

const summary = document.querySelector('#summary')
const list = document.querySelector('#groups')
const placeSelect = document.querySelector('#place')
const horizon = document.querySelector('#horizon')
const horizonOn = document.querySelector('#horizon-on')
const horizonClock = document.querySelector('#horizon-clock')
const horizonRel = document.querySelector('#horizon-rel')
const baseSummary = `${city.matchedBuildings.toLocaleString('uk')} будинків на карті з ${city.dtekHouses.toLocaleString('uk')} адрес ДТЕК. Графік ${city.today || ''}.`

placeSelect.innerHTML = places
  .map(
    (place) =>
      `<option value="${place.id}"${place.id === activePlaceId ? ' selected' : ''}>${place.label}</option>`,
  )
  .join('')

function syncDocumentTitle() {
  const place = placeById.get(activePlaceId)
  const label = place?.label || city.city || 'Карта'
  document.title = `${label} · групи ДТЕК`
}

function focusPlace(placeId, { animate = true } = {}) {
  const place = placeById.get(placeId) || places[0]
  if (!place) return
  activePlaceId = place.id
  placeSelect.value = place.id
  localStorage.setItem('map-yasno-place', place.id)
  syncDocumentTitle()
  if (!mapReady) return
  const center = place.center || [34.61, 48.52]
  const zoom = place.zoom ?? 12
  if (animate) map.flyTo({ center, zoom, essential: true })
  else map.jumpTo({ center, zoom })
}

syncDocumentTitle()

horizon.min = '0'
horizon.max = String(DAY_STEPS - 1)
horizon.step = '1'
horizonOn.checked = filterOn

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

function relativeLabel(selected, now) {
  const diff = snapMinute(selected) - snapMinute(now)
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
  horizon.value = String(sliderMinute / STEP_MIN)
  horizonClock.textContent = clockLabel(targetMinute())
  horizonRel.textContent = relativeLabel(targetMinute(), nowMinute())
  horizon.classList.toggle('live', followNow)
}

function groupIds(value) {
  return String(value || '')
    .split('|')
    .filter(Boolean)
}

function hasLight(groups, minute) {
  return groups.length > 0 && groups.every((id) => statusAt(id, minute) === 'yes')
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

function renderList() {
  const minute = targetMinute()
  list.innerHTML = city.groups
    .map((group) => {
      const onMap = group.onMap || 0
      const active = selected.has(group.id) ? ' active' : ''
      const empty = onMap ? '' : ' empty'
      const off = filterOn && statusAt(group.id, minute) !== 'yes' ? ' off' : ''
      const twin = twins.get(group.id)
      const twinNote = twin ? ` · ті самі адреси що ${groupLabel(twin)}` : ''
      const light = lightHoursLabel(group)
      const countTitle = onMap
        ? `${onMap.toLocaleString('uk')} на карті з ${group.houses.toLocaleString('uk')} адрес ДТЕК · ${light}${twinNote}`
        : `${group.houses.toLocaleString('uk')} адрес ДТЕК, на карті 0 · ${light}${twinNote}`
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

function refreshSummary() {
  const minute = targetMinute()
  if (!filterOn) {
    summary.textContent = `${baseSummary} Час на графіку ${clockLabel(minute)}${followNow ? ' (зараз)' : ''}.`
    return
  }
  const shown = city.features.filter((feature) => hasLight(groupIds(feature.properties.groups), minute)).length
  const when = followNow ? 'зараз' : relativeLabel(minute, nowMinute())
  summary.textContent = `Світло ${when}, о ${clockLabel(minute)}. На карті ${shown.toLocaleString('uk')} будинків.`
}

function paintBuildings() {
  if (!map.getLayer('buildings')) return
  map.setPaintProperty('buildings', 'fill-color', matchColor())
  applyFilter()
}

function refreshView() {
  syncHorizonControls()
  renderList()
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

selectedMinute = snapMinute(nowMinute())
syncHorizonControls()
renderList()
refreshSummary()

let mapReady = false
const map = new maplibregl.Map({
  container: 'map',
  style: 'https://tiles.openfreemap.org/styles/positron',
  center: initialPlace.center || [34.61, 48.52],
  zoom: initialPlace.zoom ?? 12,
})
map.addControl(new maplibregl.NavigationControl(), 'top-right')
mapReady = true

placeSelect.addEventListener('change', () => {
  focusPlace(placeSelect.value, { animate: true })
})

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

function lightFilter() {
  const minute = targetMinute()
  const dark = city.groups.filter((group) => statusAt(group.id, minute) !== 'yes').map((group) => group.id)
  const wrapped = ['concat', '|', ['get', 'groups'], '|']
  return dark.map((id) => ['==', ['index-of', `|${id}|`, wrapped], -1])
}

function selectedFilter() {
  if (!selected.size) return null
  const wrapped = ['concat', '|', ['get', 'groups'], '|']
  return [
    'any',
    ...[...selected].map((id) => ['>=', ['index-of', `|${id}|`, wrapped], 0]),
  ]
}

function applyFilter() {
  if (!map.getLayer('buildings')) return
  const filters = ['all']
  const byGroup = selectedFilter()
  if (byGroup) filters.push(byGroup)
  if (query) {
    filters.push([
      'any',
      ['>=', ['index-of', query, ['downcase', ['get', 'street']]], 0],
      ['>=', ['index-of', query, ['downcase', ['get', 'house']]], 0],
    ])
  }
  if (filterOn) filters.push(...lightFilter())
  const filter = filters.length > 1 ? filters : null
  map.setFilter('buildings', filter)
  map.setFilter('buildings-line', filter)
}

function featuresForSelected() {
  if (!selected.size) return city.features
  return city.features.filter((feature) =>
    groupIds(feature.properties.groups).some((id) => selected.has(id)),
  )
}

function fitToSelected() {
  if (!selected.size) return
  const features = featuresForSelected()
  if (!features.length) return
  const bounds = new maplibregl.LngLatBounds()
  for (const feature of features) {
    for (const point of feature.geometry.coordinates[0]) bounds.extend(point)
  }
  if (!bounds.isEmpty()) map.fitBounds(bounds, { padding: 48, maxZoom: 15 })
}

map.on('style.load', () => {
  for (const layer of map.getStyle().layers) {
    const sourceLayer = layer['source-layer'] || ''
    if (sourceLayer === 'building' || /building/i.test(layer.id)) {
      map.setLayoutProperty(layer.id, 'visibility', 'none')
    }
  }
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
      'fill-opacity': 0.82,
    },
  })
  map.addLayer({
    id: 'buildings-line',
    type: 'line',
    source: 'buildings',
    paint: {
      'line-color': ['case', ['get', 'multi'], '#111', '#fff'],
      'line-width': ['case', ['get', 'multi'], 1.6, 0.6],
    },
  })
  focusPlace(activePlaceId, { animate: false })

  map.on('click', 'buildings', (event) => {
    const feature = event.features?.[0]
    if (!feature) return
    const props = feature.properties
    const groups = Array.isArray(props.groups)
      ? props.groups
      : String(props.groups || '')
          .split('|')
          .filter(Boolean)
    const minute = targetMinute()
    const cityLine = props.city
      ? `<div class="sub">${props.city}</div>`
      : ''
    const lines = groups
      .map((id) => {
        const item = groupById.get(id)
        return `<div><b style="color:${item?.color || '#111'}" title="${id}">${groupLabel(id)}</b> · ${STATUS[statusAt(id, minute)] || 'немає слота'}</div>`
      })
      .join('')
    const multiNote = groups.length > 1 ? ' · кілька ліній' : ''
    new maplibregl.Popup({ closeButton: false, maxWidth: '280px' })
      .setLngLat(event.lngLat)
      .setHTML(
        `<div class="popup"><b>${props.street}, ${props.house}</b>${cityLine}<div>${lines}</div><div class="sub">${clockLabel(minute)}${multiNote}</div></div>`,
      )
      .addTo(map)
  })
  map.on('mouseenter', 'buildings', () => {
    map.getCanvas().style.cursor = 'pointer'
  })
  map.on('mouseleave', 'buildings', () => {
    map.getCanvas().style.cursor = ''
  })
  applyFilter()
})

horizonOn.addEventListener('change', () => {
  filterOn = horizonOn.checked
  refreshView()
})

horizon.addEventListener('input', () => {
  setSelectedMinute(Number(horizon.value) * STEP_MIN, { follow: false })
})

horizonClock.addEventListener('click', () => {
  jumpToNow()
})

list.addEventListener('click', (event) => {
  const button = event.target.closest('[data-group]')
  if (!button) return
  const id = button.dataset.group
  if (selected.has(id)) selected.delete(id)
  else selected.add(id)
  renderList()
  paintBuildings()
  fitToSelected()
})

document.querySelector('#show-all').addEventListener('click', () => {
  selected.clear()
  query = ''
  filterOn = true
  horizonOn.checked = true
  document.querySelector('#search').value = ''
  jumpToNow()
})

document.querySelector('#search').addEventListener('input', (event) => {
  query = event.target.value.trim().toLowerCase()
  if (map.getLayer('buildings')) applyFilter()
})

function tickClock() {
  if (followNow) refreshView()
  else {
    horizonRel.textContent = relativeLabel(selectedMinute, nowMinute())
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
