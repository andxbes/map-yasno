import type { Metadata } from 'next'
import ThemeScript from '@/components/ThemeScript'
import { ensureScheduler } from '@/lib/ensure-scheduler'
import './globals.css'

// Backup if instrumentation did not run; primary boot is instrumentation.ts.
ensureScheduler()

export const metadata: Metadata = {
  title: 'Групи ДТЕК',
  description: 'Карта відключень ДТЕК ДнЕМ',
}

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="uk" suppressHydrationWarning>
      <head>
        <link rel="preconnect" href="https://tiles.openfreemap.org" />
        <link rel="dns-prefetch" href="https://tiles.openfreemap.org" />
        <ThemeScript />
      </head>
      <body className="h-full overflow-hidden bg-page text-ink antialiased">{children}</body>
    </html>
  )
}
