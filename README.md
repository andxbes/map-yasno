# map-yasno

Карта відключень **ДТЕК ДнЕМ**: будинки з OpenStreetMap фарбуються за групою (`GPV…`) і слотом графіка (сьогодні / завтра, якщо ДТЕК віддав наступний день).

| Колір на карті (режим «Де є світло») | Слот |
|--------------------------------------|------|
| зелений | `yes` — світло є |
| сірий / приховано | `no` / `maybe` |

Це підсвітка за **опублікованим графіком**, не realtime-факт «чи є світло зараз».

> **Обов’язково:** при ключових змінах поведінки, команд, формату даних або пайплайну — одразу оновлюй цей README.

---

## Швидкий старт

```bash
cp .env.example .env.local   # ADMIN_PASSWORD, SQLITE_PATH, DTEK_COOKIE, …
npm install
npm run db:import            # один раз: checkpoint/dtek JSON → SQLite (якщо .db ще немає)
npm run map:build            # OSM + join → data/map.json + data/places/*.json
npm run build && npm start   # http://127.0.0.1:4173
# або: npm run dev
```

Адмінка: `/admin` (пароль з `ADMIN_PASSWORD`).

Оновити лише розклад:

```bash
npm run map:refresh   # dump:schedule + map:build
```

Повторно обійти будинки й оновити групи:

```bash
npm run dump:houses
```

---

## Стек

- **Next.js** (App Router) — UI карти, API, адмінка, авто-poll розкладу (`instrumentation`)
- **React + Tailwind CSS** — стилі лише класами Tailwind (+ CSS MapLibre)
- **SQLite** (`better-sqlite3`) — усе, що тягнемо з ДТЕК: адреси→групи, графіки, довідник вулиць, кеш live-аварій, job/scheduler/lockout
- Артефакти `map:build` (`data/map.json`, `data/places/*.json`, OSM-кеші) лишаються **файлами**

Шлях до БД: `SQLITE_PATH` у `.env.local` (default `data/map-yasno.db`). Бэкап з адмінки скачує саме цей файл.

Секрети — у **`.env.local`** і локально, і на проді (`next start` його теж читає). Окремий prod-файл не потрібен. Не в `public/`, без префікса `NEXT_PUBLIC_`. Старий `config/serve.env` більше не використовується.

---

## Два TTL (важливо)

| Що | Звідки | Команда | Коли |
|----|--------|---------|------|
| Адреса → група (`GPV…`) | POST `getHomeNum` | `npm run dump:houses` / адмін «Перебудувати групи» | рідко (drift) |
| Розклад груп | fact у `getHomeNum` | `npm run map:refresh` / авто-poll / адмін «Оновити графік» | щодня / за потреби |
| Контури + join | Overpass + матч | `npm run map:build` | після нового place / після houses |

`map:refresh` **не** збирає адреси заново. Група живе в SQLite, доки не зробиш houses-redo.

---

## Населені пункти

Конфіг: [`config/places.json`](config/places.json) (хелпери: [`scripts/places.mjs`](scripts/places.mjs)).

Додавати зручніше з **`/admin/places`**: пошук точних імен у довіднику ДТЕК (SQLite) + Nominatim → `areaId` / `bbox`, `center`, slug `id`. Можна одразу запустити дамп place’а.

Ручне заповнення JSON (якщо треба):

| Поле | Що писати |
|------|-----------|
| `id` | латиниця, унікальний ключ |
| `label` | підпис у селекті |
| `enabled` | `true` / `false` |
| `center` | `[lng, lat]` |
| `zoom` | зазвичай `11`–`14` |
| `dtekCities` | **точні** рядки з довідника ДТЕК (`м.`, `смт`, `с-ще`, обидва апострофи) |
| `osm.areaId` | `3600000000 + osm_relation_id` **або** `osm.bbox` |
| `osm.file` | `data/osm-{id}.json` |

Перевірка: `npm run dump:status`.

---

## Команди

| Script | Що робить |
|--------|-----------|
| `npm run dev` / `build` / `start` | Next.js (порт `PORT`, default `4173`) |
| `npm run map` | alias на `start` |
| `npm run db:import` | JSON checkpoint/export → SQLite (`--force` перезапише) |
| `npm run dump:dtek` | дамп адрес (pending place’и з конфігу) → SQLite |
| `npm run dump:status` | покриття place’ів |
| `npm run dump:schedule` | лише розклад → SQLite |
| `npm run dump:houses` | redo груп (+ drift CSV) |
| `npm run dump:cookies` | оновити `DTEK_COOKIE` у `.env.local` (Node → Chrome CDP) |
| `npm run map:build` | читає SQLite → `data/map.json` + `places/*.json` (+ `hasTomorrow`) |
| `npm run map:refresh` | schedule + build |
| `npm run clean:data` | прибрати сміття в `data/` |

CLI-скрипти, що чіпають `lib/*.ts`, запускаються через **tsx**.

---

## Адмінка (`/admin`)

- Пароль: `ADMIN_PASSWORD`. Після **5** невдалих спроб з IP — блок **10 хвилин**.
- Дашборд: наступне авто-оновлення, ручний refresh графіка, redo груп по вибраних НП, історія jobs, **завантажити SQLite**.
- `/admin/cookies` — статус / ручна вставка / `dump:cookies`.
- `/admin/places` — список, enable/disable, майстер додавання.

Авто-poll розкладу (як раніше): увімкнений при старті Next-сервера, інтервал `SCHEDULE_INTERVAL_MS` (default 1h), вимкнути `SCHEDULE_CRON=0`. Час наступного тіка видно в адмінці.

---

## UI карти

- React + MapLibre; селект НП, «Де є світло», горизонт часу (Київ), групи, пошук адреси, mobile dock.
- Якщо в даних є день після `today` — перемикач **Сьогодні / Завтра**.
- Клік по об’єкту → попап + live `/api/street-outages` (кеш у SQLite).
- Дані: `/api/city`, `/api/places/[id]`, `/api/schedule-meta`.

---

## Архітектура даних

```
ДТЕК ajax ──► dump-dtek ──► SQLite (SQLITE_PATH)
                               │
                               ▼
                          map:build ──► map.json + places/*.json
                               │
Next instrumentation (poll) ───┘
                               │
                         Next API + React map + /admin
```

| Зберігання | Призначення |
|-------------|-------------|
| SQLite | houses, schedule_slots, streets_by_city, done_streets, street_outage_cache, jobs, scheduler, admin_lockout |
| `data/map.json` | маніфест UI (groups, today/tomorrow, places index) |
| `data/places/{id}.json` | геометрія одного НП |
| `data/osm-*.json` | кеш Overpass |
| `config/places.json` | реєстр НП для селекту / dump / OSM |

---

## Env (`.env.local`)

Див. [`.env.example`](.env.example): `ADMIN_PASSWORD`, `SQLITE_PATH`, `DTEK_COOKIE`, `SCHEDULE_*`, `STREET_OUTAGE_*`, Overpass pacing, тощо. Shell-env має пріоритет над файлом.

---

## ДТЕК — деталі дампу

Сайт: [dtek-dnem.com.ua/ua/shutdowns](https://www.dtek-dnem.com.ua/ua/shutdowns). Прапорці `dump-dtek`: `--place=`, `--redo`, `--phase=`, `--delayMs`, `--maxStreets`, `--reset=houses|all`, `--city=` (ad-hoc).

Група з `sub_type_reason`. Multi-групи на карті — окремі фічі. Drift → `data/group-drift-*.csv`.

---

## Рекомендація / статус

Карта: **MapLibre** у React (`components/map/MapApp.tsx`). Геометрія — лише OSM; у ДТЕК координат немає.
