export const DEFAULT_APP_TZ = 'Europe/Kyiv'

/** IANA zone for UI clocks (admin). Map “now” vs DTEK slots stays Kyiv separately. */
export function resolveAppTimeZone(
  raw: string | null | undefined = typeof process !== 'undefined' ? process.env.APP_TZ : undefined,
): string {
  const value = String(raw || '').trim()
  return value || DEFAULT_APP_TZ
}

/** Format ISO / Date in the given IANA timezone (uk-UA). */
export function formatInTimeZone(
  value: string | number | Date | null | undefined,
  timeZone: string = DEFAULT_APP_TZ,
  opts: { withSeconds?: boolean } = {},
): string {
  if (value == null || value === '') return '—'
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return String(value)
  try {
    return new Intl.DateTimeFormat('uk-UA', {
      timeZone: timeZone || DEFAULT_APP_TZ,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: opts.withSeconds ? '2-digit' : undefined,
      hour12: false,
    }).format(date)
  } catch {
    return new Intl.DateTimeFormat('uk-UA', {
      timeZone: DEFAULT_APP_TZ,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: opts.withSeconds ? '2-digit' : undefined,
      hour12: false,
    }).format(date)
  }
}
