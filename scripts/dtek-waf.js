/**
 * Imperva / Incapsula body heuristics shared by dump + live proxy.
 */

export function looksLikeWafBody(text) {
  const sample = String(text || '').slice(0, 800)
  return /incapsula|imperva|_Incapsula_Resource|Access Denied|Error 15/i.test(sample)
}

/** Imperva Error 15 — geo / IP policy (not CSRF, not map PORT). */
export function looksLikeGeoBlock(text) {
  const sample = String(text || '').slice(0, 1200)
  return (
    /Error\s*15/i.test(sample) ||
    /country address that is blocked/i.test(sample) ||
    /адреси країни, яка заблокована/i.test(sample) ||
    /політикою безпеки/i.test(sample)
  )
}

export function dtekBlockedError(message, { geo = false } = {}) {
  const error = new Error(message)
  error.code = 'DTEK_BLOCKED'
  error.geo = Boolean(geo)
  return error
}

export function classifyDtekBlock(text, status = 0) {
  const geo = looksLikeGeoBlock(text)
  const waf = geo || status === 403 || looksLikeWafBody(text)
  return { waf, geo }
}
