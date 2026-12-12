export const THEME_KEY = 'map-yasno-theme'
export const THEME_EVENT = 'map-yasno-theme'

/** What the user picked. */
export type ThemeMode = 'light' | 'dark' | 'auto'

/** What is applied to the document. */
export type ResolvedTheme = 'light' | 'dark'

export const THEME_MODES: ThemeMode[] = ['light', 'dark', 'auto']

export const THEME_MODE_LABEL: Record<ThemeMode, string> = {
  light: 'Світла',
  dark: 'Темна',
  auto: 'Авто',
}

/** OpenFreeMap basemap for the resolved UI theme. */
export const MAP_STYLE_LIGHT = 'https://tiles.openfreemap.org/styles/positron'
export const MAP_STYLE_DARK = 'https://tiles.openfreemap.org/styles/dark'

export function mapStyleUrl(theme: ResolvedTheme = resolveTheme()): string {
  return theme === 'dark' ? MAP_STYLE_DARK : MAP_STYLE_LIGHT
}

export function isThemeMode(value: unknown): value is ThemeMode {
  return value === 'light' || value === 'dark' || value === 'auto'
}

export function readThemeMode(): ThemeMode {
  if (typeof window === 'undefined') return 'auto'
  try {
    const raw = localStorage.getItem(THEME_KEY)
    if (isThemeMode(raw)) return raw
    // Legacy: older builds stored only light|dark; missing → auto.
    return 'auto'
  } catch {
    return 'auto'
  }
}

export function systemPrefersDark() {
  if (typeof window === 'undefined') return false
  return window.matchMedia('(prefers-color-scheme: dark)').matches
}

export function resolveTheme(mode: ThemeMode = readThemeMode()): ResolvedTheme {
  if (mode === 'auto') return systemPrefersDark() ? 'dark' : 'light'
  return mode
}

export function applyResolvedTheme(theme: ResolvedTheme) {
  if (typeof document === 'undefined') return
  document.documentElement.classList.toggle('dark', theme === 'dark')
  document.documentElement.style.colorScheme = theme
}

export function applyThemeMode(mode: ThemeMode) {
  const resolved = resolveTheme(mode)
  applyResolvedTheme(resolved)
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent(THEME_EVENT, { detail: { mode, resolved } satisfies ThemeChangeDetail }),
    )
  }
}

export type ThemeChangeDetail = { mode: ThemeMode; resolved: ResolvedTheme }

export function persistThemeMode(mode: ThemeMode) {
  try {
    localStorage.setItem(THEME_KEY, mode)
  } catch {
    // ignore quota / private mode
  }
  applyThemeMode(mode)
}
