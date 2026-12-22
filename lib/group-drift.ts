export type GroupDriftRow = {
  city?: string
  street?: string
  house?: string
  groupsWas?: string
  groupsNow?: string
}

export function csvEscape(value: unknown) {
  const text = String(value ?? '')
  if (/[",\n\r]/.test(text)) return `"${text.replace(/"/g, '""')}"`
  return text
}

/** Pull GROUP_DRIFT_JSON line from dump stdout; strip it from the stored log. */
export function extractGroupDriftFromLog(log: string) {
  const text = String(log || '')
  const match = text.match(/^GROUP_DRIFT_JSON (.+)$/m)
  if (!match) return { rows: null as GroupDriftRow[] | null, log: text }
  let rows: GroupDriftRow[] | null = null
  try {
    const parsed = JSON.parse(match[1])
    rows = Array.isArray(parsed) ? parsed : null
  } catch {
    rows = null
  }
  const cleaned = text.replace(/^GROUP_DRIFT_JSON .+$/m, 'group-drift: available as CSV download').trim()
  return { rows, log: cleaned }
}

export function groupDriftToCsv(rows: GroupDriftRow[]) {
  const lines = [
    'city,street,house,groups_was,groups_now',
    ...rows.map((row) =>
      [row.city, row.street, row.house, row.groupsWas, row.groupsNow].map(csvEscape).join(','),
    ),
  ]
  return `${lines.join('\n')}\n`
}
