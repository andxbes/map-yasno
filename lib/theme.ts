export const THEME_KEY = 'map-yasno-theme'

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
  applyResolvedTheme(resolveTheme(mode))
}

export function persistThemeMode(mode: ThemeMode) {
  try {
    localStorage.setItem(THEME_KEY, mode)
  } catch {
    // ignore quota / private mode
  }
  applyThemeMode(mode)
}
