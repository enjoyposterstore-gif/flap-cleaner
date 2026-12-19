# Fuel Log (бывший Flap Cleaner): ТЗ

Дата: 2026-12-17. Машина: BMW 3 серии G20, iDrive 7 (MGU), США. Пакет тот же: `ep_flapclean`, версия 2.0.0,
репозиторий `enjoyposterstore-gif/flap-cleaner` (MGU Store обновит установленное приложение поверх).

## Зачем

Видеть, сколько денег уходит на бензин: за каждую поездку, за день, неделю, месяц, и отдельно за маршрут, который
включаешь сам (например, смена в Uber). Стирание 13822A / 138204 продолжает работать в фоне, как в 1.1.0.

## Что считает

| Счётчик | Когда идёт | Сброс | Хранится |
|---|---|---|---|
| **Trip A** | всегда, пока работает приложение (с машиной) | кнопка Reset (с подтверждением), прошлое значение остаётся для отмены | state.json |
| **Route** | от кнопки Start до Stop, переживает выключение машины | Stop сохраняет маршрут в историю | state.json, routes.json |
| **Поездки** | сами: от запуска двигателя до 10 мин без двигателя и без движения | — | trips/ГГГГ-ММ.json |
| **Дни** | каждая секунда пути пишется в свой календарный день (поездка через полночь делится честно) | — | days.json |

У каждого: мили, галлоны, $, MPG, время в движении и на месте. Деньги копятся по цене **в момент сжигания**: смена
цены не переписывает прошлое.

## Откуда данные (решения)

- **Расход:** блок двигателя (0x12), раз в секунду, пока работает мотор: `22 5656` (мл/с × 0.00119209), иначе OBD
  `01 5E` (л/ч × 0.05), иначе `22 4521` (кг/ч ÷ 0.745). Кандидаты как в Redline `fuel.js`, читатель `kit/dids.js`.
  Параллельно приложение учит масштаб счётчика впрыска `CDS2.statusInjectionVolume` (класс Flow из Live Data) и
  берёт его, когда блок молчит дольше 3 с (идёт стирание ошибок, шина занята). Мотор заглушен (start-stop): 0.
- **Пробег:** скорость `Vehicle2.statusCarSpeed2` (× 0.015625 км/ч), сложенная по времени. Нет скорости больше 5 с:
  прирост одометра `KombiIF.statusRangeTankStatus.mileageKilometre`.
- **Двигатель:** `CDS.statusEngineStatus`, запасной вариант: VehicleCondition (8 и 10).
- **Бак и запас хода:** `KombiIF.statusRangeTankStatus` (литры целые, км), опрос раз в 10 с.
- **Время:** местное; с 2.1.1 — верное по серверу CRM и калифорнийские сутки (`clock.js`, раздел 2.1.1).
- Внутри всё в км и литрах; на экран: мили, галлоны US, $, MPG (настройки: км / литры / л/100 км).
- Цена: по умолчанию $4.50 / галлон; меняется на дашборде (− / +) и в Settings (строка «Fuel price», окно с
  шагами ±0.01 и ±0.10, крутилкой iDrive по 0.01).

## Экран (1600 × 520, стиль M: тёмные панели, полосы M, крупные светлые цифры, красный акцент)

Вкладки: **Dashboard · Trips · Calendar · Stats · Routes · Flaps**.

```
 Dashboard
 ┌ Trip A ─────────────┐┌ Route ──────────────┐┌ Spending ────────────┐
 │ since Dec 17        ││ ● RECORDING 0:42:13 ││ Today      $6.20     │
 │ 128.4 mi            ││ 23.4 mi             ││ This week  $41.80    │
 │ FUEL  COST   MPG    ││ FUEL  COST   MPG    ││ This month $132.10   │
 │ 4.12  $16.03 31.2   ││ 0.81  $3.64  28.9   ││ NOW 27 MPG ▮▮▮▮▯     │
 │ drive 3:42 · $0.12/mi│ started 18:02       ││ Tank 9.8 gal · 270 mi│
 │ [Reset]             ││ [ STOP ]            ││ $4.49/gal  [−] [+]   │
 └─────────────────────┘└─────────────────────┘└──────────────────────┘
 Trips     дни с итогами, под ними поездки: время, длительность, мили, галлоны, MPG, $; текущая сверху (LIVE)
 Calendar  месяц сеткой (тепловая карта по $), < > по месяцам, итог месяца; справа выбранный день: итоги и поездки
 Stats     Week / Month / Year: столбики $ по дням (по месяцам за год), итоги, $/mi, MPG, сравнение с прошлым периодом
 Routes    маршруты Start/Stop: дата, время, мили, галлоны, MPG, $; идущий сверху
 Flaps     то, что было в 1.1.0: коды, история стираний, кнопки
```

Виджет на главном экране: Trip A (мили, $, галлоны, MPG), Route (идёт / готов, мили, $), внизу «Today $ · Week $».
Малый виджет: те же цифры текстом.

Кнопки панели HMI (если экраном управляет не набор): Route Start/Stop, Check & clear now, Settings.

## Не делаем

Ручной ввод заправок, экспорт, облако, несколько цен по видам топлива.

## Проверка

`node kit/tools/test_fuellog.js` (учёт, деление по дням, маршрут, Trip A, цена, источник расхода), старые тесты
стирания, предпросмотр всех вкладок и виджета (PNG), сборка, Node 8.17.

## 2.1.0 — fill-ups and the phone

- **Fill-ups** (`refuel.js`): the cluster's tank level (KombiIF, every 10 s), the median of the last 60 s (3 readings
  over 20 s at least) against the level before (`tankBase`, kept in `state.json`, following the level down). A rise of
  5 l or more seen again 30 s later is a fill-up `{id 'f'+ms, at, before, after, l, perL, cost, odo, kmSince, usedL,
  prevAt, prevOdo}`; for 10 min after, a higher level raises it. The money is an estimate; the phone sets the receipt.
- **Sync** (`sync.js`): every record has an id and `rv` (one write counter); each round sends what is newer than what
  the server took (at most 300), the car's "now" and the price, and takes the phone's deletes, receipts and price
  (unless the car set its own since). Through the YouTube service's relay (`/run/jap-ridetube-d/fuellog.sock`, RideTube
  service 0.6.1+), POST to `crmka.ecom-course.online/tools/car-parts/trips/api.php`.
- **Pages**: Fill-ups and Phone (the pair code, a QR of the page with it, the sync's state, Sync now / New code); the
  HMI bar's third button syncs on the Phone page. Settings: a *Phone & CRM* card.
- **The phone page** (`tools/car-parts/trips/` on the CRM): the car now, today / week / month, the price; Trips by
  day and month, Fill-ups (receipt, delete), Routes, Statistics by month; deletes with a 5 s undo.

## 2.1.1 — верное время (2026-12-18)

**Что было.** Системные часы головного устройства этой машины отстают от верного времени на 10 ч 26 мин 22 с, всегда
одинаково. Kit (`carclock.js`) считает их верным UTC и подбирает пояс по часам приборки: вышло «UTC+2:30». Часы и смена
суток в машине поэтому были почти правильными (сутки менялись на 3 мин 38 с раньше полуночи), а в CRM уходили времена на
10 ч 26 мин раньше настоящих, и поездки попадали не на тот день.

**Как стало.**
- `clock.js`: поправка берётся из ответа CRM на синхронизацию (`now`), местное время — из её таблицы переводов часов
  (`zone`, America/Los_Angeles). Хранится в `fuel/clock.json`, сверяется при каждой синхронизации.
- До первой синхронизации сутки идут по часам приборки, с точностью до секунды.
- Без интернета часы приборки — сторож: если системные часы вдруг перевели, поправка следует за ними.
- Старые записи один раз переносятся на верное время (`Ledger.adopt`), id остаются прежними: по ним их знают CRM и телефон.
- Поездка через полночь делится между днями: у неё есть часть каждого дня (`parts`), в списках показана и «After midnight».
- В запросе синхронизации `clock: { known, skew }`: при `known` CRM времена не двигает, иначе (2.1.0) сдвигает сама.
