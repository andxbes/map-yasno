export const STATUS = {
  yes: 'Світло є',
  no: 'Світла немає',
  maybe: 'Можливе відключення',
} as const

export const STEP_MIN = 10
export const DAY_STEPS = (24 * 60) / STEP_MIN
export const PLACE_KEY = 'map-yasno-place'

export type Slot = { start: number; end: number; status: string }
export type Group = {
  id: string
  color: string
  houses: number
  onMap: number
  slots: Slot[]
  slotsTomorrow?: Slot[]
}

/**
 * High-contrast hues (spread by golden angle so 3.x ≠ 13.x).
 * Dark: lightness tuned for OpenFreeMap Dark. Light: darker fills for Positron.
 */
export function colorForGroupId(id: string, theme: 'light' | 'dark' = 'dark'): string {
  const major = Number(String(id).match(/(\d+)/)?.[1] || 0)
  const hue = ((Math.max(0, major) * 137.508) % 360 + 360) % 360
  // Light basemap washes mid pastels; darker fills keep groups readable.
  return theme === 'light' ? hslToHex(hue, 86, 36) : hslToHex(hue, 84, 54)
}

/** Remap group colors for UI/map without waiting for map:build. */
export function withDistinctGroupColors<T extends { id: string; color: string }>(
  groups: T[],
  theme: 'light' | 'dark' = 'dark',
): T[] {
  return (groups || []).map((group) => ({ ...group, color: colorForGroupId(group.id, theme) }))
}

function hslToHex(h: number, s: number, l: number): string {
  const sat = Math.max(0, Math.min(100, s)) / 100
  const light = Math.max(0, Math.min(100, l)) / 100
  const c = (1 - Math.abs(2 * light - 1)) * sat
  const hp = ((h % 360) + 360) % 360 / 60
  const x = c * (1 - Math.abs((hp % 2) - 1))
  let r = 0
  let g = 0
  let b = 0
  if (hp < 1) [r, g, b] = [c, x, 0]
  else if (hp < 2) [r, g, b] = [x, c, 0]
  else if (hp < 3) [r, g, b] = [0, c, x]
  else if (hp < 4) [r, g, b] = [0, x, c]
  else if (hp < 5) [r, g, b] = [x, 0, c]
  else [r, g, b] = [c, 0, x]
  const m = light - c / 2
  const to = (v: number) =>
    Math.round(Math.max(0, Math.min(1, v + m)) * 255)
      .toString(16)
      .padStart(2, '0')
  return `#${to(r)}${to(g)}${to(b)}`
}

export function activeSlots(group: Group | undefined, day: 'today' | 'tomorrow'): Slot[] {
  if (!group) return []
  if (day === 'tomorrow') return group.slotsTomorrow || []
  return group.slots || []
}

export function statusAt(
  groupById: Map<string, Group>,
  groupId: string,
  minute: number,
  day: 'today' | 'tomorrow',
): string | null {
  const slots = activeSlots(groupById.get(groupId), day)
  for (const slot of slots) {
    if (minute >= slot.start && minute < slot.end) return slot.status
  }
  return null
}

export function nowMinute(now = new Date()): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Kyiv',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(now)
  const hour = Number(parts.find((p) => p.type === 'hour')?.value || 0)
  const minute = Number(parts.find((p) => p.type === 'minute')?.value || 0)
  return hour * 60 + minute
}

/** Calendar date in Europe/Kyiv as `YYYY-MM-DD`. */
export function calendarDateInKyiv(now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Kyiv',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now)
}

export function nextCalendarDay(isoDate: string | null | undefined): string | null {
  if (!isoDate || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return null
  const [year, month, day] = isoDate.split('-').map(Number)
  const dt = new Date(Date.UTC(year, month - 1, day))
  dt.setUTCDate(dt.getUTCDate() + 1)
  return dt.toISOString().slice(0, 10)
}

/**
 * After Kyiv midnight the last dump still labels yesterday as `today` and
 * today's slots as `tomorrow`. Promote that snapshot so the map matches the
 * calendar until the next successful schedule poll.
 */
export function alignCitySchedule<
  T extends {
    today?: string
    tomorrow?: string | null
    hasTomorrow?: boolean
    groups?: Array<Group & { slotsTomorrow?: Slot[] }>
  },
>(city: T, kyivToday = calendarDateInKyiv()): T {
  const storedToday = city.today
  if (!storedToday || storedToday >= kyivToday) return city

  const storedTomorrow = city.tomorrow || nextCalendarDay(storedToday)
  if (!city.hasTomorrow || storedTomorrow !== kyivToday) return city

  return {
    ...city,
    today: kyivToday,
    tomorrow: null,
    hasTomorrow: false,
    groups: (city.groups || []).map((group) => ({
      ...group,
      slots: group.slotsTomorrow || [],
      slotsTomorrow: undefined,
    })),
  }
}

/** Meta `today` for clients: Kyiv date once yesterday's dump already has that day. */
export function effectiveScheduleToday(
  storedToday: string | null | undefined,
  kyivToday: string,
  hasKyivDay: boolean,
): string | null {
  if (!storedToday) return storedToday ?? null
  if (storedToday < kyivToday && hasKyivDay && nextCalendarDay(storedToday) === kyivToday) {
    return kyivToday
  }
  return storedToday
}

/** Milliseconds until ~15s after the next Kyiv midnight. */
export function msUntilKyivMidnightCatchup(now = new Date()): number {
  const minute = nowMinute(now)
  const msIntoMinute = now.getTime() % 60_000
  const minutesLeft = Math.max(1, 24 * 60 - minute)
  return minutesLeft * 60_000 - msIntoMinute + 15_000
}

export function snapMinute(minute: number): number {
  const clamped = Math.max(0, Math.min(24 * 60 - 1, minute))
  const step = Math.min(DAY_STEPS - 1, Math.floor(clamped / STEP_MIN))
  return step * STEP_MIN
}

export function clockLabel(minute: number): string {
  const h = Math.floor(minute / 60)
  const m = minute % 60
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`
}

export function formatScheduleDay(isoDate: string | null | undefined): string {
  if (!isoDate || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return isoDate || ''
  const [year, month, day] = isoDate.split('-').map(Number)
  return new Date(Date.UTC(year, month - 1, day)).toLocaleDateString('uk-UA', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  })
}

export function groupIsLit(
  groupById: Map<string, Group>,
  groupId: string,
  minute: number,
  day: 'today' | 'tomorrow',
): boolean {
  return statusAt(groupById, groupId, minute, day) === 'yes'
}

export function lightWindows(group: Group | undefined, day: 'today' | 'tomorrow'): Slot[] {
  return activeSlots(group, day).filter((s) => s.status === 'yes' && s.end > s.start)
}

/** Minutes of `yes` on the selected day. Empty slots → 0, not a full-day default. */
export function lightMinutes(group: Group | undefined, day: 'today' | 'tomorrow'): number {
  return lightWindows(group, day).reduce((sum, slot) => sum + (slot.end - slot.start), 0)
}

export function formatDurationUk(minutes: number): string {
  const total = Math.max(0, Math.round(minutes))
  const h = Math.floor(total / 60)
  const m = total % 60
  if (h && m) return `${h} год ${m} хв`
  if (h) return `${h} год`
  return `${m} хв`
}

/** Compact hours for the group badge: `6`, `7,5`. */
export function formatLightHoursBadge(minutes: number): string {
  const hours = Math.max(0, minutes) / 60
  return Number.isInteger(hours) ? String(hours) : String(hours).replace('.', ',')
}

export function groupLabel(id: string): string {
  return String(id).replace(/^GPV/i, '')
}

function groupSortKey(id: string): number {
  const match = String(id).match(/(\d+)(?:\.(\d+))?/)
  if (!match) return Number.POSITIVE_INFINITY
  return Number(match[1]) + Number(match[2] || 0) / 10
}

export function sortGroupsByLabel<T extends { id: string }>(groups: T[]): T[] {
  return [...groups].sort((a, b) => groupSortKey(a.id) - groupSortKey(b.id) || a.id.localeCompare(b.id))
}

function scheduleSignature(group: Group, day: 'today' | 'tomorrow'): string {
  return activeSlots(group, day)
    .map((slot) => `${slot.start}-${slot.end}-${slot.status}`)
    .join('|')
}

function yesAt(group: Group, minute: number, day: 'today' | 'tomorrow'): boolean {
  if (minute < 0 || minute >= 24 * 60) return false
  return statusAt(new Map([[group.id, group]]), group.id, minute, day) === 'yes'
}

function onMinutes(group: Group, day: 'today' | 'tomorrow'): number[] {
  const minutes: number[] = []
  for (let minute = 0; minute < 24 * 60; minute += 1) {
    if (yesAt(group, minute, day)) minutes.push(minute)
  }
  return minutes
}

function onJaccard(a: Group, b: Group, day: 'today' | 'tomorrow'): number {
  const left = new Set(onMinutes(a, day))
  const right = onMinutes(b, day)
  if (!left.size && !right.length) return 1
  let both = 0
  for (const minute of right) {
    if (left.has(minute)) both += 1
  }
  const union = left.size + right.length - both
  return union ? both / union : 0
}

function offMinutes(group: Group, day: 'today' | 'tomorrow'): number[] {
  const marks: number[] = []
  for (let minute = 1; minute < 24 * 60; minute += 1) {
    if (yesAt(group, minute - 1, day) && !yesAt(group, minute, day)) marks.push(minute)
  }
  return marks
}

function turnsOnWithin(group: Group, minute: number, day: 'today' | 'tomorrow', gap = 60): boolean {
  if (yesAt(group, minute, day)) return false
  for (let delta = 0; delta <= gap; delta += 1) {
    const at = minute + delta
    if (at >= 24 * 60) break
    if (!yesAt(group, at - 1, day) && yesAt(group, at, day)) return true
  }
  return false
}

function replacementCount(from: Group, to: Group, day: 'today' | 'tomorrow'): number {
  let count = 0
  for (const minute of offMinutes(from, day)) {
    if (turnsOnWithin(to, minute, day)) count += 1
  }
  return count
}

function firstYesStart(group: Group, day: 'today' | 'tomorrow'): number {
  const first = lightWindows(group, day)[0]
  return first ? first.start : 24 * 60
}

/**
 * Groups that take turns: almost no shared light, and one comes on within an hour
 * after the other goes off. Same-slot groups stay together.
 */
export function sortGroupsByReplacement(groups: Group[], day: 'today' | 'tomorrow'): Group[] {
  const buckets = new Map<string, Group[]>()
  for (const group of sortGroupsByLabel(groups)) {
    const key = scheduleSignature(group, day) || `empty:${group.id}`
    const list = buckets.get(key)
    if (list) list.push(group)
    else buckets.set(key, [group])
  }
  const cohorts = [...buckets.values()]
  const parent = cohorts.map((_, index) => index)
  const find = (index: number): number => {
    if (parent[index] !== index) parent[index] = find(parent[index])
    return parent[index]
  }
  const union = (a: number, b: number) => {
    const pa = find(a)
    const pb = find(b)
    if (pa !== pb) parent[pb] = pa
  }

  for (let i = 0; i < cohorts.length; i += 1) {
    for (let j = i + 1; j < cohorts.length; j += 1) {
      const left = cohorts[i][0]
      const right = cohorts[j][0]
      if (!activeSlots(left, day).length || !activeSlots(right, day).length) continue
      if (onJaccard(left, right, day) > 0.1) continue
      if (replacementCount(left, right, day) || replacementCount(right, left, day)) union(i, j)
    }
  }

  const families = new Map<number, number[]>()
  for (let i = 0; i < cohorts.length; i += 1) {
    const root = find(i)
    const list = families.get(root)
    if (list) list.push(i)
    else families.set(root, [i])
  }

  const familyRows = [...families.values()].map((indexes) => {
    const members = indexes.map((index) => cohorts[index])
    const linked = members.length > 1
    members.sort((a, b) => {
      const byStart = firstYesStart(a[0], day) - firstYesStart(b[0], day)
      if (byStart) return byStart
      return groupSortKey(a[0].id) - groupSortKey(b[0].id)
    })
    const minKey = Math.min(...members.map((cohort) => groupSortKey(cohort[0].id)))
    return { linked, minKey, groups: members.flat() }
  })

  familyRows.sort((a, b) => {
    if (a.linked !== b.linked) return a.linked ? -1 : 1
    return a.minKey - b.minKey
  })

  return familyRows.flatMap((family) => family.groups)
}

export function transitionMinutes(
  groupIds: string[],
  groupById: Map<string, Group>,
  day: 'today' | 'tomorrow',
): number[] {
  const marks = new Set<number>()
  for (const id of groupIds) {
    for (const slot of activeSlots(groupById.get(id), day)) {
      if (slot.start > 0) marks.add(slot.start)
      if (slot.end > 0 && slot.end < 24 * 60) marks.add(slot.end)
    }
  }
  return [...marks].sort((a, b) => a - b)
}

export function relativeLabel(selectedMin: number, now: number): string {
  const a = snapMinute(selectedMin)
  const b = snapMinute(now)
  const diff = a - b
  if (diff === 0) return 'зараз'
  const abs = Math.abs(diff)
  const h = Math.floor(abs / 60)
  const m = abs % 60
  const parts = []
  if (h) parts.push(`${h} год`)
  if (m) parts.push(`${m} хв`)
  const text = parts.join(' ') || '0 хв'
  return diff < 0 ? `${text} тому` : `через ${text}`
}

export function matchColor(
  selected: Set<string>,
  groups: Group[],
  fallback = '#a8a29e',
): unknown {
  if (selected.size === 1) {
    const id = [...selected][0]
    return groups.find((g) => g.id === id)?.color || fallback
  }
  const expr: unknown[] = ['match', ['get', 'group']]
  for (const group of groups) {
    expr.push(group.id, group.color)
  }
  expr.push(fallback)
  return expr
}

export function layerFilter(
  selected: Set<string>,
  filterOn: boolean,
  minute: number,
  groups: Group[],
  groupById: Map<string, Group>,
  day: 'today' | 'tomorrow',
): unknown {
  const filters: unknown[] = ['all']
  if (selected.size) {
    filters.push(['in', ['get', 'group'], ['literal', [...selected]]])
  }
  if (filterOn) {
    const dark = groups.filter((g) => !groupIsLit(groupById, g.id, minute, day)).map((g) => g.id)
    if (dark.length) {
      filters.push(['!', ['in', ['get', 'group'], ['literal', dark]]])
    }
  }
  return filters.length > 1 ? filters : null
}
