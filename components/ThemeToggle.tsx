'use client'

import { useEffect, useState } from 'react'
import {
  THEME_MODE_LABEL,
  THEME_MODES,
  applyThemeMode,
  persistThemeMode,
  readThemeMode,
  type ThemeMode,
} from '../lib/theme'

type Props = {
  className?: string
  compact?: boolean
}

export default function ThemeToggle({ className = '', compact = false }: Props) {
  const [mode, setMode] = useState<ThemeMode>('auto')

  useEffect(() => {
    const initial = readThemeMode()
    applyThemeMode(initial)
    setMode(initial)
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const onChange = () => {
      if (readThemeMode() !== 'auto') return
      applyThemeMode('auto')
    }
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])

  return (
    <div
      className={`inline-flex rounded-lg border border-line bg-surface p-0.5 ${className}`}
      role="group"
      aria-label="Тема"
    >
      {THEME_MODES.map((item) => {
        const active = mode === item
        return (
          <button
            key={item}
            type="button"
            className={`rounded-md px-2 py-1 font-semibold transition-colors ${
              compact ? 'text-[11px]' : 'text-xs'
            } ${active ? 'bg-ink text-panel' : 'text-muted hover:bg-page hover:text-ink'}`}
            aria-pressed={active}
            title={THEME_MODE_LABEL[item]}
            onClick={() => {
              persistThemeMode(item)
              setMode(item)
            }}
          >
            {THEME_MODE_LABEL[item]}
          </button>
        )
      })}
    </div>
  )
}
