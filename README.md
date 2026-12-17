# Flap Cleaner

An app for the BMW iDrive 7 head unit (MGU) that keeps two fault codes of the engine unit (DME) out of its fault
memory:

| Code | Text |
|---|---|
| `13822A` | Lower radiator blind: Control deviation detected |
| `138204` | Lower radiator blind: Control deviation detected |

It reads the engine unit and clears **only these two codes**:

- when the app is opened, and with **Check & clear now**;
- every 5 minutes while the ignition is on (1, 2, 3, 5, 10, 15 or 30 in Settings);
- when the engine is switched off;
- 25 seconds after the engine starts.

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
2. `14 13 82 2A` / `14 13 82 04`: ClearDiagnosticInformation with the code itself, so the engine unit's other faults
   stay. Refused for its conditions: once more in the extended session (never with the engine running), then to
   every unit at once (a unit without the code answers "out of range" and keeps its memory).
3. Read again. Only when the engine unit answered that it **cannot clear single codes** (`7F 14 31`), the setting
   **If the engine unit won't clear just these codes** decides: *Clear the engine unit's memory* (default,
   `14 FF FF FF` to that unit only), *Leave them*, or *Clear every unit* (as Fault Scanner's Clear all). That answer
   is remembered for 24 hours: meanwhile it goes straight to this choice.
4. A code back at once after a clear the unit took is **active**: the flap's motor or its linkage fails its test
   right now. The app says so and never answers it with a whole-memory clear (that would only wipe the unit's other
   faults); it clears the code again at the next check. A refusal for the conditions (`7F 14 22`) or no answer is
   shown as *Not cleared*.

Nothing is sent with the ignition off (but for the check right after the engine is switched off, and a press of
*Check & clear now*), with the car locked (the kit's sleep guard), nor while *Stop all* is on in any of the kit's
apps: every request is checked first, so a check under way ends where it is.

> **Note.** Clearing the engine unit's whole memory also resets its emission readiness monitors (as any full clear
> does). Before an emissions inspection, set *If the engine unit won't clear just these codes* to *Leave them* and
> drive a few days.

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
(нижние жалюзи радиатора, отклонение регулирования). Читает DME и стирает только эти два кода: при открытии
приложения, каждые 5 минут при включённом зажигании, когда глушите двигатель и через 25 секунд после запуска.
Запускается вместе с машиной само, есть виджет для главного экрана.

Установка: в MGU Store добавить источник `enjoyposterstore-gif/flap-cleaner`, выбрать **Releases**, установить
**Flap Cleaner**, на главном экране добавить виджет **Flap Cleaner**.

Если блок двигателя ответил, что не умеет стирать отдельный код, по умолчанию стирается вся память DME (только
этого блока). Если код возвращается сразу после стирания — неисправность активна (мотор/тяга заслонки), приложение
пишет «Back at once» и стирает его снова при следующей проверке, но всю память блока ради этого не трогает.
Это сбрасывает мониторы готовности (readiness) — перед проверкой выхлопа (smog check) в настройках выбрать
*Leave them* и поездить несколько дней.

## License

MIT, see [LICENSE](LICENSE).
