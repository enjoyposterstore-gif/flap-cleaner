'use strict';
/**
 * Fuel Log - what the car's fuel costs: every trip by itself, Trip A until you reset it, a Route from Start to Stop,
 * each day in a calendar, the week, the month and the year (ledger.js), from the engine unit's fuel figure and the
 * car's speed (fuel.js). The pages are pages.js; the home-screen widget shows Trip A, the route and today / this week.
 *
 * In the background, as Flap Cleaner did (cleaner.js), it keeps the lower radiator blind faults 13822A and 138204 out
 * of the engine unit's fault memory:
 *   - right after the app starts, the engine starts or the ignition comes on: a check a second after the last one
 *     ended, until the codes are gone or a clear was taken (at most 5 minutes with the ignition on);
 *   - then every N minutes (1 by default) while the ignition is on; when the engine is switched off; when the Flaps
 *     page is opened, and with "Check & clear now". Nothing goes out while the starter turns (the car's state 8).
 * Nothing is sent while the ignition is off, nor while Stop all is on (kit/runtime/panic.js).
 *
 * app.json "autostart": the platform starts the app with the car; background() runs with or without its screen.
 */
const path = require('path');
const mgu = require('./kit/mgu');
const { withAlpha, ScaledCanvas } = require('./kit/canvas');
const { Diag } = require('./kit/diag');
const { watchCondition, watchPower } = require('./kit/condition');
const { cardSheet } = require('./kit/sheet');
const { Cleaner } = require('./cleaner');
const { CarClock, parts, offsetMs } = require('./clock');
const { Ledger, dayKey, L_PER_GAL } = require('./ledger');
const { FuelSource } = require('./fuel');
const { RefuelWatch } = require('./refuel');
const { Sync } = require('./sync');
const { units, clock3 } = require('./units');
const { pages, M_BLUE, GO } = require('./pages');

const W = 1600, H = 520;
const TICK = 250;
const BURST_GAP = 1000;              // the start's tries: a second after the last one ended
const BURST_MAX = 5 * 60000;         // that long at most with the ignition on, then the timer's pace
const OPEN_GAP_MS = 60000;           // opened again within a minute of a check: no new one
const OFF_WINDOW_MS = 60000;         // the engine switched off: its check may send this long (the kit's own grace)
const SAMPLE_MS = 500;               // the fuel book's samples
const FUEL_POLL_MS = 1000;           // the engine unit's fuel figure, while the engine runs
const SPEED_HOLD_MS = 10000;         // a speed this old still counts (the car sends it when it changes)
const SYNC_TICK_MS = 5000;           // is a sync round due (sync.js keeps its own pace)

/* the car's own values (no request to any unit): engine, fuel injection counter, speed, odometer / tank / range */
const CDS = 'de.bmw.infotainment.vehicle.CDS', CDS2 = 'de.bmw.infotainment.vehicle.CDS2', V2 = 'de.bmw.infotainment.vehicle.Vehicle2';
const KOMBI = 'de.bmw.infotainment.KombiIF';
const ENGINE = { MOTOR_AUS: 'off', MOTOR_STARTET: 'starting', MOTOR_LAEUFT: 'running', 0: 'off', 1: 'starting', 2: 'running' };
const numOf = (x) => (typeof x === 'number' ? x : typeof x === 'string' && /^-?\d+(\.\d+)?$/.test(x) ? Number(x) : null);

/* With or without the screen (autostart): the fuel book, the fault cleaner's timer. */
async function background(bg) {
    const { settings, signals, log } = bg;
    // (bg.timing: the tests' shorter delays)
    const T = bg.timing || {};
    const TICK_MS = T.tick || TICK, GAP_MS = T.burstGap || BURST_GAP, BURST_MS = T.burstMax || BURST_MAX;
    let diagReady = null;
    const getDiag = () => diagReady || (diagReady = new Diag(signals, log).init());
    let bgSync = null;
    const car = { cond: undefined, power: undefined, offAt: 0 };
    const interval = () => (Number(settings.get('interval')) || 1) * 60000;
    // the start's tries, every second until cleared: armed when the app starts, the engine starts, the ignition comes on
    const burst = { on: settings.get('burst') !== false, why: 'app started', spent: 0, tick: 0 };
    const arm = (why) => {
        if (settings.get('burst') === false) return;
        burst.on = true; burst.why = why; burst.spent = 0;
    };
    const auto = () => settings.get('auto') !== false;
    // the ignition on: the car's state 7 and up; a car that sends no state: the head unit's screen on for someone
    const ignition = () => (car.cond !== undefined ? car.cond >= 7 : car.power === true);
    /**
     * May a check send now: a press of the button always (the kit's own sleep guard still holds); the engine-off check
     * for a minute after the engine went off; every other one with the ignition on (a car that has said nothing of
     * itself yet: unless the head unit is off). Asked before every request (cleaner.js _guard).
     */
    const canSend = (reason) => {
        if (reason === 'button') return true;
        if (reason === 'engine off' || reason === 'head unit off') return Date.now() - car.offAt < OFF_WINDOW_MS;
        return car.cond !== undefined ? car.cond >= 7 : car.power !== false;
    };
    const cleaner = new Cleaner({ getDiag, settings, log, dataDir: bg.dataDir, settleMs: bg.timing && bg.timing.settle, canSend,
        engineRunning: () => car.cond !== undefined && car.cond >= 8 && car.cond !== 12 });
    const running = (n) => n !== undefined && n >= 8 && n !== 12;
    // a check that found nothing, or whose clear every unit holding the codes took, ends the start's tries
    cleaner.on('record', (rec) => {
        if (!burst.on) return;
        const done = rec.result === 'clean' || (rec.codes && Object.keys(rec.codes).every((c) => rec.codes[c] !== 'refused'));
        if (done) { burst.on = false; log.info('flapclean: the start\'s tries done (' + rec.result + '): every ' + settings.get('interval') + ' min from now'); }
    });
    const engineOff = (why) => {
        car.offAt = Date.now();
        // the trip's last figures to the phone while the head unit still runs
        if (bgSync) bgSync.kick(3000);
        if (auto() && settings.get('whenOff') !== false) cleaner.run(why);
    };
    watchCondition(signals, log, (n) => {
        const was = car.cond;
        car.cond = n;
        log.info('flapclean: the car\'s state ' + was + ' -> ' + n);
        if (running(was) && !running(n)) engineOff('engine off');
        else if (!running(was) && running(n)) arm('engine started');
        else if (!(was >= 7) && n >= 7) arm('ignition on');
        cleaner.emit('change');
    });
    watchPower(signals, log, (on) => {
        const was = car.power;
        car.power = on;
        // a car that sends no state of its own: the head unit going off stands for the engine switched off
        if (car.cond === undefined && was === true && on === false) engineOff('head unit off');
        cleaner.emit('change');
    });
    const timer = setInterval(() => {
        const now = Date.now(), dt = burst.tick ? now - burst.tick : 0;
        burst.tick = now;
        if (!auto() || !ignition() || cleaner.stopped) return;
        if (burst.on && (burst.spent += dt) > BURST_MS) {
            burst.on = false;
            log.info('flapclean: not cleared in ' + Math.round(BURST_MS / 1000) + ' s of tries: every ' + settings.get('interval') + ' min from now');
        }
        // (not while the starter turns, nor over a fuel figure being read: the link turns a second request away)
        if (cleaner.busy || car.cond === 8 || fuel.busy) return;
        if (burst.on) {
            if (now - cleaner.lastEndAt >= GAP_MS) cleaner.run(burst.why);
            return;
        }
        if (now - cleaner.lastRunAt >= interval()) cleaner.run(cleaner.lastRunAt ? 'every ' + settings.get('interval') + ' min' : 'car on');
    }, TICK_MS);
    // (not unref'd: the timer alone keeps the app up; an app that ends by itself counts on the car as a crash)
    void timer;
    if (typeof bg.onPanic === 'function') bg.onPanic((on) => { cleaner.stopped = on; cleaner.emit('change'); });
    /** When the next check is due (ms), or null with a word why not; burst: the start's every-second tries. */
    const next = () => {
        if (!auto()) return { at: null, why: 'Automatic checks are off' };
        if (!ignition()) return { at: null, why: car.cond === undefined && car.power === undefined ? 'Waiting for the car' : 'Ignition off: no checks' };
        if (burst.on) return { at: Math.max(Date.now(), (cleaner.lastEndAt || 0) + GAP_MS), burst: true };
        return { at: Math.max(Date.now(), (cleaner.lastRunAt || 0) + interval()) };
    };

    /* ---------- the fuel book ---------- */
    const fuelDir = ensureDir(path.join(bg.dataDir, 'fuel'));
    // the true time and the local days (clock.js): everything in the book; the fault cleaner and the speed keep the head
    // unit's own clock, they only count seconds
    const clock = new CarClock({ dir: fuelDir, log, sys: bg.sys });
    const ledger = new Ledger({ dir: fuelDir, log, now: () => clock.now() });
    // (known already and the book not moved yet: the app was stopped in between)
    if (clock.known) ledger.adopt(clock.s.first ? clock.s.first.skew : clock.skew, clock.s.first ? clock.s.first.shift : 0);
    const fuel = new FuelSource({ getDiag, log, k: ledger.flowK });
    fuel.onK = (k) => { ledger.flowK = k; ledger.dirty = true; };
    /* ---------- the CRM and the phone (sync.js, through the YouTube service's internet) ---------- */
    const r1 = (x, d) => (typeof x === 'number' && isFinite(x) ? Math.round(x * Math.pow(10, d || 0)) / Math.pow(10, d || 0) : null);
    const sums = (a) => ({ km: r1(a.km, 2), l: r1(a.l, 3), cost: r1(a.cost, 2), driveMs: a.driveMs | 0, idleMs: a.idleMs | 0 });
    const tripNow = (c) => {
        const o = Object.assign({ start: c.start }, sums(c)), ks = Object.keys(c.parts || {});
        if (ks.length > 1) { o.parts = {}; ks.forEach((k) => { o.parts[k] = sums(c.parts[k]); }); }
        return o;
    };
    /** what the phone shows as "in the car now" (and its units) */
    const snapshot = () => {
        const now = clock.now(), a = ledger.tripA, rt = ledger.route;
        return {
            at: now, app: bg.spec && bg.spec.version, tz: -Math.round(offsetMs(now) / 60000),
            units: { dist: settings.get('distUnit') || 'mi', vol: settings.get('volUnit') || 'gal', clock: settings.get('clock') || '12', weekStart: settings.get('weekStart') || 'sun' },
            engine: engineOn() === true, speed: r1(speedNow(Date.now()), 1),
            tripA: Object.assign({ since: a.since }, sums(a)),
            route: rt.on ? Object.assign({ on: true, start: rt.start }, sums(rt)) : { on: false },
            trip: ledger.cur ? tripNow(ledger.cur) : null,
            today: sums(ledger.day(dayKey(now))), fill: sums(ledger.fill),
            tank: ledger.tank, range: ledger.range, odo: ledger.odo, perL: r1(ledger.perL, 6),
        };
    };
    const sync = new Sync({ ledger, clock, dir: fuelDir, log, version: bg.spec && bg.spec.version, state: snapshot,
        onPrice: (perL) => {
            log.info('fuel log: price $' + (perL * L_PER_GAL).toFixed(2) + '/gal from the phone');
            // the settings' list then says the price is the one set elsewhere
            if (Number(settings.get('gasPrice')) > 0 && settings.set) settings.set('gasPrice', 0, 'app');
        } });
    bgSync = sync;
    const refuel = new RefuelWatch({ ledger, log, onRefuel: (rec, isNew) => sync.kick(isNew ? 5000 : 60000) });
    clock.onStep = (s) => {
        if (s.first) ledger.adopt(s.skew, s.shift);
        else { ledger.clockStep(s.delta); sync.kick(); }
        refuel.restart();
        cleaner.emit('change');
    };
    // (snapshot: engineOn / speedNow below, asked only once the rounds run)
    setInterval(() => { Promise.resolve(sync.tick(engineOn() === true)).catch(() => {}); }, (bg.timing && bg.timing.sync) || SYNC_TICK_MS);

    // the price picked in the HMI's settings (a list in $0.10 steps, where the kit doesn't draw the page's - / +)
    if (settings.onChange) settings.onChange((k, v) => {
        if (k !== 'gasPrice' || !(Number(v) > 0)) return;
        ledger.setPrice(Number(v) / L_PER_GAL);
        log.info('fuel log: price $' + Number(v).toFixed(2) + '/gal from the settings');
        sync.kick(20000);
    });
    const live = { speed: null, speedAt: 0, engine: null, on: undefined, lph: null, src: '', econ: null, odo: null, tank: null, range: null, seen: {} };
    const seen = (what, v) => { if (!live.seen[what]) { live.seen[what] = true; log.info('fuel log: first ' + what + ': ' + JSON.stringify(v).slice(0, 300)); } };
    const watchIt = (iface, handlers, opts) => Promise.resolve().then(() => signals.watch(iface, '1', handlers, log, opts))
        .catch((e) => { log.warn('fuel log: ' + iface + ': ' + (e && e.message || e)); return null; });
    watchIt(CDS, { statusEngineStatus: (v) => {
        seen('engine status', v);
        const e = v && ENGINE[v.statusEngineRunDrive];
        if (e) live.engine = e;
    } });
    watchIt(CDS2, { statusInjectionVolume: (v) => { if (v) { seen('injection', v); fuel.injection(v.injectionVolumeFuelEngine, Date.now()); } } });
    watchIt(V2, { statusCarSpeed2: (v) => {
        const raw = numOf(v && v.speedVehicleCentreOfGravity);
        if (raw === null || raw >= 65535) return;
        seen('speed', v);
        live.speed = raw * 0.015625; live.speedAt = Date.now();
    } });
    watchIt(KOMBI, { statusShowTimeDate: (v) => { if (v) { seen('clock', v); clock.kombi(v); } }, statusRangeTankStatus: (v) => {
        if (!v) return;
        seen('tank / odometer', v);
        const odo = numOf(v.mileageKilometre), tank = numOf(v.fluidLevelFuelTank), range = numOf(v.range);
        if (odo !== null && odo > 0 && odo < 16777215) live.odo = odo;
        if (tank !== null && tank < 255) live.tank = tank;
        if (range !== null && range < 4095) live.range = range;
        // a fill-up: the level risen against the one before (refuel.js)
        if (tank !== null) refuel.feed(clock.now(), tank, live.odo);
    } }, { pollMs: 10000 });
    /** the engine: its own status, else the car's state (8 starting, 10 driving); undefined: not known */
    const engineOn = () => {
        if (live.engine) return live.engine !== 'off';
        if (car.cond !== undefined) return car.cond === 8 || car.cond === 10;
        return undefined;
    };
    /** the speed now: the last one sent, for SPEED_HOLD_MS (standing still: as long as it lasts) */
    const speedNow = (now) => {
        if (live.speed === null) return null;
        if (now - live.speedAt <= SPEED_HOLD_MS || live.speed === 0) return live.speed;
        return null;
    };
    const sample = () => {
        const now = Date.now(), on = engineOn(), f = fuel.lph(on), v = speedNow(now);
        live.on = on; live.lph = f.lph; live.src = f.src;
        // the economy now, smoothed over about 3 s (MPG or l/100 km), only while moving
        if (v > 3 && f.lph !== null) {
            const U = units(settings.get.bind(settings)), e = U.econN(v, f.lph) === null ? (U.econU === 'MPG' ? 99 : 0) : U.econN(v, f.lph);
            live.econ = live.econ === null ? e : live.econ + (e - live.econ) * 0.18;
        } else live.econ = null;
        const r = ledger.feed(clock.now(), { speed: v, lph: f.lph, on: !!on, odo: live.odo, tank: live.tank, range: live.range });
        if (r.started) log.info('fuel log: a trip started' + (live.odo !== null ? ' at ' + live.odo + ' km' : '') + ', fuel from ' + (f.src || 'nothing yet'));
        if (r.ended) { log.info('fuel log: a trip ended: ' + r.ended.km.toFixed(1) + ' km, ' + r.ended.l.toFixed(2) + ' l, ' + r.ended.cost.toFixed(2) + ' $'); sync.kick(); }
        ledger.save(false);
    };
    let sampleErrs = 0;
    setInterval(() => { try { sample(); } catch (e) { if (sampleErrs++ % 600 === 0) log.warn('fuel log (' + sampleErrs + 'x): ' + (e && e.stack || e)); } }, (bg.timing && bg.timing.sample) || SAMPLE_MS);
    // the engine unit's fuel figure, once a second while the engine runs (not while the starter turns, a clear is under
    // way, nor with Stop all)
    setInterval(() => {
        if (engineOn() !== true || !ignition() || car.cond === 8 || live.engine === 'starting' || cleaner.busy || cleaner.stopped) return;
        fuel.poll().catch(() => {});
    }, (bg.timing && bg.timing.fuelPoll) || FUEL_POLL_MS);
    // the head unit going to sleep ends the app: what was counted is kept
    process.on('exit', () => { try { ledger.save(true); } catch (e) { /* nothing more to do */ } });
    log.info('fuel log: running in the background; flaps every ' + settings.get('interval') + ' min' + (burst.on ? ', every second until cleared first' : '') + (auto() ? '' : ' (automatic checks off)'));
    return { cleaner, car, ignition, next, burst, ledger, fuel, live, engineOn, sync, refuel, clock };
}
function ensureDir(d) { try { require('fs').mkdirSync(d); } catch (e) { /* there already */ } return d; }

mgu.run({
    background,
    async start(ctx) {
        const { ui, settings, log } = ctx;
        const bgd = ctx.background || await background(ctx);
        const { cleaner, ledger, live, sync, clock } = bgd;
        const U = units(settings.get.bind(settings));
        let version = 0, loop = null;
        const changed = () => { version++; if (loop) loop.kick(); };
        cleaner.on('change', changed);
        sync.onChange = changed;
        settings.onChange(() => changed());

        /* ---------- what the page shows ---------- */
        const now0 = parts(clock.now());
        const st = { tab: 0, calMonth: { y: now0.y, m: now0.m }, calDay: dayKey(clock.now()), today: dayKey(clock.now()), statsKind: 'week', statsBack: 0, scroll: {}, scrollKey: null };
        const priceStep = (d) => {
            const p = Math.max(0.01, Math.round((U.perUnit(ledger.perL) + d) * 100) / 100);
            ledger.setPrice(U.fromUnit(p));
            // the settings' list then says the price is the one set here
            if (Number(settings.get('gasPrice')) > 0) settings.set('gasPrice', 0, 'app');
            sync.kick(20000);
            changed();
        };
        const act = {
            resetA: () => { ledger.resetTripA(); log.info('fuel log: Trip A reset'); changed(); },
            undoA: () => { ledger.undoResetTripA(); changed(); },
            route: () => {
                if (ledger.route.on) { const r = ledger.routeStop(); log.info('fuel log: route stopped: ' + (r ? r.km.toFixed(1) + ' km, $' + r.cost.toFixed(2) : '')); }
                else { ledger.routeStart(); log.info('fuel log: route started'); }
                sync.kick();
                changed();
            },
            price: priceStep,
            month: (d) => { const m = st.calMonth.m + d; st.calMonth = { y: st.calMonth.y + Math.floor(m / 12), m: ((m % 12) + 12) % 12 }; st.scroll.day = { y: 0, max: 0 }; changed(); },
            today: () => { const d = parts(clock.now()); st.calMonth = { y: d.y, m: d.m }; st.calDay = dayKey(clock.now()); changed(); },
            pickDay: (k) => { st.calDay = k; st.scroll.day = { y: 0, max: 0 }; changed(); },
            stats: (k) => { st.statsKind = k; st.statsBack = 0; changed(); },
            statsBack: (d) => { st.statsBack = Math.max(0, st.statsBack + d); changed(); },
            flapsNow: () => { cleaner.run('button'); changed(); },
            flapsAuto: () => { settings.set('auto', settings.get('auto') === false, 'app'); changed(); },
            syncNow: () => { sync.kick(0); Promise.resolve(sync.tick(bgd.engineOn() === true)).catch(() => {}); changed(); },
            newPair: () => { sync.newPair(); log.info('fuel log: a new code for the phone'); changed(); },
        };
        const P = pages({ ledger, live, cleaner, settings, act, st, U, next: bgd.next, sync, clock });
        const TAB = (name) => P.TABS.indexOf(name);

        // the HMI bar's buttons (where the HMI draws the bar): the next page, the route, the flaps
        ui.onClick('BTN_TAB', () => { st.tab = (st.tab + 1) % P.TABS.length; changed(); });
        ui.onClick('BTN_ROUTE', () => act.route());
        // (on the Phone page the bar's third button syncs)
        ui.onClick('BTN_RUN', () => (st.tab === TAB('Phone') ? act.syncNow() : act.flapsNow()));
        let labels = '';
        const routeLabel = () => {
            const r = ledger.route.on ? 'Stop route' : 'Start route', f = st.tab === TAB('Phone') ? 'Sync now' : 'Clear flap faults now';
            if (labels === r + f) return;
            labels = r + f;
            Promise.resolve(ui.text('BTN_ROUTE', r)).catch(() => {});
            Promise.resolve(ui.text('BTN_RUN', f)).catch(() => {});
        };
        routeLabel();
        if (ctx.hideButton) { ctx.hideButton('BTN_TAB'); ctx.hideButton('BTN_ROUTE'); ctx.hideButton('BTN_RUN'); }
        if (ctx.onLayout) ctx.onLayout(changed);
        if (ctx.onTab) ctx.onTab((i) => {
            if (i === st.tab && i === TAB('Calendar')) act.today();          // Calendar again: back to today
            st.tab = i; changed();
            if (i === TAB('Flaps')) openedFlaps();
        });
        if (ctx.onScroll) ctx.onScroll((dy) => {
            const s = st.scrollKey && st.scroll[st.scrollKey];
            if (!s) return false;
            const y = Math.max(0, Math.min(s.max, s.y + dy)), moved = y !== s.y;
            s.y = y;
            if (moved) changed();
            return moved;
        });

        // the fuel price in Settings (where the kit draws them): a card with - / + in cents and dimes
        if (ctx.settingsRow) {
            ctx.settingsRow({
                label: 'Fuel price',
                value: () => U.price(ledger.perL) + U.priceU,
                open: () => cardSheet({
                    title: 'Fuel price',
                    heading: 'Fuel price',
                    subtitle: () => U.price(ledger.perL) + ' ' + U.priceU.slice(1) + '  ·  counts from now on, what was spent stays',
                    rows: () => [['Price', U.price(ledger.perL) + U.priceU], ['Trip A so far', U.money(ledger.tripA.cost)], ['Today', U.money(ledger.day(dayKey(clock.now())).cost)]],
                    actions: [
                        { label: '-0.10', run: () => priceStep(-0.10) }, { label: '-0.01', run: () => priceStep(-0.01) },
                        { label: '+0.01', run: () => priceStep(0.01) }, { label: '+0.10', run: () => priceStep(0.10), primary: true },
                    ],
                }),
            });
        }

        // the phone's code and the sync, in Settings too
        if (ctx.settingsRow) {
            const word = () => ({ ok: 'Synced', syncing: 'Syncing', waiting: 'Starting', offline: 'No internet', 'no-service': 'Needs the YouTube service', error: 'Server error' }[sync.status] || sync.status);
            ctx.settingsRow({
                label: 'Phone & CRM',
                value: () => sync.pairText + '  ·  ' + word(),
                open: () => cardSheet({
                    title: 'Phone & CRM',
                    heading: () => 'Phone code ' + sync.pairText,
                    subtitle: () => sync.pageUrl.replace(/^https:\/\//, '') + '  ·  ' + word(),
                    rows: () => [['Code', sync.pairText], ['Phones', String(sync.phones)], ['Waiting', String(sync.pending())]],
                    actions: [{ label: 'New code', run: () => act.newPair() }, { label: 'Sync now', run: () => act.syncNow(), primary: true }],
                }),
            });
        }

        /* ---------- drawing ---------- */
        let drawn = -1, lastSec = -1, lastLv = -1, glide = false;
        async function render(force) {
            const sec = Math.floor(Date.now() / 1000);
            // live numbers move with the fuel book and the clock; otherwise only changes are drawn
            if (!force && drawn === version && sec === lastSec && ledger.ver === lastLv && !glide && !cleaner.busy) return;
            drawn = version; lastSec = sec; lastLv = ledger.ver;
            // a new day: the calendar goes on to it when it stood on the day before
            const k = dayKey(clock.now());
            if (k !== st.today) { const was = st.today; st.today = k; if (st.calDay === was) { const d = parts(clock.now()); st.calDay = k; st.calMonth = { y: d.y, m: d.m }; } }
            const t = ctx.theme();
            const cv = ctx.canvas(W, H).clear(t.bg);
            glide = P.draw(cv, t);
            routeLabel();
            await ui.image('MAIN_GFX', cv);
        }
        loop = ctx.loop('MAIN', 2, () => render(false));

        // the Flaps page opened: a check at once (unless one ran within the last minute)
        function openedFlaps() {
            if (settings.get('onOpen') !== false && !cleaner.busy && Date.now() - cleaner.lastRunAt > OPEN_GAP_MS) setTimeout(() => cleaner.run('app opened'), 1500);
        }
        const shown = (on) => { if (on) { changed(); setTimeout(changed, 600); if (st.tab === TAB('Flaps')) openedFlaps(); } };
        ui.onVisible((name, on) => { if (name === 'MAIN') shown(on); });
        if (ui.onFocus) ui.onFocus((name, on) => { if (name === 'MAIN' && on) changed(); });
        if (ui.isVisible('MAIN')) shown(true);

        /* ---------- the home-screen widget ---------- */
        const WIDGET_FIT = { large: [0, 0, 0, 0], medium: [0.06, 0.04, 0.06, 0.02], small: [0.11, 0.09, 0.11, 0.05] };
        const wcan = {}, wtext = {};
        function widgetCells(inst) {
            const small = !inst.big, a = ledger.tripA, r = ledger.route, ws = settings.get('weekStart') === 'mon' ? 1 : 0, wk = ledger.period('week', 0, ws);
            const today = ledger.day(dayKey(clock.now())), week = ledger.sum(wk.from, wk.to), z = r.on ? r : r.last;
            const cells = {
                Title: [small ? 'Fuel Log' : '', 'Text'],
                TextRecordings: [small ? 'Trip A ' + U.dist(a.km) + ' ' + U.distU + ' · ' + U.money(a.cost) : '', 'Text'],
                TextCam: [small ? (r.on ? 'Route ' + U.dist(r.km) + ' ' + U.distU + ' · ' + U.money(r.cost) + ' · ' + clock3(clock.now() - r.start) : z ? 'Last route ' + U.money(z.cost) : 'Route ready') : '', 'Text'],
                ProgressbarVisible: [false, 'Bool'],
                TimeElapsed: [small ? 'Today ' + U.money(today.cost) : '', 'Text'],
                TimeRemaining: [small ? 'Week ' + U.money(week.cost) : '', 'Text'],
            };
            const prev = wtext[inst.spawnId] || (wtext[inst.spawnId] = {});
            Object.keys(cells).forEach((k) => {
                const val = JSON.stringify(cells[k][0]);
                if (prev[k] === val) return;
                prev[k] = val;
                ctx.widget.set(inst.spawnId, k, cells[k][0], cells[k][1]);
            });
        }
        function renderWidget(inst) {
            if (inst) widgetCells(inst);
            const sw0 = ctx.spec.startWidget || {};
            const [w, h] = sw0.size || [384, 256], key = w + 'x' + h;
            const cv = (wcan[key] = wcan[key] || new ScaledCanvas(w, h, sw0.scale || 1)).clear([0, 0, 0, 0]);
            const t = ctx.theme();
            const safe = sw0.safe || [0.09, 0.1], sf = safe.length === 4 ? safe : [safe[0], safe[1], safe[0], safe[1]];
            const f = WIDGET_FIT[settings.get('widgetFit')] || WIDGET_FIT.medium;
            const x0 = Math.round(w * (sf[0] + f[0])), x1 = w - Math.round(w * (sf[2] + f[2]));
            const y0 = Math.round(h * (sf[1] + f[1])), y1 = h - Math.round(h * (sf[3] + f[3])), iw = x1 - x0;
            // The HMI fades the picture towards its edges, the top most (a photo from the car: the top third nearly
            // black): the layout (314 x 152 at full size) sits low, below the fade, scaled into the room left.
            // No dim grey on it: labels white, the second line light grey, the cards lighter than the HMI's black.
            const BOX_W = 314, BOX_H = 152, yTop = Math.max(y0, Math.round(h * 0.27));
            const s = Math.min(1, iw / BOX_W, (y1 - yTop) / BOX_H), top = y1 - Math.round(BOX_H * s);
            const Y = (q) => top + q * s, F = (q) => q * s;
            const a = ledger.tripA, r = ledger.route, now = clock.now(), RED = t.sel || t.crit;
            const WHITE = '#ffffff', LBL = withAlpha('#ffffff', 0.92), SUB = '#ccd4df', BLUE = t.accent2 || M_BLUE;
            const ws = settings.get('weekStart') === 'mon' ? 1 : 0, wk = ledger.period('week', 0, ws);
            const card = (yy, name, z, hot, dimmed, extra) => {
                cv.roundRect(x0, Y(yy), iw, F(62), F(9), withAlpha('#ffffff', 0.13));
                cv.strokeRoundRect(x0, Y(yy), iw, F(62), F(9), Math.max(1, F(1)), withAlpha('#ffffff', 0.12));
                cv.roundRect(x0 + F(6), Y(yy + 9), F(4), F(44), F(2), hot ? RED : BLUE);
                const nw = cv.textWidth(name, F(13), { font: 'bold', spacing: F(1.2) });
                cv.text(name, x0 + F(17), Y(yy + 18), F(13), hot ? RED : LBL, { font: 'bold', spacing: F(1.2) });
                if (extra) cv.text(extra, x0 + F(17) + nw + F(8), Y(yy + 18), F(13), WHITE, { font: 'bold' });
                const c = dimmed ? withAlpha('#ffffff', 0.72) : WHITE;
                const d = U.dist(z.km), dw = cv.textWidth(d, F(30), { font: 'num' });
                cv.text(d, x0 + F(16), Y(yy + 52), F(30), c, { font: 'num' });
                cv.text(' ' + U.distU, x0 + F(16) + dw, Y(yy + 52), F(15), SUB, { font: 'bold' });
                // (the number font's big sizes hold no '$': a smaller one in front)
                const m = U.money(z.cost).replace(/^\$/, ''), mw = cv.textWidth(m, F(25), { font: 'num' });
                cv.text(m, x1 - F(10), Y(yy + 33), F(25), c, { font: 'num', align: 'right' });
                cv.text('$', x1 - F(12) - mw, Y(yy + 25), F(14), c, { font: 'bold', align: 'right' });
                cv.text(U.vol(z.l) + ' ' + U.volU + ' · ' + U.econ(z.km, z.l) + (U.econU === 'MPG' ? ' MPG' : ''), x1 - F(10), Y(yy + 53), F(13), SUB, { font: 'bold', align: 'right' });
            };
            card(0, 'TRIP A', a, false, false);
            const z = r.on ? r : r.last || { km: 0, l: 0, cost: 0 };
            card(68, r.on ? 'ROUTE' : r.last ? 'LAST ROUTE' : 'ROUTE · READY', z, r.on, !r.on, r.on ? clock3(now - r.start) : '');
            const today = ledger.day(dayKey(now)), week = ledger.sum(wk.from, wk.to);
            cv.text('Today ' + U.money(today.cost), x0 + F(4), Y(150), F(15), WHITE, { font: 'bold' });
            cv.text(U.price(ledger.perL) + U.priceU, (x0 + x1) / 2, Y(150), F(13), SUB, { font: 'bold', align: 'center' });
            cv.text('Week ' + U.money(week.cost), x1 - F(4), Y(150), F(15), WHITE, { font: 'bold', align: 'right' });
            return cv.canvas;
        }
        if (ctx.widget) {
            ctx.widget.loop(1, renderWidget);
            ctx.widget.onChange((why) => { if (why === 'resized' || why === 'placed') Object.keys(wtext).forEach((k) => delete wtext[k]); });
        }

        render(true).then(() => log.info('first frame done')).catch((e) => log.warn('first render: ' + e));
    },
});
