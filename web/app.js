const STATUS = {
  yes: 'Світло є',
  no: 'Світла немає',
  maybe: 'Можливе відключення',
}

const city = await fetch('/city.json').then((res) => {
  if (!res.ok) throw new Error('city.json')
  return res.json()
})

const groupById = new Map(city.groups.map((group) => [group.id, group]))
const selected = new Set()
let mode = 'group'
let query = ''
let horizonHours = null

const summary = document.querySelector('#summary')
const list = document.querySelector('#groups')
const horizon = document.querySelector('#horizon')
const baseSummary = `${city.matchedBuildings.toLocaleString('uk')} будинків на карті з ${city.dtekHouses.toLocaleString('uk')} адрес ДТЕК. Графік ${city.today || ''}.`
summary.textContent = baseSummary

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

function hourStatus(group, hour) {
  const minute = hour * 60 + 30
  return statusAt(group.id, minute)
}

function clockLabel(minute) {
  const hour = Math.floor(minute / 60)
  const rest = minute % 60
  return `${String(hour).padStart(2, '0')}:${String(rest).padStart(2, '0')}`
}

function hoursAheadLabel(hours) {
  if (hours === 0) return 'Зараз'
  const mod10 = hours % 10
  const mod100 = hours % 100
  let word = 'годин'
  if (mod10 === 1 && mod100 !== 11) word = 'годину'
  else if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) word = 'години'
  return `Через ${hours} ${word}`
}

function targetMinute() {
  const minute = nowMinute() + (horizonHours || 0) * 60
  return Math.min(minute, 24 * 60 - 1)
}

function fillHorizon() {
  const previous = horizon.value
  const minute = nowMinute()
  const options = ['<option value="">Без фільтра</option>']
  for (let hours = 0; hours <= 24; hours += 1) {
    const at = minute + hours * 60
    if (at >= 24 * 60) break
    options.push(`<option value="${hours}">${hoursAheadLabel(hours)} · ${clockLabel(at)}</option>`)
  }
  horizon.innerHTML = options.join('')
  const stillThere = [...horizon.options].some((option) => option.value === previous)
  horizon.value = stillThere ? previous : ''
  if (!stillThere) horizonHours = null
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
  const mark = horizonHours == null ? -1 : Math.floor(targetMinute() / 60)
  return `<span class="bar">${Array.from({ length: 24 }, (_, hour) => {
    const status = hourStatus(group, hour)
    const marked = hour === mark ? ' mark' : ''
    return `<i class="${status || ''}${marked}"></i>`
  }).join('')}</span>`
}

function renderList() {
  list.innerHTML = city.groups
    .map((group) => {
      const active = selected.has(group.id) ? ' active' : ''
      const empty = group.houses ? '' : ' empty'
      const off = horizonHours != null && statusAt(group.id, targetMinute()) !== 'yes' ? ' off' : ''
      return `<li><button type="button" class="group${active}${empty}${off}" data-group="${group.id}">
        <span class="swatch" style="background:${group.color}"></span>
        <span class="name">${group.id}</span>
        <span class="count">${group.houses.toLocaleString('uk')}</span>
        ${paintBar(group)}
      </button></li>`
    })
    .join('')
}

function refreshSummary() {
  if (horizonHours == null) {
    summary.textContent = baseSummary
    return
  }
  const minute = targetMinute()
  const shown = city.features.filter((feature) => hasLight(groupIds(feature.properties.groups), minute)).length
  const when = horizonHours === 0 ? 'зараз' : hoursAheadLabel(horizonHours).toLowerCase()
  summary.textContent = `Світло ${when}, о ${clockLabel(minute)}. На карті ${shown.toLocaleString('uk')} будинків.`
}

fillHorizon()
renderList()

const map = new maplibregl.Map({
  container: 'map',
  style: 'https://tiles.openfreemap.org/styles/positron',
  center: [34.61, 48.52],
  zoom: 12,
})
map.addControl(new maplibregl.NavigationControl(), 'top-right')

function matchColor() {
  if (horizonHours != null) return '#2d6a4f'
  if (mode === 'now') {
    const minute = nowMinute()
    const expr = ['match', ['get', 'group']]
    for (const group of city.groups) {
      const status = statusAt(group.id, minute)
      const color = status === 'yes' ? '#2d6a4f' : status === 'maybe' ? '#c2410c' : '#57534e'
      expr.push(group.id, color)
    }
    expr.push('#a8a29e')
    return expr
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

function applyFilter() {
  const filters = ['all']
  if (selected.size) filters.push(['in', ['get', 'group'], ['literal', [...selected]]])
  if (query) {
    filters.push([
      'any',
      ['>=', ['index-of', query, ['downcase', ['get', 'street']]], 0],
      ['>=', ['index-of', query, ['downcase', ['get', 'house']]], 0],
    ])
  }
  if (horizonHours != null) filters.push(...lightFilter())
  const filter = filters.length > 1 ? filters : null
  map.setFilter('buildings', filter)
  map.setFilter('buildings-line', filter)
}

function paintBuildings() {
  if (!map.getLayer('buildings')) return
  map.setPaintProperty('buildings', 'fill-color', matchColor())
  applyFilter()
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
  const bounds = new maplibregl.LngLatBounds()
  for (const feature of city.features) {
    for (const point of feature.geometry.coordinates[0]) bounds.extend(point)
  }
  if (!bounds.isEmpty()) map.fitBounds(bounds, { padding: 32, maxZoom: 15 })

  map.on('click', 'buildings', (event) => {
    const feature = event.features?.[0]
    if (!feature) return
    const props = feature.properties
    const groups = Array.isArray(props.groups)
      ? props.groups
      : String(props.groups || '')
          .split('|')
          .filter(Boolean)
    const minute = horizonHours == null ? nowMinute() : targetMinute()
    const status = statusAt(props.group, minute)
    const lines = groups
      .map((id) => {
        const item = groupById.get(id)
        return `<div><b style="color:${item?.color || '#111'}">${id}</b> · ${STATUS[statusAt(id, minute)] || 'немає слота'}</div>`
      })
      .join('')
    new maplibregl.Popup({ closeButton: false, maxWidth: '280px' })
      .setLngLat(event.lngLat)
      .setHTML(
        `<div class="popup"><b>${props.street}, ${props.house}</b><div>${lines}</div><div class="sub">${clockLabel(minute)} · ${STATUS[status] || ''}${props.multi ? ' · дві лінії' : ''}</div></div>`,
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

document.querySelector('#mode-group').addEventListener('click', () => {
  mode = 'group'
  document.querySelector('#mode-group').classList.add('active')
  document.querySelector('#mode-now').classList.remove('active')
  paintBuildings()
})

document.querySelector('#mode-now').addEventListener('click', () => {
  mode = 'now'
  document.querySelector('#mode-now').classList.add('active')
  document.querySelector('#mode-group').classList.remove('active')
  paintBuildings()
})

horizon.addEventListener('change', () => {
  horizonHours = horizon.value === '' ? null : Number(horizon.value)
  fillHorizon()
  renderList()
  refreshSummary()
  paintBuildings()
})

list.addEventListener('click', (event) => {
  const button = event.target.closest('[data-group]')
  if (!button) return
  const id = button.dataset.group
  if (selected.has(id)) selected.delete(id)
  else selected.add(id)
  renderList()
  paintBuildings()
})

document.querySelector('#show-all').addEventListener('click', () => {
  selected.clear()
  query = ''
  horizonHours = null
  document.querySelector('#search').value = ''
  horizon.value = ''
  renderList()
  refreshSummary()
  paintBuildings()
})

document.querySelector('#search').addEventListener('input', (event) => {
  query = event.target.value.trim().toLowerCase()
  if (map.getLayer('buildings')) applyFilter()
})
