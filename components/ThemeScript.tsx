import { THEME_KEY } from '../lib/theme'

/** Runs before paint to avoid light→dark flash. */
export default function ThemeScript() {
  const code = `(function(){try{var k=${JSON.stringify(THEME_KEY)};var t=localStorage.getItem(k);var dark=t==='dark'||(t!=='light'&&window.matchMedia('(prefers-color-scheme:dark)').matches);document.documentElement.classList.toggle('dark',dark);document.documentElement.style.colorScheme=dark?'dark':'light'}catch(e){}})()`
  return <script dangerouslySetInnerHTML={{ __html: code }} />
}
