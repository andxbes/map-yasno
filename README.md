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
npm run map:refresh   # dump:schedule + map:build
```

---

## Два TTL (важливо)

| Що | Звідки | Команда | Коли |
|----|--------|---------|------|
| Адреса → група (`GPV…`) | POST `getHomeNum` по кожній вулиці | `npm run dump:dtek -- --place=…` | **рідко** (один раз на НП, або коли свідомо перезбираєш довідник) |
| Розклад груп на сьогодні | сторінка shutdowns (без обходу вулиць) | `npm run map:refresh` або `dump:dtek -- --phase=schedule` | щодня / за потреби |
| Контури будинків + join | Overpass OSM + матч адреси | частина `map:build` | після нового place або зміни адрес |

**`map:refresh` не збирає адреси заново.** Він оновлює слоти в checkpoint/експорті і перезбирає GeoJSON з уже збережених груп. Група будинку живе в checkpoint (`housesByStreet`), доки не зробиш повторний `phase=houses` (зазвичай з `--reset=houses`).

### Чому група «стрибала» (13.1 ↔ інша)

1. Багато адрес на **двох лініях** (`multi`, ~тисячі в Кам’янському) — наприклад близнюки `GPV6.1` ↔ `GPV16.1`. На карті колір береться з першої групи в списку; у попапі показуються **усі**.
2. Повторний обхід вулиць може змінити порядок/`sub_type_reason` з боку ДТЕК. Скрипт тоді пише `group-drift: …` (порівняння з попередньою відповіддю в checkpoint).
3. Оновлення лише розкладу **не** змінює прив’язку адреса → група.

---

## Населені пункти (мультимістська карта)

Конфіг: [`config/places.json`](config/places.json) (читає [`scripts/places.mjs`](scripts/places.mjs)).

На карті **усі** вже зібрані будинки лишаються видимими. Селект лише міняє **центр / zoom**, не фільтрує шари. Join — **окремо по кожному place** → `data/map.json`.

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

Що вже зроблено для швидшого старту:

- сервер віддає `/city.json` з **gzip** (`Accept-Encoding`);
- координати в збірці округлюються (менший JSON);
- важкий розрахунок «близнюків» груп відкладений після першого кадру;
- камера центрується на вибраному place, а не `fitBounds` по всьому регіону.

Якщо стане тісно далі: різати фічі по viewport / vector tiles, або вантажити place’і окремими шарами — це вже наступний етап, не поточний vanilla GeoJSON.

### Мобільний UI

На вузькому екрані сайдбар ховається. Знизу dock:

- вибір НП (якщо в `localStorage` ще не було вибору — спроба **геолокації** → найближчий place у радіусі ~80 км);
- шкала часу з кнопками **− / +** (крок 10 хв) і кнопкою «зараз»;
- чіпи груп, у яких **є світло** на вибрану хвилину.

Кнопка «Групи» відкриває повний список / пошук / фільтри.

---

## Команди

| Script | Що робить |
|--------|-----------|
| `npm run dump:dtek` | дамп адрес з `config/places.json` (за замовч. лише pending) |
| `npm run dump:status` | покриття place’ів у checkpoint |
| `npm run dump:schedule` | лише розклад |
| `npm run map:build` | OSM + join → `data/map.json` |
| `npm run map:refresh` | розклад + `map:build` |
| `npm run map` | локальний сервер `web/` + `/city.json` |
| `npm run dump:city` | окремий дослідницький дамп Yasno API (не основний пайплайн карти) |

Сервер (`scripts/serve-map.mjs`) віддає `data/map.json` як `/city.json`, з fallback на старий `data/map-kamianske.json`.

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
  map.json  →  MapLibre UI (селект центру, групи, горизонт)
```

Файли:

| Файл | Призначення |
|------|-------------|
| `data/checkpoint-dtek-dnem.json` | прогрес / resume дампу |
| `data/dtek-dnem.json` | адреси + групи + розклад (усі зібрані НП разом) |
| `data/osm-{place}.json` | сирий Overpass по place |
| `data/map.json` | GeoJSON для UI + `places` + `groups` |

---

## UI карти

- селект населеного пункту → `flyTo` центру; усі фічі лишаються на шарі;
- список груп `GPV…`, клік фільтрує будинки групи;
- «Де є світло» + повзунок часу (крок 10 хв, TZ `Europe/Kyiv`);
- пошук за вулицею/будинком;
- клік по будинку — адреса, місто, **усі** групи й статус на вибрану хвилину.

---

## ДТЕК ДнЕМ — деталі дампу

Сайт: [dtek-dnem.com.ua/ua/shutdowns](https://www.dtek-dnem.com.ua/ua/shutdowns). Групи вигляду `GPV13.1` (не змішувати з ключами Yasno `13.1`).

Сторінка вже містить довідник НП/вулиць і графік груп. Доми й прив’язка до групи — один POST на вулицю (`getHomeNum`). Сайт за Incapsula: скрипт відкриває headless Chrome (`google-chrome-stable` або `CHROME_PATH`). Потрібен Node 18+.

### Прапорці `dump-dtek`

| Прапорець | Сенс |
|-----------|------|
| (без `--place`) | усі `enabled` з `config/places.json`; дамп лише incomplete |
| `--place=` | id (кома / `all`); точний матч `dtekCities` |
| `--redo` | перезібрати вибрані place (скидає їх `doneStreets`) |
| `--city=` | підрядок назви НП поза конфігом |
| `--delayMs` | пауза між POST (default `400`) |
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
