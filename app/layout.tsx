import type { Metadata } from 'next'
import { ensureScheduler } from '@/lib/ensure-scheduler'
import './globals.css'

ensureScheduler()

export const metadata: Metadata = {
  title: 'Групи ДТЕК',
  description: 'Карта відключень ДТЕК ДнЕМ',
}

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="uk">
      <body className="min-h-full antialiased">{children}</body>
    </html>
  )
}
