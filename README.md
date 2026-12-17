# Flap Cleaner

An app for the BMW iDrive 7 head unit (MGU) that keeps two fault codes of the engine unit (DME) out of its fault
memory:

| Code | Text |
|---|---|
| `13822A` | Lower radiator blind: Control deviation detected |
| `138204` | Lower radiator blind: Control deviation detected |

It reads the engine unit and clears them:

- right after the app starts, the engine starts or the ignition comes on: **every second until they are cleared**
  (at most 5 minutes of tries; can be switched off in Settings);
- then **every minute** while the ignition is on (1, 2, 3, 5, 10, 15 or 30 in Settings);
- when the engine is switched off;
- when the app is opened, and with **Check & clear now**.

It starts with the car by itself (an autostart app: the checks run without its screen) and has a **home-screen
widget**: the two codes' state, the next check and how many were cleared today. A tap on the widget opens the app.

Built on the app kit of [idrive7-apps](https://github.com/cauliflowermossgrape/idrive7-apps) (MIT): the fault
reading and clearing are those of its Fault Scanner (UDS over the head unit's own diagnostic transport, TASU), the
background start and the widget those of its Warm-Up and Live Data.

## Install

1. In the MGU Store, add the source `enjoyposterstore-gif/flap-cleaner`.
2. Pick **Releases**. Type only `owner/repo`.
3. Install **Flap Cleaner**.
4. Home screen: add the **Flap Cleaner** widget.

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

The page lists the last 40 checks; the app keeps them in its data folder (`flapclean.json`).

## Build and test

```sh
python3 kit/tools/build.py --store ep_flapclean      # dist/ep_flapclean@<ver>.tgz, without BMW's oap-sdk
node kit/tools/test_flapclean.js                     # made-up control units and the timer (Node 8 too)
node kit/tools/preview.js dist/ep_flapclean out wait=2 render   # the page and the widget as PNGs
python3 tools/make_catalog.py                        # dist/release/: upload to the release tagged "catalog"
```

---

## По-русски

Приложение для BMW iDrive 7 (MGU): держит память ошибок блока двигателя чистой от кодов **13822A** и **138204**
(нижние жалюзи радиатора, отклонение регулирования). Сразу после запуска приложения, двигателя или зажигания пробует
стереть их каждую секунду, пока не сотрёт (не дольше 5 минут), потом проверяет раз в минуту при включённом зажигании,
когда глушите двигатель и при открытии приложения. Запускается вместе с машиной само, есть виджет для главного экрана.

Установка: в MGU Store добавить источник `enjoyposterstore-gif/flap-cleaner`, выбрать **Releases**, установить
**Flap Cleaner**, на главном экране добавить виджет **Flap Cleaner**.

Как стирает: сначала только эти два кода (адресно блоку двигателя, потом общим запросом всем блокам), затем всю
память блока двигателя, и последним шагом общий запрос «стереть всё» всем блокам, как кнопка Clear all в Fault
Scanner. Блок двигателя G20 первые три шага отклоняет («conditions not correct») и принимает только последний.
Сработавший шаг запоминается на сутки. Полное стирание убирает и остальные ошибки и сбрасывает мониторы готовности
(readiness): перед проверкой выхлопа (smog check) в настройках выбрать *Leave them* и поездить несколько дней.

## License

MIT, see [LICENSE](LICENSE).
