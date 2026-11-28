# map-yasno

Карта города с сегментацией по группам отключений Yasno: здания/адреса красятся по текущему слоту графика.

| Цвет | Слот `planned-outages` |
|------|------------------------|
| серый | `Definite` (плановое отключение) |
| зелёный | `NotPlanned` (свет по графику есть) |

> Это **не** realtime-факт «есть ли свет сейчас», а подсветка по опубликованному графику Yasno.

---

## Рекомендация по карте (React)

**MapLibre GL JS** + [`react-map-gl`](https://visgl.github.io/react-map-gl/) (или `@vis.gl/react-maplibre`).

Почему:

- бесплатные тайлы (OSM / собственные), без ключа Mapbox/Google на старте;
- нормально рисует тысячи полигонов зданий (GeoJSON / vector tiles);
- удобно менять `fill-color` по `feature-state` или свойствам при смене минуты/группы;
- тот же стек, что у похожих UA-карт отключений.

Альтернатива проще: **Leaflet + `react-leaflet`** — ок для прототипа, на большом городе с контурами зданий MapLibre обычно отзывчивее.

Геометрия зданий — из **OpenStreetMap** (Geofabrik / Overpass / `osmium` → GeoJSON). У Yasno координат нет.

---

## Архитектура данных

```
Yasno API                          OSM
─────────                          ───
cities / streets / houses    +     building footprints
        ↓                          (addr:street + addr:housenumber)
   group per house
        ↓
  join по нормализованному адресу
        ↓
  GeoJSON: building → group (1.1, 13.1, …)
        ↓
  React map: цвет = слот группы на «сейчас»
        ↑
  planned-outages (1 запрос, часто)
```

Два разных TTL:

1. **Справочник адрес → группа** — редко (дни), тяжёлый дамп + матчинг с OSM.
2. **График групп** (`planned-outages`) — часто (минуты/часы), один лёгкий JSON.

На одной улице дома часто в **разных** группах → красить надо **дома**, не улицы целиком.

---

## Yasno API — что известно

База: `https://app.yasno.ua/api/blackout-service/public`  
Черновик запросов: [`api.rest`](./api.rest).

### Регионы / DSO

| regionId | dsoId | Где |
|----------|-------|-----|
| `25` | `902` | Київ (ДТЕК КЕМ), `hasCities: false` |
| `3` | `301` | Дніпропетровщина, ДнЕМ |
| `3` | `303` | Дніпропетровщина, ЦЕК |

Пример: м. Кам’янське → `regionId=3`, `dsoId=301`, `cityId=8`.

### Эндпоинты адресов (`/shutdowns/addresses/v2/…`)

| Путь | Поведение |
|------|-----------|
| `regions` | список регионов + DSO |
| `cities?regionId&dsoId` | полный список городов **без** `query` (~1075 для region 3) |
| `streets?…&query=` | поиск: **мин. 3 символа**, иначе `[]`; **макс. 20** результатов |
| `houses?…&streetId&query=` | пустой `query` часто отдаёт дома, но тоже **cap 20** |
| `group?…&streetId&houseId` | `{"group":13,"subgroup":1}` → ключ графика `13.1` |

**Bulk «все адреса с группами» нет.** ID улиц/домов публично не выгружаются списком — только через поиск.

### График

`GET /shutdowns/regions/{regionId}/dsos/{dsoId}/planned-outages`

- ключи: `"1.1"`, `"2.1"`, … (`group.subgroup`);
- `today.slots[]`: `start`/`end` — минуты от полуночи, `type`: `Definite` | `NotPlanned` | …;
- `status`: `ScheduleApplies`, `WaitingForSchedule`, `NoOutages`, `EmergencyShutdowns`, …

`static.yasno.ua/.../outages` — SPA, не датасет адресов.

### Дамп города в JSON (`scripts/dump-city.mjs`)

Адаптивный substring-поиск + **пауза между запросами** + checkpoint (можно прервать и продолжить с того же места).

#### Примеры: м. Кам’янське

Параметры: `regionId=3`, `dsoId=301` (ДнЕМ), `cityId=8`.

```bash
# 1) Полный дамп (улицы → дома → группы → JSON), пауза 400ms
npm run dump:city -- --regionId=3 --dsoId=301 --cityId=8 --delayMs=400 --seed=smart

# то же короче (region/dso уже по умолчанию 3/301)
npm run dump:city -- --cityId=8 --delayMs=400 --seed=smart

# 2) По фазам (удобно, если ночь / долгий прогон)
npm run dump:city -- --cityId=8 --delayMs=400 --phase=streets
npm run dump:city -- --cityId=8 --delayMs=400 --phase=houses
npm run dump:city -- --cityId=8 --delayMs=400 --phase=groups

# 3) Только пересобрать итоговый JSON из checkpoint (без API)
npm run dump:city -- --cityId=8 --phase=export

# 4) Быстрый смоук-тест (5 запросов улиц, не полный справочник)
npm run dump:city -- --cityId=8 --phase=streets --maxStreetQueries=5

# 5) Более полный обход улиц (медленно; сильнее нагрузка — увеличь delay)
npm run dump:city -- --cityId=8 --seed=full --delayMs=500 --phase=streets

# 6) Пересобрать улицы с нуля (если нашли мало — см. ниже про cap=20 и «вул.»)
# Сначала останови текущий прогон (Ctrl+C), затем:
npm run dump:city -- --cityId=8 --delayMs=400 --seed=smart --reset=streets --phase=streets
```

> **Почему было ~90 / ~106 вместо ~600:** API отдаёт макс. 20 на запрос. Рабочая ветка — `вул. ` → `вул. а` → … (с пробелом после точки). Раньше скрипт углублял в `вул.а` без пробела и/или останавливался на `--maxStreetQueries`. На живом API для Кам’янського (`cityId=8`) полный обход `вул. `/`пров. `/`просп. `… даёт **~592 улицы**. После фикса: останови прогон → `--reset=streets` → снова `phase=streets` без `maxStreetQueries`.

После успешного прогона для Кам’янського:

| Файл | Назначение |
|------|------------|
| `data/checkpoint-3-301-8.json` | прогресс / resume |
| `data/city-3-301-8.json` | результат: `byGroup` + `addresses` |

#### Другие города (ДнЕМ)

Сначала список городов:

`GET .../addresses/v2/cities?regionId=3&dsoId=301`  
Примеры: `cityId=6` — м. Дніпро, `cityId=8` / `9` — м. Кам’янське (в справочнике два написания).

```bash
npm run dump:city -- --cityId=8 --delayMs=400 --seed=smart
```

#### Флаги

| Флаг | Смысл |
|------|--------|
| `--cityId` | обязательный |
| `--regionId` / `--dsoId` | по умолчанию `3` / `301` |
| `--delayMs` | пауза перед каждым HTTP (default `400`) |
| `--seed=smart\|letters\|full` | насколько агрессивно искать улицы |
| `--phase=…` | `streets` \| `houses` \| `groups` \| `export` \| `all` |
| `--maxStreetQueries=N` | лимит для теста |
| `--reset=streets\|houses\|groups\|all` | сбросить фазу в checkpoint (зависимые фазы тоже) |

Формат `byGroup["13.1"].streets["2681"].houses[]` — дома уже разложены по группам.

Сопоставление с OSM — отдельный шаг (нормализация «вул./просп.», номера `8А`/`8-А`). Полного совпадения не будет.

---

## ДТЕК ДнЕМ (`scripts/dump-dtek.mjs`)

Второй источник той же области: [dtek-dnem.com.ua/ua/shutdowns](https://www.dtek-dnem.com.ua/ua/shutdowns). Группы здесь не `13.1`, а `GPV13.1` / `GPV2.1`. С Yasno их нельзя смешивать: нумерация другая.

Страница при загрузке уже содержит:

- справочник населённых пунктов и улиц (~1100 городов, ~17k улиц);
- сегодняшний график всех групп.

Дома и привязка дома к группе приходят **одним POST на улицу** (`/ua/ajax`, `method=getHomeNum`). Отдельного запроса на каждый дом нет. На одной улице дома часто в разных группах — сектор карты всё равно по дому.

Сайт закрыт Incapsula, прямой `fetch` из Node получает пустую страницу. Скрипт один раз открывает её в headless Chrome (`google-chrome-stable` или `CHROME_PATH`) и дальше ходит тем же запросом, что форма на сайте. Нужен Node 22+ (в проекте уже есть).

### Примеры: м. Кам’янське

В справочнике два написания города (`м. Кам’янське` и `м. Кам'янське`), вместе ~630 улиц. `--city` — подстрока без учёта регистра; апострофы `'` / `’` считаются одним символом. Без `--city` полный обход региона не стартует.

```bash
# адрес → группа + сегодняшний график, пауза 400ms
npm run dump:dtek -- --city="м. Кам’янське" --delayMs=400

# только обновить график (страница, без обхода домов)
npm run dump:dtek -- --city="м. Кам’янське" --phase=schedule

# пересобрать JSON из checkpoint
npm run dump:dtek -- --phase=export

# смоук: две улицы
npm run dump:dtek -- --city="м. Кам’янське" --maxStreets=2 --delayMs=300

# выкинуть уже собранные дома и пройти заново
npm run dump:dtek -- --city="м. Кам’янське" --reset=houses --delayMs=400
```

Ctrl+C безопасен: прогресс в checkpoint, следующий запуск пропускает готовые улицы.

| Файл | Назначение |
|------|------------|
| `data/checkpoint-dtek-dnem.json` | прогресс / resume |
| `data/dtek-dnem.json` | результат |

В JSON:

- `addresses[]` — `city`, `street`, `house`, `group` (`GPV15.1`). Если дом на двух линиях, `groups` содержит обе и `multi: true`.
- `byGroup` — те же дома, уже разложенные по группам (заготовка сектора).
- `schedule.days["YYYY-MM-DD"][group].slots` — график на сегодня. `start` / `end` в минутах от полуночи, `status`: `yes` (свет есть), `no` (нет), `maybe`. Коды `first` / `second` / `mfirst` / `msecond` разложены на получасовые слоты. Расшифровка — в `legend`.

#### Флаги

| Флаг | Смысл |
|------|--------|
| `--city` | подстрока города; обязателен для `houses` и `all` |
| `--delayMs` | пауза перед каждым POST улицы (default `400`) |
| `--phase=…` | `houses` \| `schedule` \| `export` \| `all` |
| `--maxStreets=N` | лимит улиц для теста |
| `--reset=houses\|all` | сбросить дома в checkpoint |

### Карта

Адреса ДТЕК без координат. Скрипт стыкует их с контурами домов OpenStreetMap (нормализация «вул./проспект», номера `10 А` / `10А`) и красит здания по группе.

В OSM адрес есть не у каждого дома: на Кам’янському из ~20 тыс. адресов ДТЕК на карту садится около 5 тыс. зданий. Остальные просто не нарисованы в OSM.

```bash
node scripts/build-map.mjs
npm run map
```

Открыть `http://127.0.0.1:4173`. Слева список групп `GPV…` и полоска графика на сегодня. Клик по группе оставляет на карте только её. Режим «Зараз» перекрашивает дома по текущему слоту: зелёный — свет есть, серый — нет. Клик по дому показывает адрес и группу.

Файл карты: `data/map-kamianske.json`. Контуры OSM: `data/osm-kamianske.json`.

---

## Как красить на карте и «секции»

1. **Единица отрисовки — дом (полигон OSM)**, свойство `group: "13.1"`.
2. Раз в N минут тянете `planned-outages` → для каждой группы текущий `slot.type`.
3. В MapLibre один слой зданий, цвет через expression / `feature-state`:
   - `Definite` → серый  
   - `NotPlanned` → зелёный  
   - нет матча / нет группы → прозрачный или нейтральный
4. **Секции = группы**, не улицы:
   - легенда / сайдбар: список ключей `1.1`, `2.1`, … с тем же цветом, что на карте;
   - клик по секции → `filter` / `setFilter` по `group`;
   - клик по дому → попап (адрес, группа, ближайшие слоты).
5. Опционально `turf.dissolve` домов одной группы → общий контур «зоны», но для точности оставляйте и отдельные здания (границы групп зубчатые).

Не группируйте секцию как «вся улица» — на одной улице часто несколько групп.

---

## Что реализовано сейчас

| Компонент | Статус |
|-----------|--------|
| Исследование публичного Yasno API | сделано |
| Скрипт дампа streets/houses/groups → JSON | `scripts/dump-city.mjs` |
| Дамп ДТЕК ДнЕМ: адрес → `GPV…` + график на сегодня | `scripts/dump-dtek.mjs` |
| Join адрес ↔ OSM (GeoJSON зданий) | не начат |
| React + MapLibre UI | не начат |
| Подсветка по слотам `Definite` / `NotPlanned` | не начат |

---

## Предполагаемые следующие шаги

1. Прогнать дамп для выбранного `cityId` (с нормальным `--delayMs`).
2. Выгрузка OSM buildings по bbox → `data/buildings.geojson`.
3. Матчер адрес → `group` → GeoJSON со свойством `group`.
4. React + MapLibre: цвет по слоту, легенда по группам.
5. Фоновый refresh только `planned-outages`.
