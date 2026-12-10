# map-yasno

Карта відключень **ДТЕК ДнЕМ**: будинки з OpenStreetMap фарбуються за групою (`GPV…`) і сьогоднішнім слотом графіка.

| Колір на карті (режим «Де є світло») | Слот |
|--------------------------------------|------|
| зелений | `yes` — світло є |
| сірий / приховано | `no` / `maybe` |

Це підсвітка за **опублікованим графіком**, не realtime-факт «чи є світло зараз».

> **Обов’язково:** при ключових змінах поведінки, команд, формату даних або пайплайну — одразу оновлюй цей README. Інакше наступні правки легко затруть актуальний опис застарілим.

---

## Швидкий старт (вже є дамп Кам’янського)

```bash
npm run map:build   # data/dtek-dnem.json + OSM → data/map.json
npm run map         # http://127.0.0.1:4173
```

Оновити лише сьогоднішній розклад (адреси й групи **не** чіпає):

```bash
npm run map:refresh   # dump:schedule + map:build (plain HTTP, без Chrome)
```

Дамп іде лише через HTTP (`/ua/ajax` + Yii2 CSRF) — підходить для ARM/Termux.

Повторно обійти будинки й оновити групи, якщо ДТЕК їх змінив (окремо від `map:build`):

```bash
npm run dump:houses
```

Група береться з відповіді `getHomeNum` (`sub_type_reason`). Скрипт перезаписує `housesByStreet`, експортує `dtek-dnem.json`. Якщо набір груп у будинка змінився — рядок у `data/group-drift-*.csv` (`city,street,house,groups_was,groups_now`) і підсумок по вулицях у лог. **Перестановка** тих самих multi-груп місцями не вважається зміною. Після цього, щоб побачити на карті: `npm run map:build`.

Один НП: `npm run dump:dtek -- --place=auly --phase=houses --redo`. Лише Кам’янське: `npm run dump:houses:kamianske`.

---

## Два TTL (важливо)

| Що | Звідки | Команда | Коли |
|----|--------|---------|------|
| Адреса → група (`GPV…`) | POST `getHomeNum` (`sub_type_reason`) | `npm run dump:houses` | **рідко** (підозра на drift) |
| Розклад груп на сьогодні | сторінка shutdowns (без обходу вулиць) | `npm run map:refresh` | щодня / за потреби |
| Контури будинків + join | Overpass OSM + матч адреси | `npm run map:build` | після нового place / після `dump:houses` |

**`map:refresh` не збирає адреси заново.** Група будинку живе в checkpoint, доки не зробиш `dump:houses`.

### Чому група «стрибала» (13.1 ↔ інша)

1. Багато адрес на **двох лініях** (`multi`, ~тисячі в Кам’янському) — наприклад `GPV6.1` і `GPV16.1` на одних і тих самих будинках. На карті **кожна черга — окрема фіча** (той самий контур, свій `group`/колір/фільтр світла); у списку й попапі — **окремі** групи.
2. Повторний обхід вулиць може змінити `sub_type_reason` з боку ДТЕК. Скрипт тоді пише `group-drift: …` і CSV (порівняння з попередньою відповіддю в checkpoint; reorder multi-груп ігнорується).
3. Оновлення лише розкладу **не** змінює прив’язку адреса → група.

---

## Населені пункти (мультимістська карта)

Конфіг: [`config/places.json`](config/places.json) (читає [`scripts/places.mjs`](scripts/places.mjs)).

На карті **усі** вже зібрані об’єкти лишаються видимими. Селект лише міняє **центр / zoom**, не фільтрує шари. Join — **окремо по кожному place** → `data/map.json`.

**Гібрид геометрії:** іменовані `highway` → коридори (шар знизу) + полігони будинків з адресою (шар зверху). У селах коридори дають покриття без OSM-footprint; у місті видно і вулицю, і контури будинків. Заливки напівпрозорі (multi ще м’якші), щоб підписи вулиць з базової карти не затирались. Якщо на одній назві кілька значущих груп і є OSM-будинки — **лінію ріжемо на відрізки** за найближчим будинком; на multi-будинку (`6.1|16.1`) відрізок малює **обидві** черги (накладання), різні черги вздовж вулиці (`13.1` / `15.1`) — окремі шматки. Без footprint: близнюки з ≈паритетом адрес — обидва коридори, інакше лише лідер. Попап відрізка — лише його `group`; «кілька груп» — лише для multi-будинку. «У видимій області» рахує і будинки, і коридори.

**Матч вулиць (глобально для кожного place):** спочатку локальні `dtekCities` (+ опційний `streetDtekCities` для відомих міток ДТЕК не туди). Далі — лише «сирітські» рядки сусідів у ~25 км: у сусіда є така вулиця в ДТЕК, але **немає** одноіменної `highway` у його OSM. Інакше «Перемоги» з Аулів наїжджає на Курилівку. У попапі місто = label цього place, не джерело ДТЕК.

### Як заповнювати `config/places.json`

Один елемент масиву `places` = один пункт у селекті карти й одна «пачка» для дампу/OSM.

Приклад:

```json
{
  "id": "auly",
  "label": "Аули",
  "enabled": true,
  "center": [34.45, 48.54],
  "zoom": 14,
  "dtekCities": ["смт Аули", "с-ще Аули"],
  "osm": {
    "areaId": 3619652660,
    "file": "data/osm-auly.json"
  }
}
```

| Поле | Що писати | Як взяти |
|------|-----------|----------|
| `id` | латиниця, унікальний ключ (`auly`, `kryvyi-rih`) | сам вигадуєш; далі в CLI: `--place=auly` |
| `label` | підпис у селекті UI | зручна коротка назва українською |
| `enabled` | `true` / `false` | `false` — не дампати й не тягнути в збірку карти, рядок у конфігу лишається |
| `center` | `[lng, lat]` (не lat/lng!) | центр на [openstreetmap.org](https://www.openstreetmap.org) / Nominatim; це куди `flyTo` при виборі в селекті |
| `zoom` | число, зазвичай `11`–`14` | місто ~11–12, смт/село ~13–14 |
| `dtekCities` | масив **точних** рядків з довідника ДТЕК | див. нижче — без «майже» і без своїх скорочень |
| `streetDtekCities` | опційно: зайві рядки ДТЕК **лише** для матчу highway | коли ДТЕК помилково повісив вулиці цього села на сусіда (приклад: Куліші → Петриківка) |
| `osm.areaId` | Overpass **area** id | `3600000000 + osm_relation_id`, якщо є admin/place **relation** |
| `osm.bbox` | `[west, south, east, north]` | якщо в OSM лише node (як Єлизаветівка) — bbox навколо села |
| `osm.file` | шлях до кешу Overpass | зазвичай `data/osm-{id}.json` |

Потрібен **або** `areaId`, **або** `bbox` (разом із `file`).

#### 1) `dtekCities` — найважливіше поле

Дамп шукає вулиці **лише** за точним збігом рядка з довідником на [dtek-dnem.com.ua](https://www.dtek-dnem.com.ua/ua/shutdowns). Підрядок «Кам’янське» у конфігу **не** спрацює — треба як у довіднику: `м. Кам’янське`.

Як знайти імена:

1. Хоч раз відкрий сторінку через дамп (будь-який `dump:dtek` / `dump:schedule`) — довідник потрапить у `data/checkpoint-dtek-dnem.json` → ключі `streetsByCity`.
2. Пошук по файлу / jq, наприклад:
   ```bash
   node -e "
   const j=require('./data/checkpoint-dtek-dnem.json');
   const q='аули'; // змінити
   console.log(Object.keys(j.streetsByCity).filter(n=>n.toLowerCase().includes(q)).sort().join('\n'));
   "
   ```
3. У `dtekCities` скопіюй **усі** потрібні варіанти написання, які реально хочеш зібрати. Типові пастки:
   - два апострофи: `'` і `’` → для Кам’янського в конфігу вже обидва рядки;
   - `смт …` і `с-ще …` — різні записи з різним набором вулиць (Аули: обидва);
   - «Петриківська ТГ» у ДТЕК майже порожня; вулиці сидять у `смт/с-ще Петриківка` — їх і вкажи, якщо потрібна Петриківка;
   - не плутай сусідні села: одне place = один логічний пункт селекту; інше село — окремий об’єкт у `places` або додатковий рядок у `dtekCities`, якщо свідомо хочеш злити в один пункт.

Перевірка після правки конфігу: `npm run dump:status` — для place має з’явитись `streets N/M`, а не `DTEK names not in directory yet`.

#### 2) `osm.areaId` / `bbox` і `file`

Контури будинків тягнуться з Overpass.

**Relation (краще):** Nominatim / OSM → relation id → `areaId = 3600000000 + id` (Аули: `19652660` → `3619652660`).

**Bbox (коли relation немає):** для Єлизаветівки в OSM лише `place=village` node — у конфігу `bbox: [west, south, east, north]` навколо центру (не занадто широкий, щоб не підхопити чужі села).

`file` — кеш Overpass; якщо немає, `map:build` завантажить сам.

#### 3) `center` / `zoom`

Лише для камери селекту. На видимість сусідніх уже зібраних НП не впливає: будинки Аул лишаються на карті, навіть коли вибрано Кам’янське.

#### 4) Чеклист нового НП

1. Допиши об’єкт у [`config/places.json`](config/places.json).
2. `npm run dump:status` — імена ДТЕК пізнані, є `pending`.
3. `npm run dump:dtek` (або `--place=твій-id`) — зібрати адреси → групи.
4. `npm run map:build` — OSM + join.
5. `npm run map` — пункт у селекті.

### Збір адресної бази з конфігу

```bash
npm run dump:status                 # що вже зібрано / що ще pending
npm run dump:dtek                   # за замовчуванням лише неповні place з конфігу
npm run dump:dtek -- --place=auly   # один НП (пропускає вже done вулиці)
npm run dump:dtek -- --redo         # перезібрати всі enabled
npm run dump:dtek -- --place=auly --redo   # перезібрати лише Аули
```

За замовчуванням скрипт **не** чіпає повністю зібрані НП і **не** ходить по вже `done` вулицях — лише добирає хвости / нові place. `--redo` скидає `doneStreets` лише для вибраних place (старі групи лишаються для `group-drift`).

`--city="…"` — разовий substring поза конфігом. Для звичайної роботи — лише `config/places.json` + `--place=` / `--redo`.

### Чи гальмуватиме карта з ростом НП?

Коротко: **GeoJSON усіх будинків в одному `/city.json` зростає лінійно** (зараз уже десятки тисяч полігонів / кілька–десятки МБ). MapLibre малює їх нормально на десктопі; на слабкому мобільному з усім Кривим Рогом+сусідами можливі лаги пану/зуму.

Що вже зроблено для швидшого старту / покриття:

- у `web/index.html` `preconnect` + `preload` на `maplibre-gl.js` і `modulepreload` на `/app.js`, щоб скрипти карти стартували разом із CSS, а не після розбору HTML;
- сервер віддає `/city.json` з **gzip** (`Accept-Encoding`);
- координати в збірці округлюються (менший JSON);
- перший кадр без зайвих важких проходів по всіх фічах;
- камера центрується на вибраному place, а не `fitBounds` по всьому регіону;
- **вулиці OSM** як шар поруч із будинками (окремі файли `data/osm-streets-{id}.json`).

**Overpass** — спільний публічний API (часто сам `at capacity`, не лише від нас). Білд: один combined-запит на place, пауза `OVERPASS_GAP_MS` (default **20s**), при `queue full` — cooldown `OVERPASS_CAPACITY_COOLDOWN_MS` (default **90s**), менше ретраїв і sticky-дзеркало. При провалі **не** пише порожній кеш (наступний `map:build` спробує знову); цей прогін іде з порожнім OSM для place. Вже скачані `data/osm-*.json` не чіпає — після schedule-only refresh Overpass не дергається.

Якщо стане тісно далі: різати фічі по viewport / vector tiles, або вантажити place’і окремими шарами — це вже наступний етап.

### Мобільний UI

На вузькому екрані сайдбар ховається. Знизу dock:

- вибір НП (якщо в `localStorage` ще не було вибору — спроба **геолокації** → найближчий place у радіусі ~80 км);
- шкала часу з кнопками **− / +** (крок 10 хв) і кнопкою «зараз»;
- чіпи груп, у яких **є світло** на вибрану хвилину.

Кнопка «Групи» відкриває повний список / пошук адреси (автодоповнення → зум) / фільтри груп.

---

## Команди

| Script | Що робить |
|--------|-----------|
| `npm run dump:dtek` | дамп адрес з `config/places.json` (за замовч. лише pending) |
| `npm run dump:status` | покриття place’ів у checkpoint |
| `npm run dump:schedule` | лише розклад |
| `npm run dump:cookies` | оновити `DTEK_COOKIE` у `serve.env`: спочатку Node (`node:https`), якщо WAF — Playwright (за замовч. system Chrome; `DTEK_COOKIES_CHANNEL=chromium` — bundled) |
| `npm run dump:houses` | повторний обхід вулиць: оновити групи (+ export + `data/group-drift-*.csv`); карта окремо через `map:build` |
| `npm run dump:houses:kamianske` | те саме лише для `kamianske` (~630 вулиць), без решти НП |
| `npm run map:build` | OSM + join → `data/map.json` (маніфест) + `data/places/{id}.json` |
| `npm run map:refresh` | розклад + `map:build` (адреси не чіпає) |
| `npm run map` | сервер `web/` + `/city.json`; опитування розкладу **щогодини** (+ boot): `dump:schedule`, `map:build` лише якщо `today`/`updatedAt` змінились; `SCHEDULE_INTERVAL_MS` (default 1h); `SCHEDULE_CRON=0` вимикає |
| `npm run clean:data` | прибрати сміття в `data/`: `group-drift-*.csv`, `map-kamianske.json`, `*.part`; `--dry-run`; `--empty-osm` — порожні OSM-stubs |
| `npm run dump:city` | окремий дослідницький дамп Yasno API (не основний пайплайн карти) |

Сервер (`scripts/serve-map.mjs`) віддає `data/map.json` як `/city.json`, з fallback на старий `data/map-kamianske.json`. Поки процес живий — **щогодини** (і на старті) тягне `dump:schedule`; ДТЕК інколи міняє fact серед дня. `map:build` лише коли змінились `today`/`updatedAt` (запис `map.json` атомарний через `.part`). Якщо Imperva/WAF ріже **Node / Playwright Chromium**, а звичайний **Chrome на цьому ж ПК** відкриває сайт нормально — це **не** порт карти (`4173` vs `1234`). `Host`-allowlist додає `PUBLIC_HOST:PORT` і, якщо є NAT, `PUBLIC_HOST:PUBLIC_PORT` (зовнішній порт ≠ listen). Типові причини: (1) TLS/JA3-відбиток Node `fetch` — дамп і `/api/street-outages` ходять через `node:https` (`scripts/dtek-http.mjs`); (2) **Imperva Error 15** на **bundled Chromium** Playwright — `dump:cookies` за замовчуванням бере **system Chrome** (`DTEK_COOKIES_CHANNEL=chrome`), без підміни UA; (3) `DTEK_COOKIE` спільний для `dump:schedule` і `/api/street-outages`, але live перед кожним CSRF-bootstrap **зрізав** `incap_ses_*`/`visid_*` → 403 на кліку по вулиці, хоча куки вже були в `serve.env`; тепер обидва шляхи лишають браузерну Imperva-сесію. Якщо й Chrome з Playwright не проходить — Cookie з ручного Chrome → `DTEK_COOKIE` у `config/serve.env`. Примусово браузер: `DTEK_COOKIES_BROWSER=1`. Запасний файл — `config/dtek.cookies`. Далі `npm run dump:schedule` / cron підхопить сам. На Termux Playwright не став. При жорсткому блоці dump **одразу зупиняється** → `data/schedule-fetch.json`, наступна спроба не раніше ніж за годину. Окремого API «лише розклад» у ДТЕК немає — `fact` приїжджає в `getHomeNum`, тому `dump:schedule` робить **1–2** такі запити (перша вулиця з `dtekCities`), без обходу вулиць. Порожній fact без слотів не затирає попередній графік. У сайдбарі **«Графік на … · оновлено …»**. Вкладка раз на хвилину питає легкий `/schedule-meta.json` (`data/schedule-meta.json`) і `reload`, якщо на диску новіший графік.

**Публічний доступ / проброс порту.** Без налаштувань — лише localhost (`http://127.0.0.1:4173`). Порт і домен/IP можна задати через env **або** файл `config/serve.env` (приклад: `config/serve.env.example`; сам `serve.env` у `.gitignore`):

```bash
cp config/serve.env.example config/serve.env
# edit: PORT=…  PUBLIC_HOST=…  PUBLIC_PORT=… (якщо NAT)
npm run map
```

```bash
# те саме без файлу:
PORT=4173 PUBLIC_HOST=map.example.com npm run map

# проброс зовнішнього :1234 на listen 4173 (браузер шле Host: IP:1234):
PORT=4173 PUBLIC_HOST=203.0.113.10 PUBLIC_PORT=1234 BIND=0.0.0.0 npm run map
```

| Ключ | Default | Що робить |
|------|---------|-----------|
| `PORT` | `4173` | порт |
| `PUBLIC_HOST` | _(порожньо)_ | публічний домен або IP (через кому); alias `DOMAIN` |
| `PUBLIC_PORT` | _(порожньо)_ | зовнішній порт у URL, якщо NAT/проброс ≠ `PORT` (інакше `/api/*` → **421**) |
| `BIND` | `127.0.0.1`, або `0.0.0.0` якщо є `PUBLIC_HOST` | на чому слухати (`HOST=` теж ок) |
| `ALLOWED_HOSTS` | localhost + `PUBLIC_HOST` | явний список `Host`; `*` — вимкнути перевірку |
| `MAX_CONNECTIONS` | `64` | ліміт одночасних з’єднань |
| `RATE_LIMIT` | `90` | макс. запитів на IP за хвилину |
| `CLOCK_OFFSET_MINUTES` | `0` | лише серверний «сьогодні» для cron (`kyivToday`); якщо Termux на **+2 год** → `-120`. UI «зараз» = годинник **браузера** |
| `DTEK_COOKIE` | _(порожньо)_ | Cookie з браузера, якщо Node ловить Imperva 403; у лапках одним рядком |
| `STREET_OUTAGE_CACHE_MS` | `600000` (10 хв) | TTL кешу `/api/street-outages` (live-уточнення по вулиці при кліку) |
| `STREET_OUTAGE_RATE_LIMIT` | `20` | окремий ліміт запитів `/api/street-outages` на IP/хв (загальний `RATE_LIMIT` теж діє) |
| `STREET_OUTAGE_MAX_UPSTREAM` | `2` | макс. паралельних live `getHomeNum` до ДТЕК |
| `STREET_OUTAGE_NEGATIVE_CACHE_MS` | `60000` | кеш помилок/WAF, щоб не долбити ДТЕК повторами |
| `SCHEDULE_INTERVAL_MS` | `3600000` (1h) | інтервал poll розкладу (не частіше) |
| `SCHEDULE_CRON` | _(увімкнено)_ | `0` — не опитувати розклад |

Shell-env має пріоритет над значеннями з `config/serve.env`. Якщо на карті «зараз» кривий — правити час на пристрої, з якого відкриваєш сайт (не ДТЕК). Offset у `serve.env` лише щоб cron на Termux не плутав дату.

**Автооновлення графіка (`npm run map`).** При старті процесу одразу йде `dump:schedule` (boot), потім той самий цикл кожні `SCHEDULE_INTERVAL_MS` (за замовч. 1 год). `map:build` викликається **лише** якщо після дампу змінились `today` або `updatedAt` — якщо fact той самий, збірка карти пропускається (це нормально для швидкого старту). `SCHEDULE_CRON=0` вимикає весь poll. Окремо: `npm run map:refresh` = завжди `dump:schedule` + `map:build` вручну, без HTTP-сервера.

Лише GET/HEAD; чужі методи → 405; чужий `Host` → 421; оверліміт → 429. Дамп `dtek-dnem.json` і checkpoint **не** віддаються по HTTP. `/city.json` — публічні адреси/групи за задумом продукту.

`/api/street-outages` — публічний проксі до ДТЕК: фіксований URL (не SSRF), лише міста/вулиці з довідника checkpoint, кеш ~10 хв + coalesce, окремий rate limit, ліміт паралелі upstream. Це зменшує ризик «через нас долбити ДТЕК», але не робить endpoint невидимим: багато різних IP/вулиць усе одно можуть витратити твій `DTEK_COOKIE`/ліміти Imperva.

---

## Архітектура даних

```
ДТЕК ДнЕМ (сторінка + getHomeNum)     OSM (Overpass per place)
───────────────────────────────       ────────────────────────
довідник НП / вулиць                  building + addr:*
адреса → GPV…                  +      контур будинку
розклад груп на сьогодні
        ↓
  checkpoint-dtek-dnem.json
        ↓ export
  dtek-dnem.json
        ↓ build-map (join окремо по place)
  map.json (маніфест) + places/{id}.json  →  MapLibre (viewport load сусідів)
```

Файли:

| Файл | Призначення |
|------|-------------|
| `data/checkpoint-dtek-dnem.json` | прогрес / resume дампу |
| `data/dtek-dnem.json` | адреси + групи + розклад (усі зібрані НП разом) |
| `data/group-drift-*.csv` | після `dump:houses`: місто, вулиця, будинок, групи було/стало |
| `data/osm-{place}.json` | сирий Overpass по place |
| `data/map.json` | маніфест UI: `places` (з `bbox`/`url`), `groups`, розклад; без важкої геометрії |
| `data/places/{id}.json` | будинки + вулиці одного НП |
| `data/places/index.json` | короткий індекс place’ів |

---

## UI карти

- селект населеного пункту → `flyTo` центру; геометрія підвантажується **по НП** (`/places/{id}.json`) для видимого bbox (+сусіди); на малому зумі **нові** fetch’і — лише найближчі N, уже закешовані НП в кадрі лишаються видимими (без мерехтіння при зумі); кеш у вкладці;
- у сайдбарі дата відображуваного графіка (`city.today`) і час оновлення з ДТЕК;
- список груп `GPV…`, клік по рядку фільтрує будинки групи; під рядком акордеон з інтервалами `yes` (коли є світло) — клік по інтервалу ставить повзунок на його початок; сортування: (1) зі світлом зараз, якщо увімкнено «Де є світло», (2) кількість будинків у видимій області карти, (3) загальна кількість адрес ДТЕК; напівпрозорі: без світла (коли чекбокс увімкнено) і відсутні у видимій області; чіпи «зі світлом» лише коли чекбокс увімкнено;
- «Де є світло» + повзунок часу (крок 10 хв на слайдері, TZ `Europe/Kyiv`); кнопки ± і ←/→ стрибають до **наступного вмикання/вимикання** (вибрані групи, інакше всі з фічами на карті); ховаються фічі з темним `group`; вибір групи фільтрує її копії; темні / поза екраном у списку тьмяніші, але лишаються окремими рядками;
- пошук адреси з автодоповненням → зум на будинок (без фільтрації/підсвітки шару);
- клік по будинку/вулиці — адреса, місто, **усі** групи й статус на вибрану хвилину; додатково сервер питає ДТЕК `getHomeNum` по вулиці (`/api/street-outages`) і в попапі показує live-уточнення (аварія / стабілізація + інтервал). Будинки з уточненням: червона заливка + номер на карті, список номерів у попапі (клік → зум); при кліку по вулиці карта підлітає до них. Кеш відповіді **~10 хв** на сервері (`STREET_OUTAGE_CACHE_MS`); запит іде по **усіх** сумісних назвах вулиці в довіднику (порядок слів / скорочення).

---

## ДТЕК ДнЕМ — деталі дампу

Сайт: [dtek-dnem.com.ua/ua/shutdowns](https://www.dtek-dnem.com.ua/ua/shutdowns). Групи вигляду `GPV13.1` (не змішувати з ключами Yasno `13.1`).

Довідник НП/вулиць і графік груп: `getStreets` + `getHomeNum` через `/ua/ajax` (Yii2 CSRF, без браузера). Node 18+. Відповідь `result:false` по одному НП/вулиці — не фатал: probe розкладу перебирає `dtekCities` з конфігу й запасні міста; обхід будинків пропускає вулицю; якщо живий fact не взявся — лишається розклад з checkpoint (і `map:refresh` не падає).

### Прапорці `dump-dtek`

| Прапорець | Сенс |
|-----------|------|
| (без `--place`) | усі `enabled` з `config/places.json`; дамп лише incomplete |
| `--place=` | id (кома / `all`); точний матч `dtekCities` |
| `--redo` | перезібрати вибрані place (скидає їх `doneStreets`) |
| `--city=` | підрядок назви НП поза конфігом |
| `--delayMs` | пауза між POST (default `500`) |
| `--phase=` | `houses` \| `schedule` \| `export` \| `status` \| `all` |
| `--maxStreets=N` | ліміт для смоуку |
| `--reset=houses\|all` | глобально перепройти вулиці / скинути дані |

У JSON адреси: `city`, `street`, `house`, `group`, `groups`, `multi`. Розклад: `schedule.days["YYYY-MM-DD"][group].slots`.

---

## Yasno API (дослідження)

База: `https://app.yasno.ua/api/blackout-service/public`  
Скрипт: [`scripts/dump-city.mjs`](scripts/dump-city.mjs). Для поточної карти основне джерело — ДТЕК ДнЕМ вище.

Приклад Кам’янського в Yasno: `regionId=3`, `dsoId=301`, `cityId=8`.

---

## Рекомендація стеку карти

Уже в проді локально: **MapLibre GL JS** (vanilla у `web/`). Для React-обгортки зручні `react-map-gl` / `@vis.gl/react-maplibre`. Геометрія будинків — лише з OSM; у ДТЕК/Yasno координат немає.

---

## Що реалізовано

| Компонент | Статус |
|-----------|--------|
| Дамп ДТЕК: адреса → `GPV…` + розклад | `scripts/dump-dtek.mjs` |
| Конфіг НП + pending/redo | `config/places.json`, `scripts/places.mjs` |
| Join адреса ↔ OSM (per place) → `map.json` | `scripts/build-map.mjs` |
| UI MapLibre: групи, горизонт, селект центру | `web/` |
| Дамп Yasno addresses API | `scripts/dump-city.mjs` |
