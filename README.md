# Fuel Log (formerly Flap Cleaner)

An app for the BMW iDrive 7 head unit (MGU): what the car's fuel costs, trip by trip and day by day, in an M-style
screen and a home-screen widget. In the background it still keeps the lower radiator blind faults `13822A` /
`138204` out of the engine unit's memory, as Flap Cleaner 1.x did (same app id: it updates in place).

## Fuel

| Counter | What it counts |
|---|---|
| **Trip A** | every mile since you pressed **Reset** (an **Undo** for a day after) |
| **Route** | from **Start** to **Stop** (a shift, an errand, a road trip): it goes on across the car switched off |
| **Trips** | every drive by itself, on its own: from the engine's start until it has been off and the car standing for 10 minutes |
| **Days** | each day in the calendar (a drive over midnight is split), the week, the month and the year |
| **Fill-ups** | found by themselves: the tank's level (the cluster's) 5 l (1.3 gal) or more above the level before, seen for 30 s (after the car was off too) |

Each shows miles, gallons, dollars and MPG (or km, litres, l/100 km in Settings). Money is the litres times the price
at that moment: a new price counts from then on, what was spent stays.

Pages: **Dashboard** (Trip A, the route, today / this week / this month, the MPG now, the tank and range, the price
with - / +), **Trips** (every trip grouped by day), **Calendar** (the month, each day's cost; a day opens its trips and
routes), **Stats** (week / month / year as bars, the average a day, the totals against the same days of the period
before), **Fill-ups** (the tank now, since the last fill-up, every fill-up: gallons, price, money, MPG tank to tank),
**Routes**, **Phone** (the code and QR for the phone, the sync's state), **Flaps**. The widget: Trip A, the route (or
the last one), today and this week.

A fill-up's money is an estimate (the gallons the gauge shows, about ±1 l, times the price in the app): set it from
the receipt on the phone. MPG tank to tank is the odometer since the fill-up before over the gallons put in (right
when the tank was filled up both times).

## Phone and CRM sync

Trips, routes, fill-ups and the car's "now" (Trip A, the route, the tank, the odometer) go to the owner's CRM page
`https://crmka.ecom-course.online/tools/car-parts/trips/` every 2 minutes while driving and right after a trip, a
fill-up, a route or a new price. The phone, paired once with the code (or the QR) on the **Phone** page, sees them
there and can delete a record (it goes in the car too, with its miles and money out of the day), set a fill-up from
the receipt and set the fuel price; the car takes those at its next sync.

Apps on the MGU have no internet of their own: the sync goes through the YouTube app's service (**RideTube service
0.6.1** or newer, MGU Store), which relays this app's requests to that one address only
(`/run/jap-ridetube-d/fuellog.sock`, this app's uid only). Without it the Phone page says so and the records wait
(nothing is lost). The car's only credential is a random key made on first run (`fuel/sync.json`).

Where the numbers come from:
- fuel: the engine unit's own fuel rate, read once a second while the engine runs (`22 5656` ml/s, else OBD `01 5E`,
  else `22 4521` kg/h, as Redline), and the car's fuel injection signal (learned against it) while the unit is busy;
- distance: the car's speed over time (the odometer's steps when there is no speed);
- odometer, tank and range: the cluster (KombiIF).

Set the price in **Settings > Fuel price** (to the cent) or with - / + on the Dashboard, or pick it in the list
*Fuel price per US gallon* (or on the phone). The book lives in the app's data folder (`fuel/`: `state.json`,
`days.json`, `trips/YYYY-MM.json`, `routes.json`, `refuels.json`, `sync.json`).

## Flaps (in the background)

It reads the engine unit and clears `13822A` / `138204`:

- right after the app starts, the engine starts or the ignition comes on: **every second until they are cleared**
  (at most 5 minutes of tries; can be switched off in Settings);
- then **every minute** while the ignition is on (1, 2, 3, 5, 10, 15 or 30 in Settings);
- when the engine is switched off;
- when the Flaps page is opened, and with **Check & clear now**.

Built on the app kit of [idrive7-apps](https://github.com/cauliflowermossgrape/idrive7-apps) (MIT): the fault
reading and clearing are those of its Fault Scanner (UDS over the head unit's own diagnostic transport, TASU), the
fuel figures those of Redline and Live Data, the background start and the widget those of Warm-Up and Live Data.

## Install

1. In the MGU Store, add the source `enjoyposterstore-gif/flap-cleaner`.
2. Pick **Releases**. Type only `owner/repo`.
3. Install (or update) **Fuel Log**.
4. Home screen: add the **Fuel Log** widget.

## How it clears

1. `19 02 FF` to the engine unit (address `0x12`): every stored fault. A code counts when its status says failed,
   pending, confirmed, failed since the last clear or warning lamp; "not tested yet" alone is no fault.
2. A ladder from the gentlest clear down, stopping at the first one the engine unit takes:
   1. `14 13 82 2A` / `14 13 82 04` to the engine unit: ClearDiagnosticInformation with the code itself, so its other
      faults stay (refused for its conditions with the engine not running: once more in the extended session);
   2. the same to every unit at once (a unit without the code answers "out of range" and keeps its memory);
   3. `14 FF FF FF` to the engine unit: its whole memory;
   4. `14 FF FF FF` to every unit at once: Fault Scanner's **Clear all**.

   The engine unit of the G20 this was written for answers steps 1-3 with `7F 14 22` ("conditions not correct") and
   takes only step 4, as the workshop tester sends it. The step that worked is remembered for 24 hours: meanwhile the
   ladder starts there. The setting **If the engine unit won't clear just these codes** sets how far down it may go:
   *Its memory, else every unit's* (default, all four), *Only the engine unit's memory* (1-3) or *Leave them* (1-2).
3. Read again. A code back at once after a clear the unit took is **active**: the flap's motor or its linkage fails
   its test right now. The app says so (*Back at once*) and clears it again at the next check.

Nothing is sent with the ignition off (but for the check right after the engine is switched off, and a press of
*Check & clear now*), with the car locked (the kit's sleep guard), nor while *Stop all* is on in any of the kit's
apps: every request is checked first, so a check under way ends where it is.

> **Note.** A whole-memory clear (steps 3 and 4) also wipes the other faults of the units it reaches (step 4: every
> unit's) and resets the engine unit's emission readiness monitors, as any full clear does. Before an emissions
> inspection, set *If the engine unit won't clear just these codes* to *Leave them* and drive a few days.

The Flaps page lists the last 40 checks; the app keeps them in its data folder (`flapclean.json`).

## Build and test

```sh
python3 kit/tools/build.py --store ep_flapclean      # dist/ep_flapclean@<ver>.tgz, without BMW's oap-sdk
node kit/tools/test_flapclean.js                     # made-up control units and the timer (Node 8 too)
node kit/tools/test_fuellog.js                       # the fuel book, the fuel figure, the pages (Node 8 too)
node kit/tools/preview.js dist/ep_flapclean out wait=2 render BTN_TAB render   # the pages and the widget as PNGs
python3 tools/make_catalog.py                        # dist/release/: upload to the release tagged "catalog"
```

---

## По-русски

**Fuel Log** — учёт бензина и денег для BMW iDrive 7 (MGU) в стиле M. Счётчики: **Trip A** (до кнопки Reset, отмена
в течение суток), **Route** (от Start до Stop, переживает выключение машины), **поездки** (каждая отдельно,
заканчивается после 10 минут с заглушенным двигателем) и **дни** (календарь, неделя, месяц, год). Везде мили,
галлоны, доллары и MPG (в настройках можно км, литры, л/100 км). Цена бензина: Settings > Fuel price (до цента),
кнопки - / + на дашборде или список *Fuel price per US gallon*; новая цена считается с этого момента, потраченное не
пересчитывается. Вкладки: Dashboard, Trips, Calendar (день открывается касанием), Stats, Routes, Flaps. Виджет:
Trip A, маршрут, сегодня и неделя. Расход берётся из блока двигателя (раз в секунду, пока двигатель работает),
расстояние из скорости машины.

**Заправки** (вкладка Fill-ups) приложение находит само: уровень в баке стал выше прежнего на 5 л (1,3 галлона) и
больше — записывает дату, сколько залито, сумму (оценка: литры по датчику × цена в приложении) и MPG от бака до бака.

**Телефон** (вкладка Phone): всё синхронизируется со страницей `crmka.ecom-course.online/tools/car-parts/trips` —
привязка кодом или QR с этой вкладки. С телефона можно смотреть поездки, заправки, маршруты и статистику, удалять
записи (удаляются и в машине), вносить заправку по чеку и менять цену. Интернет — через службу YouTube из MGU Store
(RideTube service 0.6.1 или новее): у приложений MGU своего интернета нет.

В фоне, как Flap Cleaner 1.x, держит память блока двигателя чистой от кодов **13822A** и **138204** (нижние жалюзи
радиатора): сразу после запуска пробует каждую секунду, пока не сотрёт (не дольше 5 минут), потом раз в минуту при
включённом зажигании, при выключении двигателя и при открытии вкладки Flaps.

Установка/обновление: в MGU Store источник `enjoyposterstore-gif/flap-cleaner` → **Releases** → **Fuel Log**
(обновляется поверх Flap Cleaner), на главном экране виджет **Fuel Log**.

Как стирает: сначала только эти два кода (адресно блоку двигателя, потом общим запросом всем блокам), затем всю
память блока двигателя, и последним шагом общий запрос «стереть всё» всем блокам, как кнопка Clear all в Fault
Scanner. Блок двигателя G20 первые три шага отклоняет («conditions not correct») и принимает только последний.
Сработавший шаг запоминается на сутки. Полное стирание убирает и остальные ошибки и сбрасывает мониторы готовности
(readiness): перед проверкой выхлопа (smog check) в настройках выбрать *Leave them* и поездить несколько дней.

## License

MIT, see [LICENSE](LICENSE).
