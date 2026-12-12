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

export function nowMinute(): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Kyiv',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date())
  const hour = Number(parts.find((p) => p.type === 'hour')?.value || 0)
  const minute = Number(parts.find((p) => p.type === 'minute')?.value || 0)
  return hour * 60 + minute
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

export function groupLabel(id: string): string {
  return String(id).replace(/^GPV/i, '')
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

export function matchColor(selected: Set<string>, groups: Group[]): unknown {
  if (selected.size === 1) {
    const id = [...selected][0]
    return groups.find((g) => g.id === id)?.color || '#a8a29e'
  }
  const expr: unknown[] = ['match', ['get', 'group']]
  for (const group of groups) {
    expr.push(group.id, group.color)
  }
  expr.push('#a8a29e')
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
