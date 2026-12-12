/** Fold lookalike letters so «Єлізаветівка» finds DTEK «с. Єлизаветівка». */
export function normalizeUaSearch(value: string) {
  return String(value || '')
    .toLowerCase()
    .replace(/['’ʼ`]/g, "'")
    .replace(/[иії]/g, 'и')
    .replace(/ґ/g, 'г')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Strip DTEK type prefixes for looser matching. */
export function stripDtekPrefix(value: string) {
  return normalizeUaSearch(value).replace(
    /^(м\.|смт|с-ще|с-т|сел\.|с\/рада|с\.)\s+/i,
    '',
  )
}

export function dtekCityMatchesQuery(city: string, query: string) {
  const needle = normalizeUaSearch(query)
  if (!needle) return true
  const hay = normalizeUaSearch(city)
  if (hay.includes(needle)) return true
  const bareNeedle = stripDtekPrefix(query)
  const bareCity = stripDtekPrefix(city)
  return Boolean(bareNeedle) && bareCity.includes(bareNeedle)
}

/** Prefer exact bare-name hits, then substring; keep DTEK spelling as-is. */
export function pickDtekCitiesForLabel(cities: string[], label: string) {
  const bare = stripDtekPrefix(label)
  if (!bare || !cities.length) return []
  const exact = cities.filter((city) => stripDtekPrefix(city) === bare)
  if (exact.length) return exact
  return cities.filter((city) => dtekCityMatchesQuery(city, label))
}
