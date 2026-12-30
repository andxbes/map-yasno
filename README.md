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
cp .env.example .env.local   # ADMIN_PASSWORD, SQLITE_PATH, PORT, PUBLIC_HOST, …
npm install
npm run build && npm start   # або: npm run dev
# прод із рестартом: npm run start:prod  — PM2 cluster у фоні, 1 процес, таблиця статусу, рестарт після падіння і при RSS > 512M
# статус: npm run status ; стоп: npm run stop ; перезапуск: npm run restart ; логи: npx pm2 logs map-yasno
```

**ARM32 (TV-бокс / Termux proot):** Next-білд на ПК, на приставку `npm install --omit=dev` + `.next` (див. [termux.md](termux.md)). CLI-скрипти — `node --experimental-strip-types` (без `tsx`/esbuild). Прод стартує через `npm run start:prod`: `pm2 start` піднімає daemon, друкує таблицю cluster і звільняє консоль. Cluster на **1** процес (SQLite і schedule-poll не можна множити), `autorestart`, `max_memory_restart: 512M` (важкі dump/`map:build` крутяться в окремому процесі). Boot-скрипт приставки лишає процес на передньому плані через `npm run start:prod:fg` (`pm2-runtime`), інакше вихід із `proot` гасить daemon. `package-lock.json` у git не комітиться, тому на боксі після `git pull` саме `npm install --omit=dev`, не `npm ci`.

`next-env.d.ts` генерує Next.js під час `dev`/`build`/`start` і в git не зберігається: `next dev` пише шляхи `.next/dev/types`, а `build`/`start` — `.next/types`. Якщо на боксі файл ще відстежується і вже змінений, перед `git pull` скинь його: `git checkout -- next-env.d.ts`.

SQLite створюється порожньою при першому старті. Міста / дамп / графік — з **`/admin`** (не імпорт старих JSON).

Адмінка: `/admin` (пароль з `ADMIN_PASSWORD`).

---

## Стек

- **Next.js** (App Router) — UI карти, API, адмінка, авто-poll розкладу (старт з root layout). На Node 24+ `npm run build` чистить webpack-кеш (інакше буває `WasmHash … length`)
- **React + Tailwind CSS** — стилі лише класами Tailwind (+ CSS MapLibre)
- **SQLite** (`better-sqlite3@12.6.2`, як у situation-in-the-city) — адреси→групи, графіки, довідник вулиць, кеш live-аварій, places, job/scheduler/lockout. На arm32 немає official prebuild — збирається node-gyp на приставці.
- Артефакти `map:build` (`data/map.json`, `data/places/*.json`, OSM-кеші) лишаються **файлами**

Шлях до БД: `SQLITE_PATH` у `.env.local` (default `data/map-yasno.db`). Бэкап з адмінки скачує саме цей файл.

Секрети — у **`.env.local`** і локально, і на проді (`next start` його теж читає). Окремий prod-файл не потрібен. Не в `public/`, без префікса `NEXT_PUBLIC_`.

---

## Два TTL (важливо)

| Що | Звідки | Команда | Коли |
|----|--------|---------|------|
| Адреса → група (`GPV…`) | POST `getHomeNum` | `npm run dump:houses` / адмін «Перебудувати групи»; клік по вулиці теж підтягує live-групи в SQLite | рідко (drift); кліки — між дампами |
| Розклад груп | fact у `getHomeNum` | `npm run map:refresh` / авто-poll / адмін «Оновити графік» | щодня / за потреби |
| Контури + join | OSM PBF + матч | `npm run map:build` | після нового place / після houses / коли групи на карті відстали від SQLite. Кеш OSM збирається з обласного `dnipropetrovsk_oblast-latest.osm.pbf` (`data/dnipropetrovsk-oblast-latest.osm.pbf`, ~59 МБ, качається один раз). Повний `data/ukraine-latest.osm.pbf` після успішної заміни стирається. Публічний Overpass лишається запасним шляхом: будинки й вулиці окремими запитами, велике НП ріжеться на bbox-плитки `OVERPASS_TILE_DEG`. |

`map:refresh` **не** збирає адреси заново. Після dump розкладу, якщо групи в SQLite збігаються з картою (`housesRevision` = `mapHousesRevision`), переписуються лише слоти в `map.json` (`build-map.js --schedule-only`); `places/*.json` лишаються. Повний join іде, коли `housesRevision` новіший за карту (дамп груп або live-кліки) або коли `map.json` ще немає. Група живе в SQLite, доки не зробиш houses-redo або клік по вулиці не оновить її з live `getHomeNum`. Кольори на карті після кліку чекають наступної перевірки розкладу (`map:build`, якщо `housesRevision` новіший за карту).

---

## Населені пункти

Реєстр НП живе в **SQLite** (таблиця `places`), не в JSON. Додавання / вимкнення — **`/admin/places`**: пошук імен ДТЕК + Nominatim (`areaId` / `bbox`, `center`, slug `id`), опційно одразу дамп.

Поля place: `id`, `label`, `enabled`, `center`, `zoom`, `dtekCities`, `osm.areaId` або `osm.bbox`, `osm.file`.

---

## Команди

| Script | Що робить |
|--------|-----------|
| `npm run dev` / `build` / `start` | Next.js; `PORT` + опційно `HOST` / `PUBLIC_HOST` / `PUBLIC_PORT` з `.env.local` |
| `npm run start:prod` | `pm2 start`: cluster, 1 процес, таблиця статусу, консоль вільна; рестарт при падінні та при RSS понад 512M |
| `npm run start:prod:fg` | `pm2-runtime` на передньому плані — для boot-скрипта, який не має завершувати сесію |
| `npm run status` | `pm2 status`: таблиця процесу, режим cluster, pid, памʼять, лічильник рестартів |
| `npm run stop` | `pm2 stop map-yasno` |
| `npm run restart` | `pm2 restart map-yasno` |
| `npm run map` | alias на `start` |
| `npm run dump:*` / `map:build` / `map:refresh` | внутрішні воркери (їх викликає адмінка / cron через `lib/jobs`). `map:refresh` = dump розкладу + `--after-schedule` (слоти в `map.json`, повний join лише якщо групи dirty) |
| `npm run clean:data` | прибрати сміття в `data/` |

Дані з нуля: `/admin/places` → додати НП → дамп → оновити графік. Джерело правди — SQLite; sidecar JSON (`schedule-fetch`, `schedule-meta`, `dtek-dnem`) більше не пишуться.

---

## Адмінка (`/admin`)

- Сторінки в `app/**/page.tsx` — Server Components (без `'use client'`); інтерактив у `components/admin/*`.
- Пароль: `ADMIN_PASSWORD`. Після **5** невдалих спроб з IP — блок **10 хвилин**. Додатково загальний ліміт **20** невдалих логінів за 10 хвилин. `X-Forwarded-For` / `X-Real-IP` читаються лише при `TRUST_PROXY=1` (інакше клієнт міг би підмінити IP і обійти lockout). Без проксі всі прямі заходи йдуть у кошик `local`. Cookie сесії: `HttpOnly`, `SameSite=Strict`. `Secure` не ставимо, поки прод на HTTP.
- Дашборд: авто-оновлення графіка; одночасно крутиться лише **одна** задача (ручний запуск, cron, дамп, map:build, cookies). Повторний старт, поки попередня ще `running`, отримує `409` і в журналі не з’являється другий рядок. Кнопки операцій вимкнені, поки в «Останні задачі» є `running`. Після **дампу груп** завжди йде `map:build`. Після **зміни розкладу** (ручна кнопка й авто-poll), якщо групи на карті збігаються з SQLite, оновлюються слоти в `map.json` без OSM/join. Повний `map:build` після перевірки розкладу йде, коли live-кліки або дамп змінили групи (`meta.housesRevision` ≠ `meta.mapHousesRevision`) або коли `map.json` відсутній. Якщо графік `unchanged` і групи чисті, і dump, і build пропускають перезапис карти. Під час `map` — прогрес `N/M` НП + фаза OSM/join; рядок PBF/Overpass не затирає крок. Кнопка «Побудувати карту» — ручний повний rebuild.
- **База SQLite**: «Завантажити базу» / «Імпортувати базу» — локалка ↔ прод. Імпорт: magic + таблиці, `*.bak`, після заміни гасить «сирітські» `job_runs` зі статусом `running`, **переозброює** schedule-poll (`nudgeScheduleCron` — інакше `next_run_at` з прода лишається в минулому) і стартує `map:build`. Адмін-джоби крутяться через `node --experimental-strip-types` (без `tsx`).
- `/admin/cookies` — статус / ручна вставка / `dump:cookies`. Куки в SQLite (`meta.dtekCookie`); при старті можуть бути порожні. Legacy `DTEK_COOKIE` з `.env.local` один раз мігрує в БД.
- `/admin/places` — список, enable/disable, майстер додавання. Пошук ДТЕК читає SQLite; якщо довідник порожній — один live `getStreets` (потрібні куки) і кешує міста в БД. Пошук згортає `и/і/ї` (напр. «Єлізаветівка» → `с. Єлизаветівка`). Nominatim: `limit=20` + soft `viewbox` біля Кам’янського (можна дописати район/область у запит).

Авто-poll розкладу: старт з **`instrumentation.ts` при boot** процесу `next start` (без візиту в адмінку / на карту). Інтервал `SCHEDULE_INTERVAL_MS` (default 1h), вимкнути `SCHEDULE_CRON=0`. Після київської півночі, якщо `meta.today` ще вчорашній, poll не чекає годину: будиться ~15 с після 00:00 і повторює dump, доки дата не збіжиться. Адмінка лише показує `last` / `next` / прогрес (і ручні кнопки). Singleton на `globalThis`; таймер у `finally` + heal якщо `next_run_at` прострочений (і після імпорту БД). Skip за `scheduler.last_run_at` у SQLite (інакше HMR у `next dev` спамить `schedule`). Будь-який schedule-run (авто й ручний) оновлює рядок `scheduler`. `dump:schedule` **падає з error** у `job_runs`, якщо куків немає або вони скисли/WAF — не маскує це як `unchanged`. На boot «сирітські» `job_runs.running` гасяться. Годинник в адмінці: `APP_TZ` (IANA, default `Europe/Kyiv`; на боксі в UTC постав `APP_TZ=UTC`). Слоти на карті лишаються за київським часом.

---

## UI карти

- React + MapLibre; селект НП і квадратна кнопка «CSV» тієї ж висоти, що й поле пошуку адреси; відступ від селекта до «CSV» такий самий, як від «Усі» до поля пошуку і далі до квадратного селекта сортування; бічний відступ сайдбара такий самий, як ці проміжки. «Усі» стоїть ліворуч від пошуку і показує повний список адрес ДТЕК обраного НП. Сортування: «Звичайний порядок» (як раніше: спочатку зі світлом при фільтрі, потім більше адрес у кадрі) або «Хто кого підміняє» — групи з майже непересічним світлом, де одна вмикається протягом години після вимкнення іншої, стоять поруч; однакові слоти лишаються разом. «Де є світло», горизонт часу (Київ), групи, пошук адреси, mobile dock. Перемикач «Сьогодні / Завтра» стоїть в одному рядку з датою графіка; фільтр «Де є світло» — кнопка-лампочка (увімкнена жовта / вимкнена сіра з рискою), підпис лише в `title`; лампочка, −/+, слайдер і час стоять в одному рядку. У рядку групи колірний маркер — кружечок кольору групи з годинами світла за обрану добу (лише слоти `yes`; підказка «Світло за добу: …»). Кольоровий графік доби — фон рядка на всю висоту; підписи групи з тінню, щоб читалися на цьому фоні. Яскраво-червона напівпрозора риска обраного часу зі шкали (або поточного часу, поки шкала йде за «зараз») лежить поверх графіка кожного рядка і під підписами групи; на приглушених рядках риска лишається яскравою. Клік по рядку підсвічує групу на карті й показує інтервали світла з часом увімкнення; повторний клік ховає їх. Якщо для групи немає слотів, суму не показуємо і **не** вважаємо, що світло є за замовчуванням. Кольори груп — golden-angle HSL (3.1 і 13.1 більше не «однакові» помаранчеві); на клієнті перефарбовує без обов’язкового `map:build`. Карта/`html,body` на `100dvh` без розтягування сторінки — список груп скролиться в сайдбарі.
- Attribution MapLibre внизу праворуч згорнута до кнопки «i»; повний рядок лише після кліку. MapLibre у compact сама відкриває його при старті — після завантаження карти знову згортаємо.
- Старт карти: MapLibre/підложка стартує одразу (паралельно з `/api/city`); шари ДТЕК — після маніфесту. Оверлей-лоадер; prefetch; `preconnect` OpenFreeMap. `/api/city` — `no-store` (маніфест залежить від київської дати). `/api/places/[id]` — `max-age=60, stale-while-revalidate=600` (без ручного gzip у route handlers: Next знімає `Content-Encoding` і ламає JSON). Важке НП: `?part=streets` → ready, потім `?part=buildings` у фоні. RAM-кеш чанків скидається після `map:build` і сам перечитує файл, якщо змінився mtime.
- Тема: **Світла / Темна / Авто** (сайдбар карти й адмінка); `localStorage` ключ `map-yasno-theme` (`light`|`dark`|`auto`). Авто = `prefers-color-scheme`. Підложка карти: OpenFreeMap Positron ↔ Dark. У світлій темі темніші лінії, підписи й кольори груп, щільніші заливки будинків/вулиць на Positron і насиченіший фон графіка доби в списку.
- Favicon: лампочка на прозорому фоні — `app/icon.svg` / `app/icon.png` / `public/favicon.ico`.
- Якщо в даних є день після `today` — перемикач **Сьогодні / Завтра**. Після київської півночі вчорашній `map.json` ще може тримати новий день як `tomorrow`: `/api/city`, `/api/schedule-meta` і відкрита вкладка одразу піднімають ці слоти в «сьогодні» і ховають «завтра», не чекаючи hourly dump. Коли poll перезапише SQLite/`map.json`, UI вже на тій самій даті.
- Клік по будинку → попап з **усіма** групами будинку: спочатку з полігона карти, після live `/api/street-outages` — з поточного `getHomeNum` (навіть якщо карта ще зі старою однією групою до наступного `map:build`). Далі чіпи аварійних/уточнень і підсвітка лише для будинків **тієї ж групи**, що клікнутий полігон, і лише якщо будинок зараз видно (фільтр «Де є світло» і вибрані групи). Клік по вулиці показує live-уточнення **всієї** вулиці, незалежно від групи сегмента під курсором; на карті підсвічуються лише будинки, які зараз видно. Клік по чіпу → flyTo. Авто-кадр (`fitBounds`) лише після кліку по вулиці; клік по будинку камеру не рухає. Та сама live-відповідь оновлює групи вулиці в SQLite `houses` (по DTEK-аліасах, не затирає відому групу порожнім списком). Поки крутиться dump `houses`/`schedule`, запис пропускається — повтор на наступному кліку, зокрема з 10-хв кешу. Фарбування карти після цього чекає poll/`map:build`.
- CSV груп НП: `GET /api/places/[id]/groups.csv` — `city,street,house,groups` з SQLite (усі адреси ДТЕК міста, не лише OSM-контури). Збирається в RAM на запит, файл на диск не пишеться; ETag/`housesRevision`, повтор без змін — 304.
- Дані: `/api/city`, `/api/places/[id]`, `/api/places/[id]/groups.csv`, `/api/schedule-meta`.
- Ліміти без логіна: `/api/street-outages` — `STREET_OUTAGE_RATE_LIMIT` (default 20/хв з IP) і `STREET_OUTAGE_MISS_LIMIT` (default 30 live-запитів до ДТЕК/хв). `/api/places/[id]` і CSV — `PLACE_RATE_LIMIT` (default 60/хв). Без `TRUST_PROXY` діють спільні стелі `STREET_OUTAGE_SHARED_RATE_LIMIT` (60) і `PLACE_SHARED_RATE_LIMIT` (180). Перевищення → `429` + `Retry-After`. `city`/`street` довші за 120 символів → `400`. Прострочений `street_outage_cache` чиститься при записі.

---

## Архітектура даних

```
ДТЕК ajax ──► dump-dtek ──► SQLite (SQLITE_PATH)
                               │
              ┌────────────────┼────────────────┐
              ▼                                 ▼
     schedule-only slots                 map:build (join)
     у map.json                          map.json + places/*.json
              │                                 │
     instrumentation ensureScheduler (poll) ────┘
                               │
                         Next API + React map + /admin
```

| Зберігання | Призначення |
|-------------|-------------|
| SQLite | houses, schedule_slots, streets_by_city, done_streets, street_outage_cache, places, jobs, scheduler, admin_lockout, meta (`dtekCookie`, fetchStatus, `housesRevision`, `mapHousesRevision`, …) |
| `data/map.json` | маніфест UI (groups, today/tomorrow, places index) |
| `data/places/{id}.json` | геометрія одного НП |
| `data/dnipropetrovsk-oblast-latest.osm.pbf` | локальний extract OSM (Дніпропетровська область), джерело контурів |
| `data/osm-*.json` | кеш будинків / вулиць для join |
| `data/osm-tiles/` | незавершений Overpass fallback (чекпоінти плиток) |

---

## Env (`.env.local`)

Див. [`.env.example`](.env.example). Shell-env має пріоритет над файлом.

| Ключ | Навіщо |
|------|--------|
| `PORT` | порт процесу Next (один для app) |
| `HOST` | на чому слухати: `127.0.0.1` або `0.0.0.0` |
| `PUBLIC_HOST` | адреса в браузері: localhost / домен / публічний IP (для лога URL) |
| `PUBLIC_PORT` | зовнішній порт, якщо NAT ≠ `PORT` |
| `ADMIN_PASSWORD`, `SQLITE_PATH`, `APP_TZ`, … | адмін, БД, годинник UI (куки ДТЕК — у SQLite) |
| `TRUST_PROXY` | `1` лише якщо свій reverse-proxy перезаписує `X-Forwarded-For` |
| `STREET_OUTAGE_RATE_LIMIT`, `STREET_OUTAGE_MISS_LIMIT`, `PLACE_RATE_LIMIT` | ліміти публічних API; без проксі див. `*_SHARED_RATE_LIMIT` |
| `OSM_PBF_PATH`, `OSM_PBF_URL` | локальний PBF і джерело завантаження; default — обласний extract ~59 МБ. Старі значення `ukraine-latest` ігноруються |

Приклад прод за NAT: `PORT=4173`, `HOST=0.0.0.0`, `PUBLIC_HOST=93.x.x.x`, `PUBLIC_PORT=1234` → в логу `http://93.x.x.x:1234`.

---

## ДТЕК — деталі дампу

Сайт: [dtek-dnem.com.ua/ua/shutdowns](https://www.dtek-dnem.com.ua/ua/shutdowns). Прапорці `dump-dtek`: `--place=`, `--redo`, `--phase=`, `--delayMs`, `--maxStreets`, `--reset=houses|all`, `--city=` (ad-hoc).

Група з `sub_type_reason`. Multi-групи на карті — окремі фічі. Group-drift: таблиця SQLite `group_drift` (лише різниця **останнього** успішного `houses`-дампу; наступний прогін робить `DELETE`+`INSERT`). У адмінці на цій тасці — **CSV drift** → `/api/admin/jobs/{id}/group-drift` (CSV збирається з таблиці, без файлу на диску).

---

## Рекомендація / статус

Карта: **MapLibre** у React (`components/map/MapApp.tsx`). Геометрія — лише OSM; у ДТЕК координат немає.
