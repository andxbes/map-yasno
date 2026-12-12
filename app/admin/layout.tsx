import Link from 'next/link'
import ThemeToggle from '../../components/ThemeToggle'

const nav = [
  { href: '/admin', label: 'Дашборд' },
  { href: '/admin/cookies', label: 'Куки' },
  { href: '/admin/places', label: 'Населені пункти' },
]

export default function AdminLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="h-dvh overflow-y-auto bg-page text-ink">
      <header className="border-b border-line bg-panel">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-3 px-4 py-3">
          <div>
            <p className="m-0 text-[11px] font-bold uppercase tracking-[0.08em] text-muted">map-yasno</p>
            <h1 className="m-0 text-xl font-semibold">Адмін</h1>
          </div>
          <nav className="flex flex-wrap gap-2">
            {nav.map((item) => (
              <Link
                key={item.href}
                href={item.href}
                className="rounded-lg border border-line bg-surface px-3 py-1.5 text-sm font-medium hover:bg-page"
              >
                {item.label}
              </Link>
            ))}
            <ThemeToggle compact />
            <Link href="/" className="rounded-lg border border-line px-3 py-1.5 text-sm text-muted">
              ← Карта
            </Link>
          </nav>
        </div>
      </header>
      <main className="mx-auto max-w-5xl px-4 py-6">{children}</main>
    </div>
  )
}
