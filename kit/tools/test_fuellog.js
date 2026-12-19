'use strict';
// Fuel Log without a car: the fuel book (ledger.js) against made-up drives (trips, Trip A, routes, days over
// midnight, a new price, the odometer when the speed is missing, a restart), the fuel figure (fuel.js) against a
// made-up engine unit, the units (units.js), main.js's background counting from the car's signals, and every page
// drawn once. Node 8 too:
//   node kit/tools/test_fuellog.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const ROOT = path.resolve(__dirname, '..', '..');
const APP = path.join(ROOT, 'apps', 'ep_flapclean');

const load = Module._load;
let impl = null, FakeDiagClass = null;
Module._load = function (req, parent, isMain) {
    if (req === './kit/mgu') return { run: (i) => { impl = i; } };
    if (req === './kit/diag' && FakeDiagClass && parent && /main\.js$/.test(parent.filename)) {
        const real = load.call(this, path.join(ROOT, 'kit', 'runtime', 'diag'), parent, isMain);
        return Object.assign({}, real, { Diag: FakeDiagClass });
    }
    if (req.startsWith('./kit/')) return load.call(this, path.join(ROOT, 'kit', 'runtime', req.slice(6)), parent, isMain);
    return load.call(this, req, parent, isMain);
};
const { Ledger, dayKey, END_MS, PRICE_PER_L, L_PER_GAL } = require(path.join(APP, 'ledger.js'));
const { FuelSource, Flow } = require(path.join(APP, 'fuel.js'));
const monthKeyOf = (t) => new Date(t - 8 * 3600000 + 37582000).toISOString().slice(0, 7);
const { units, dur, clock3, hm } = require(path.join(APP, 'units.js'));

let checks = 0, fails = 0;
const ok = (c, m) => { checks++; if (!c) { fails++; console.log('FAIL ' + m); } };
const near = (a, b, tol) => Math.abs(a - b) <= (tol || 1e-6);
const quiet = { info() {}, warn() {}, error() {} };
const LOG = process.env.VERBOSE ? { info: console.log, warn: console.log, error: console.log } : quiet;
const SYNC_WAIT = 100;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fuellog-'));
const readJ = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

/** a ledger on a clock of our own */
function book(dir, t0) {
    const clock = { t: t0 };
    const L = new Ledger({ dir, now: () => clock.t, log: LOG });
    return { L, clock };
}
/** drive: every 500 ms for ms, at kmh with lph and the engine on (or off) */
function drive(b, ms, kmh, lph, on, extra) {
    let r = { started: false, ended: null }, started = false, ended = null;
    for (let t = 0; t < ms; t += 500) {
        b.clock.t += 500;
        r = b.L.feed(b.clock.t, Object.assign({ speed: kmh, lph, on: on !== false }, extra || {}));
        if (r.started) started = true;
        if (r.ended) ended = r.ended;
    }
    return { started, ended };
}

(async () => {
    /* ---------- units ---------- */
    {
        const U = units(() => undefined);
        ok(U.distU === 'mi' && U.volU === 'gal' && U.econU === 'MPG' && U.priceU === '/gal', 'units: miles, gallons, MPG by default');
        ok(U.dist(16.09344) === '10.0' && U.vol(3.785411784) === '1.00', 'units: 16.09 km = 10.0 mi, 3.785 l = 1.00 gal');
        ok(near(U.econN(48.28032, 3.785411784), 30, 1e-9) && U.econ(48.28032, 3.785411784) === '30.0', 'units: 30 mi on 1 gal = 30 MPG');
        ok(U.money(1234.5) === '$1,234.50' && U.money(15000) === '$15,000' && U.money(0) === '$0.00', 'units: money with commas');
        ok(U.price(PRICE_PER_L) === '$4.50' && near(U.fromUnit(4.5), PRICE_PER_L), 'units: $4.50 a gallon round-trips');
        ok(U.econ(0, 0) === '--' && U.perDist(1, 0) === '--', 'units: no distance: dashes');
        const M = units((k) => ({ distUnit: 'km', volUnit: 'l' })[k]);
        ok(M.econU === 'l/100 km' && M.econ(100, 7.5) === '7.5' && M.price(1.5) === '$1.500', 'units: metric: l/100 km, $/l');
        ok(dur(45000) === '45 s' && dur(2520000) === '42 min' && dur(3725000) === '1:02 h' && clock3(3733000) === '1:02:13', 'units: durations');
        const t = new Date(2026, 11, 17, 18, 2).getTime();
        ok(hm(t) === '6:02 PM' && hm(t, true) === '18:02' && hm(new Date(2026, 11, 17, 0, 5).getTime()) === '12:05 AM', 'units: 12- and 24-hour clock');
    }

    /* ---------- the fuel book ---------- */
    // A. a drive: 10 minutes at 60 km/h burning 6 l/h, then parked: one trip of 10 km and 1 l
    {
        const dir = tmp(), b = book(dir, new Date(2026, 11, 17, 8, 0).getTime());
        ok(near(b.L.perL, PRICE_PER_L) && b.L.tripA.km === 0, 'A: a new book: $4.50 a gallon, Trip A at 0');
        const r = drive(b, 10 * 60000, 60, 6);
        ok(r.started, 'A: a trip started');
        ok(near(b.L.tripA.km, 10, 0.01) && near(b.L.tripA.l, 1, 0.01), 'A: Trip A 10 km, 1 l (' + b.L.tripA.km.toFixed(3) + ', ' + b.L.tripA.l.toFixed(3) + ')');
        ok(near(b.L.tripA.cost, PRICE_PER_L, 0.01), 'A: cost = litres x price');
        ok(near(b.L.day('2026-12-17').km, 10, 0.01) && b.L.day('2026-12-17').n === 1, 'A: the day has it, 1 trip');
        ok(b.L.cur && near(b.L.cur.driveMs, 10 * 60000, 1000), 'A: the trip going on counts the driving time');
        ok(!b.L.route.on && b.L.route.km === 0, 'A: no route without Start');
        // parked with the engine off for 9 minutes: still the same trip (a stop for fuel)
        let p = drive(b, 9 * 60000, 0, 0, false);
        ok(!p.ended && b.L.cur, 'A: 9 minutes parked: the trip goes on');
        drive(b, 60000, 30, 3);                       // off again
        p = drive(b, 10 * 60000 + 2000, 0, 0, false);
        ok(p.ended && near(p.ended.km, 10.5, 0.02) && b.L.cur === null, 'A: over 10 minutes parked: the trip is kept (' + (p.ended && p.ended.km) + ' km)');
        const month = readJ(path.join(dir, 'trips', '2026-12.json'));
        ok(month.length === 1 && near(month[0].l, 1.05, 0.01) && month[0].vmax === 60, 'A: written to trips/2026-12.json with its top speed');
        ok(b.L.tripsOf('2026-12-17').length === 1 && b.L.recent(5).length === 1, 'A: the day\'s trips and the latest trips');
        ok(b.L.day('2026-12-17').n === 1, 'A: still one trip that day');
        // a restart: everything read back
        const b2 = book(dir, b.clock.t);
        ok(near(b2.L.tripA.km, b.L.tripA.km) && near(b2.L.days['2026-12-17'].cost, b.L.days['2026-12-17'].cost) && b2.L.tripsOf('2026-12-17').length === 1, 'A: read back after a restart');
    }
    // B. started and stopped without going anywhere: not a trip
    {
        const b = book(tmp(), new Date(2026, 11, 17, 9, 0).getTime());
        drive(b, 20000, 0, 0.8);
        const p = drive(b, END_MS + 2000, 0, 0, false);
        ok(p.ended === null && b.L.cur === null && b.L.day('2026-12-17').n === 0, 'B: 20 s idling is not kept as a trip');
    }
    // C. over midnight: each day gets its own part
    {
        const b = book(tmp(), new Date(2026, 11, 17, 23, 55).getTime());
        drive(b, 10 * 60000, 60, 6);
        const d1 = b.L.day('2026-12-17'), d2 = b.L.day('2026-12-18');
        ok(near(d1.km, 5, 0.02) && near(d2.km, 5, 0.02), 'C: 5 km on each side of midnight (' + d1.km.toFixed(2) + ' / ' + d2.km.toFixed(2) + ')');
        ok(d1.n === 1 && d2.n === 0, 'C: the trip counts on the day it started');
        const s = b.L.sum('2026-12-17', '2026-12-18');
        ok(near(s.km, 10, 0.02) && s.days === 2 && s.n === 1, 'C: the two days add up');
    }
    // D. Trip A: reset and undo; the route: start / stop, kept and read back
    {
        const dir = tmp(), b = book(dir, new Date(2026, 11, 17, 10, 0).getTime());
        drive(b, 6 * 60000, 100, 8);
        const a0 = b.L.tripA.km;
        b.L.resetTripA();
        ok(b.L.tripA.km === 0 && b.L.tripA.prev && near(b.L.tripA.prev.km, a0), 'D: Reset: Trip A at 0, the old one kept');
        drive(b, 60000, 60, 5);
        ok(b.L.undoResetTripA() && near(b.L.tripA.km, a0 + 1, 0.01) && !b.L.tripA.prev, 'D: Undo: what came since is added back');
        ok(!b.L.undoResetTripA(), 'D: nothing more to undo');
        ok(b.L.routeStart() && b.L.route.on && !b.L.routeStart(), 'D: Start; a second Start does nothing');
        drive(b, 3 * 60000, 80, 7);
        ok(near(b.L.route.km, 4, 0.01) && near(b.L.route.l, 0.35, 0.01), 'D: the route counts only since Start (' + b.L.route.km.toFixed(2) + ' km)');
        b.L.save(true);                               // (the app: every minute and when it ends)
        const b2 = book(dir, b.clock.t);
        ok(b2.L.route.on && near(b2.L.route.km, b.L.route.km), 'D: the route goes on across a restart');
        const rec = b2.L.routeStop();
        ok(rec && near(rec.km, 4, 0.01) && rec.end === b2.clock.t && !b2.L.route.on && b2.L.route.last === rec, 'D: Stop keeps the route as the last one');
        ok(b2.L.routeStop() === null, 'D: Stop again does nothing');
        const routes = readJ(path.join(dir, 'routes.json'));
        ok(routes.length === 1 && b2.L.routeList().length === 1 && b2.L.routesOf('2026-12-17').length === 1, 'D: routes.json and the day\'s routes');
        b2.L.routeStart();
        ok(b2.L.routeList()[0].live && b2.L.route.km === 0 && b2.L.route.last === rec, 'D: a new route starts at 0, the last one still shown');
    }
    // E. a new price counts from now on; presses in a row are one change
    {
        const b = book(tmp(), new Date(2026, 11, 17, 12, 0).getTime());
        drive(b, 6 * 60000, 60, 10);                  // 1 l at $4.50 a gallon
        const c0 = b.L.tripA.cost;
        b.L.setPrice(5 / L_PER_GAL);
        b.clock.t += 2000;
        b.L.setPrice(5.1 / L_PER_GAL);
        ok(b.L.prices.length === 1 && near(b.L.perL, 5.1 / L_PER_GAL, 1e-5), 'E: two presses in a row: one change');
        drive(b, 6 * 60000, 60, 10);
        ok(near(b.L.tripA.cost - c0, 5.1 / L_PER_GAL, 0.01) && near(c0, PRICE_PER_L, 0.01), 'E: the old litres keep the old price');
        b.L.setPrice(-1);
        ok(near(b.L.perL, 5.1 / L_PER_GAL, 1e-5), 'E: no price below zero');
    }
    // F. gaps, the odometer instead of the speed, no fuel figure
    {
        const b = book(tmp(), new Date(2026, 11, 17, 14, 0).getTime());
        drive(b, 60000, 60, 6);
        const km0 = b.L.tripA.km;
        b.clock.t += 60000;                           // the app held up for a minute: not counted
        b.L.feed(b.clock.t, { speed: 60, lph: 6, on: true });
        ok(near(b.L.tripA.km, km0), 'F: a gap over 5 s is not counted');
        // the speed missing: the odometer's steps
        let odo = 12000;
        for (let i = 0; i < 40; i++) {
            b.clock.t += 500;
            if (i % 10 === 0) odo++;
            b.L.feed(b.clock.t, { speed: null, lph: 6, on: true, odo });
        }
        ok(near(b.L.tripA.km - km0, 3, 1e-9), 'F: no speed: the odometer\'s steps count (' + (b.L.tripA.km - km0) + ' km)');
        const noFuel0 = b.L.cur.noFuelMs;
        drive(b, 10000, 50, null);
        ok(b.L.cur.noFuelMs - noFuel0 === 10000, 'F: no fuel figure: the time without one is kept with the trip');
        ok(b.L.odo === 12004 && b.L.cur.odo0 === 12001, 'F: the odometer kept');
    }
    // G. periods: weeks from Sunday or Monday, the month, the year
    {
        const b = book(tmp(), new Date(2026, 11, 17, 12, 0).getTime());      // a Thursday
        const w = b.L.period('week', 0, 0), wm = b.L.period('week', 0, 1), w1 = b.L.period('week', 1, 0);
        ok(w.from === '2026-12-13' && w.to === '2026-12-19' && w.days.length === 7, 'G: the week from Sunday (' + w.from + '..' + w.to + ')');
        ok(wm.from === '2026-12-14' && wm.to === '2026-12-20', 'G: the week from Monday');
        ok(w1.from === '2026-12-06' && w1.to === '2026-12-12', 'G: the week before');
        const m = b.L.period('month', 0), m1 = b.L.period('month', 12), y = b.L.period('year', 0);
        ok(m.from === '2026-12-01' && m.to === '2026-12-31' && m.days.length === 31, 'G: the month');
        ok(m1.from === '2025-12-01' && m1.to === '2025-12-31', 'G: the month a year back');
        ok(y.days.length === 365 && y.from === '2026-01-01' && y.to === '2026-12-31', 'G: the year');
        ok(b.L.period('month', 10).days.length === 28, 'G: February');
    }
    // H. a trip going on when the head unit went to sleep ends on the next start
    {
        const dir = tmp(), b = book(dir, new Date(2026, 11, 17, 7, 0).getTime());
        drive(b, 5 * 60000, 60, 6);
        b.L.save(true);
        const b2 = book(dir, b.clock.t + 3600000);
        ok(b2.L.cur && near(b2.L.cur.km, 5, 0.01), 'H: the trip going on is read back');
        const r = drive(b2, 1000, 0, 0.8);
        ok(r.ended && near(r.ended.km, 5, 0.01) && r.started, 'H: an hour later it is kept and a new one starts');
        ok(b2.L.day('2026-12-17').n === 2, 'H: two trips that day');
    }

    /* ---------- the fuel figure ---------- */
    {
        // an engine unit that answers 22 5656 (ml/s) or refuses it and answers OBD 01 5E
        const unit = { mode: '5656', raw: 1400, sent: [] };
        const diag = {
            p: {},
            async physical(addr, sid, data, timeout, accept) {
                unit.sent.push(addr.toString(16) + ' ' + sid.toString(16) + ' ' + data.map((x) => x.toString(16)).join(' '));
                let r = null;
                if (unit.mode === 'silent') return null;
                if (sid === 0x22 && data[0] === 0x56 && data[1] === 0x56) r = unit.mode === '5656' ? [0x62, 0x56, 0x56, unit.raw >> 8, unit.raw & 0xFF] : [0x7F, 0x22, 0x31];
                else if (sid === 0x01 && data[0] === 0x5E) r = unit.mode === '5E' ? [0x41, 0x5E, 0, 120] : [0x7F, 0x01, 0x12];
                else if (sid === 0x22) r = [0x7F, 0x22, 0x31];
                return r && (!accept || accept(r)) ? r : null;
            },
        };
        const clock = { t: 1000000 };
        const f = new FuelSource({ getDiag: async () => diag, log: LOG, now: () => clock.t });
        const v = await f.poll();
        ok(near(v, 1400 * 0.00119209 * 3.6, 1e-9) && f.src === '5656', 'fuel: 22 5656: ' + (v && v.toFixed(2)) + ' l/h');
        ok(f.lph(true).src === 'engine unit' && near(f.lph(true).lph, v), 'fuel: the engine unit\'s figure while fresh');
        ok(f.lph(false).lph === 0, 'fuel: the engine off: 0 (start-stop)');
        clock.t += 4000;
        ok(near(f.lph(true).lph, v), 'fuel: no newer figure and no fuel signal: the last one holds (the link busy clearing)');
        clock.t += 17000;
        ok(f.lph(true).lph === null, 'fuel: over 20 s old: not known');
        unit.mode = '5E';
        const v2 = await f.poll();
        ok(near(v2, 6, 1e-9) && f.src === 'OBD 5E', 'fuel: 5656 refused: OBD 01 5E (' + v2 + ' l/h)');
        unit.mode = 'silent';
        for (let i = 0; i < 5; i++) { clock.t += 1000; await f.poll(); }
        const n = unit.sent.length;
        clock.t += 1000; await f.poll();
        ok(unit.sent.length === n, 'fuel: 5 misses: left alone for a while');
        clock.t += 31000; unit.mode = '5656'; await f.poll();
        ok(unit.sent.length > n && f.dme.lph > 0, 'fuel: asked again after 30 s');
        // the fuel injection signal learned against the engine unit's figure, used while the unit is busy
        const g = new FuelSource({ getDiag: async () => diag, log: LOG, now: () => clock.t });
        let raw = 65000, learned = 0;
        g.onK = () => learned++;
        for (let i = 0; i < 60; i++) {
            for (let j = 0; j < 4; j++) { clock.t += 250; raw = (raw + 50) % 65536; g.injection(raw, clock.t); }
            await g.poll();
        }
        ok(g.k > 0 && learned >= 1 && near(g.k * 200, 1400 * 0.00119209 * 3.6, 0.01), 'fuel: the injection signal learned (k ' + g.k + ', wrapped past 65535)');
        unit.mode = 'silent';
        clock.t += 3500; g.injection((raw + 175) % 65536, clock.t - 2500);
        for (let j = 0; j < 8; j++) { clock.t += 250; raw = (raw + 50) % 65536; g.injection(raw, clock.t); }
        const s = g.lph(true);
        ok(s.src === 'fuel signal' && near(s.lph, 1400 * 0.00119209 * 3.6, 0.05), 'fuel: the unit silent: the fuel signal (' + JSON.stringify(s) + ')');
        const fl = new Flow(0.02);
        fl.feed('100', 0); fl.feed('300', 1000);
        ok(near(fl.lph(1000), 4), 'fuel: the counter as a string');
    }

    /* ---------- fill-ups from the tank's level (refuel.js) ---------- */
    {
        const { RefuelWatch, CONFIRM_MS } = require(path.join(APP, 'refuel.js'));
        const dir = tmp(), b = book(dir, new Date(2026, 11, 10, 8, 0, 0).getTime());
        b.L.setPrice(4 / L_PER_GAL);
        let seen = [];
        const w = new RefuelWatch({ ledger: b.L, log: LOG, onRefuel: (r, isNew) => seen.push([r.id, isNew]) });
        /** the cluster's level every 10 s for ms */
        const level = (lv, ms, odo, ww) => { for (let t = 0; t < ms; t += 10000) { b.clock.t += 10000; (ww || w).feed(b.clock.t, typeof lv === 'function' ? lv(t) : lv, odo); } };
        level(0, 30000);
        ok(!b.L.tankBase, 'refuel: a level of 0 (the cluster not ready) is no level');
        level(30, 30000, 1000);
        ok(b.L.tankBase && b.L.tankBase.level === 30, 'refuel: the level before, once 3 readings over 20 s (' + JSON.stringify(b.L.tankBase) + ')');
        drive(b, 20 * 60000, 60, 6);
        level(25, 70000, 1020);
        ok(b.L.tankBase.level === 25 && b.L.refuels.length === 0, 'refuel: fuel used: the level before follows it down');
        level((t) => (t === 20000 ? 40 : 25), 70000, 1020);
        ok(b.L.refuels.length === 0 && b.L.tankBase.level === 25, 'refuel: one high reading (sloshing) is no fill-up');
        level(26, 60000, 1020);
        ok(b.L.refuels.length === 0, 'refuel: a rise under 5 l is no fill-up');
        const kmBefore = b.L.fill.km;
        ok(kmBefore > 15, 'refuel: the distance since the last fill-up counted (' + kmBefore.toFixed(1) + ' km)');
        level(52, 30000, 1020);
        ok(b.L.refuels.length === 0, 'refuel: a rise not yet confirmed');
        level(52, CONFIRM_MS + 10000, 1020);
        const f = b.L.refuels[0];
        // (the level before stays 25: a rise of 1 l is no fill-up and the level before only follows the level down)
        ok(f && f.before === 25 && f.after === 52 && f.l === 27, 'refuel: a fill-up 25 -> 52 l (' + JSON.stringify(f && { b: f.before, a: f.after, l: f.l }) + ')');
        ok(f && near(f.cost, Math.round(27 * 4 / L_PER_GAL * 100) / 100, 0.001) && near(f.perL, 4 / L_PER_GAL, 1e-6), 'refuel: its money by the price set ($' + (f && f.cost) + ')');
        ok(f && f.odo === 1020 && near(f.kmSince, kmBefore, 0.1) && f.prevAt === null && /^f\d+$/.test(f.id) && f.rv > 0, 'refuel: odometer, distance since, the first one, id, rv');
        ok(b.L.fill.km === 0 && b.L.fill.l === 0, 'refuel: the count since the last fill-up starts again');
        ok(seen.length === 1 && seen[0][1] === true, 'refuel: told once as new');
        level(55, 60000, 1020);
        ok(b.L.refuels.length === 1 && b.L.refuels[0].after === 55 && b.L.refuels[0].l === 30 && near(b.L.refuels[0].cost, Math.round(30 * 4 / L_PER_GAL * 100) / 100, 0.001),
            'refuel: the level still rising within 10 min: the same fill-up grows (' + b.L.refuels[0].l + ' l)');
        ok(seen.length === 2 && seen[1][1] === false, 'refuel: told as grown');
        ok(fs.existsSync(path.join(dir, 'refuels.json')) && readJ(path.join(dir, 'refuels.json')).length === 1, 'refuel: refuels.json written');
        // a restart (the fill-up made with the car off): the level before kept
        b.clock.t += 15 * 60000;
        drive(b, 30 * 60000, 80, 7);
        level(46, 70000, 1060);
        b.L.save(true);
        const b2 = { L: new Ledger({ dir, now: () => b.clock.t, log: LOG }), clock: b.clock };
        ok(b2.L.tankBase && b2.L.tankBase.level === 46 && b2.L.refuels.length === 1 && b2.L.fill.km > 30, 'refuel: the level before, the fill-ups, the distance since kept over a restart');
        const w2 = new RefuelWatch({ ledger: b2.L, log: LOG });
        b.clock.t += 3600000;
        level(58, 120000, 1060, w2);
        const g = b2.L.refuels[1];
        ok(g && g.l === 12 && g.prevAt === b2.L.refuels[0].at && g.prevOdo === 1020 && g.kmSince > 30, 'refuel: after a restart a fill-up of 12 l, the one before named (' + JSON.stringify(g && { l: g.l, km: g.kmSince }) + ')');

        /* the phone's changes: a receipt, deletes */
        const r0 = b2.L.rev;
        const e = b2.L.editRefuel(g.id, { l: 45.425, cost: 54.6, perL: 54.6 / 45.425, paid: true });
        ok(e && e.l === 45.425 && e.cost === 54.6 && e.paid === true && e.rv === r0 + 1, 'ledger: a fill-up set from the receipt (and written again)');
        const pd = b2.L.pending(r0, 100);
        ok(pd.refuels.length === 1 && pd.refuels[0].id === g.id && pd.top === r0 + 1 && pd.trips.length === 0, 'ledger: only what was written since goes again');
        ok(b2.L.deleteRecord('refuel', b2.L.refuels[0].id) && b2.L.refuels.length === 1 && b2.L.deleteRecord('refuel', 'f1') === false, 'ledger: a fill-up deleted (and an unknown one is nothing)');
    }

    /* ---------- the phone deleting a trip; what goes to the CRM ---------- */
    {
        const dir = tmp(), b = book(dir, new Date(2026, 11, 11, 23, 40, 0).getTime());
        b.L.setPrice(4 / L_PER_GAL);
        drive(b, 40 * 60000, 60, 6);                      // over midnight
        const r1 = drive(b, END_MS + 60000, 0, 0, false);
        drive(b, 10 * 60000, 50, 5);
        drive(b, END_MS + 60000, 0, 0, false);
        b.L.routeStart(); drive(b, 5 * 60000, 40, 5); const rt = b.L.routeStop();
        b.L.save(true);
        const tr = r1.ended;
        ok(tr && tr.id === 't' + tr.start && tr.rv > 0, 'ledger: a trip has an id and rv');
        const d1 = dayKey(tr.start), d2 = dayKey(tr.end);
        ok(d1 !== d2, 'ledger: the trip ran over midnight');
        const before1 = Object.assign({}, b.L.day(d1)), before2 = Object.assign({}, b.L.day(d2));
        const all = b.L.pending(-1, 1000);
        ok(all.trips.length === 2 && all.routes.length === 1 && all.routes[0].id === rt.id && all.top === b.L.rev && !all.more, 'ledger: everything pending at first (' + all.trips.length + ' trips)');
        const two = b.L.pending(-1, 2);
        ok(two.trips.length + two.routes.length === 2 && two.more && two.top < b.L.rev, 'ledger: pending in batches, oldest write first');
        ok(b.L.pending(all.top, 1000).trips.length === 0 && b.L.pendingCount(all.top) === 0, 'ledger: nothing pending after the top');
        ok(b.L.deleteRecord('trip', tr.id), 'ledger: the phone deleted a trip');
        const a1 = b.L.day(d1), a2 = b.L.day(d2);
        ok(near(before1.km - a1.km + before2.km - a2.km, tr.km, 0.01) && near(before1.cost - a1.cost + before2.cost - a2.cost, tr.cost, 0.001),
            'ledger: its distance and money left its days (' + (before1.km - a1.km).toFixed(2) + ' + ' + (before2.km - a2.km).toFixed(2) + ' km)');
        ok(a1.n === before1.n - 1 && a2.n === before2.n, 'ledger: its count from the day it started');
        ok(a1.km >= 0 && a2.km >= 0 && a1.km < 1e-6, 'ledger: nothing below zero');
        ok(!b.L.tripsOf(d1).some((x) => x.id === tr.id) && b.L.pending(-1, 1000).trips.length === 1, 'ledger: the trip gone from its month');
        ok(b.L.deleteRecord('route', rt.id) && b.L.routeList().length === 0 && !b.L.route.last, 'ledger: a route deleted');
        const b2 = new Ledger({ dir, now: () => b.clock.t, log: LOG });
        ok(b2.pending(-1, 1000).trips.length === 1 && b2.routes.length === 0 && near(b2.day(d1).km, a1.km, 1e-6), 'ledger: the deletes kept over a restart');
    }

    /* ---------- sync.js against a made-up relay ---------- */
    {
        const net = require('net');
        const { Sync } = require(path.join(APP, 'sync.js'));
        const dir = tmp(), b = book(dir, Date.now() - 5 * 3600000);
        b.L.setPrice(4 / L_PER_GAL);
        drive(b, 10 * 60000, 60, 6); const t1 = drive(b, END_MS + 60000, 0, 0, false).ended;
        drive(b, 10 * 60000, 60, 6); drive(b, END_MS + 60000, 0, 0, false);
        b.L.addRefuel({ id: 'f' + b.clock.t, at: b.clock.t, before: 10, after: 50, l: 40, perL: b.L.perL, cost: 42.27, odo: 500, kmSince: 300, usedL: 30, prevAt: null, prevOdo: null });
        const fid = b.L.refuels[0].id;
        const sock = path.join(dir, 'relay.sock'), got = [];
        let reply = () => ({ ok: true, cursor: 0, deleted: [], edits: [], price: null, phones: 0 }), status = 200;
        const srv = net.createServer((c) => {
            let buf = '';
            c.setEncoding('utf8');
            c.on('data', (d) => {
                buf += d;
                const i = buf.indexOf('\n');
                if (i < 0) return;
                const m = JSON.parse(buf.slice(0, i)), body = JSON.parse(m.body);
                got.push(body);
                c.write(JSON.stringify({ id: m.id, status, body: JSON.stringify(reply(body)) }) + '\n');
            });
        });
        await new Promise((r) => srv.listen(sock, r));
        let changes = 0;
        const S = new Sync({ ledger: b.L, dir, log: LOG, version: '2.1.0', sock, state: () => ({ tank: 40 }), onChange: () => changes++ });
        ok(/^[0-9a-f]{32}$/.test(S.s.key) && /^[A-Z2-9]{8}$/.test(S.pair) && S.pairText.length === 9 && S.pending() === 3, 'sync: a key, a code ' + S.pairText + ', 3 records waiting');
        let r = await S.run(true);
        const g0 = got[0];
        ok(r === 'ok' && S.status === 'ok' && g0 && g0.a === 'sync' && g0.key === S.s.key && g0.pair === S.pair && g0.app === '2.1.0' && g0.state.tank === 40,
            'sync: the first round (' + r + ')');
        ok(g0.trips.length === 2 && g0.refuels.length === 1 && g0.routes.length === 0 && g0.trips[0].id === t1.id && g0.price.local === true, 'sync: the trips, the fill-up and the price sent');
        ok(S.pending() === 0 && S.s.pushed === b.L.rev && S.s.priceAck === b.L.priceRev && changes >= 2, 'sync: nothing waiting after');
        const saved = readJ(path.join(dir, 'sync.json'));
        ok(saved.key === S.s.key && saved.pushed === S.s.pushed && saved.lastOk > 0, 'sync: sync.json kept');
        // the phone: a trip deleted, a receipt, a price
        reply = () => ({ ok: true, cursor: 7, deleted: [{ k: 'trip', id: t1.id }], edits: [{ k: 'refuel', id: fid, l: 37.85, cost: 45.5, perL: 45.5 / 37.85, paid: true }], price: { perL: 1.25 }, phones: 2 });
        r = await S.run(true);
        ok(r === 'ok' && got[1].trips.length === 0 && got[1].refuels.length === 0 && got[1].price.local === false && got[1].cursor === 0, 'sync: nothing new sent the second time');
        ok(b.L.pending(-1, 100).trips.length === 1 && b.L.refuels[0].l === 37.85 && b.L.refuels[0].paid === true && near(b.L.perL, 1.25), 'sync: the phone\'s delete, receipt and price taken');
        ok(S.s.cursor === 7 && S.phones === 2 && !(b.L.priceRev > S.s.priceAck), 'sync: the cursor, the phones; the phone\'s price not sent back as the car\'s');
        // the receipt's fill-up goes back once (the server keeps the phone's figures)
        reply = () => ({ ok: true, cursor: 7, phones: 2 });
        await S.run(true);
        ok(got[2].refuels.length === 1 && got[2].cursor === 7 && S.pending() === 0, 'sync: the edited fill-up once more, the cursor sent');
        // a price set on the car before the phone's arrives: the car's wins
        b.L.setPrice(4.2 / L_PER_GAL);
        reply = () => ({ ok: true, cursor: 8, price: { perL: 1.1 }, phones: 2 });
        await S.run(true);
        ok(got[3].price.local === true && near(b.L.perL * L_PER_GAL, 4.2, 1e-4), 'sync: the car\'s own new price wins over the phone\'s older one (' + JSON.stringify(got[3].price) + ' ' + (b.L.perL * L_PER_GAL) + ')');
        // the server says no / errs / is not there
        reply = () => ({ ok: false, error: 'bad key' });
        r = await S.run(true);
        ok(r === 'error' && /bad key/.test(S.err) && S.s.cursor === 8, 'sync: refused: an error, nothing changed');
        status = 502; reply = () => ({});
        r = await S.run(true);
        ok(r === 'error' && /502/.test(S.err), 'sync: a 502');
        status = 200;
        await new Promise((res) => srv.close(res));
        r = await S.run(true);
        ok(r === 'no-service' && S.nextAt - Date.now() > 4 * 60000, 'sync: no relay: "needs the YouTube service", again in 5 min (' + S.err + ')');
        ok(S.tick(true) === null, 'sync: tick waits for its time');
        S.kick(0);
        const p = S.tick(true);
        ok(p && typeof p.then === 'function', 'sync: kick(0): a round at the next tick');
        await p;
        const S2 = new Sync({ ledger: b.L, dir, log: LOG, sock });
        ok(S2.s.key === S.s.key && S2.pair === S.pair && S2.s.cursor === 8, 'sync: the key and the code the same after a restart');
        S2.newPair();
        ok(S2.pair !== S.pair && readJ(path.join(dir, 'sync.json')).pair === S2.pair, 'sync: a new code');
    }

    /* ---------- clock.js: a head unit whose clock is 10 h 26 min 22 s behind, in California ---------- */
    {
        const ck = require(path.join(APP, 'clock.js')), { CarClock, parts, midnight } = ck;
        const { Sync } = require(path.join(APP, 'sync.js'));
        const SLOW = 37582000, H = 3600000, DAY = 86400000;
        // PST, PDT from 2027-03-14 10:00 UTC, PST from 2027-11-07 09:00 UTC
        const ZONE = { name: 'America/Los_Angeles', at: [[1735689600000, -480], [1741514400000, -420], [1762074000000, -480], [1772964000000, -420], [1793523600000, -480], [1805018400000, -420], [1825578000000, -480]] };
        /** PST wall time -> true ms */
        const la = (mo, d, h, mi, s) => Date.UTC(2026, mo - 1, d, h + 8, mi || 0, s || 0);
        const shows = (t, o) => { const d = new Date(t - 8 * H + (o || 0)); return { statusDisplayClockTimeDate: 1, displayHour: d.getUTCHours(), displayMinute: d.getUTCMinutes(), displaySecond: d.getUTCSeconds() }; };
        /** a car: true time T.t, its clock behind by T.slow */
        const car = (t, dir) => {
            const T = { t, slow: SLOW, dir: dir || tmp() };
            T.open = () => {
                T.clock = new CarClock({ dir: T.dir, log: LOG, sys: () => T.t - T.slow });
                T.L = new Ledger({ dir: T.dir, now: () => T.clock.now(), log: LOG });
                T.steps = [];
                T.clock.onStep = (s) => { T.steps.push(s); if (s.first) T.L.adopt(s.skew, s.shift); else T.L.clockStep(s.delta); };
                if (T.clock.known) T.L.adopt(T.clock.s.first.skew, T.clock.s.first.shift);
            };
            T.open();
            T.drive = (ms, kmh, on) => { let e = null; for (let i = 0; i < ms; i += 500) { T.t += 500; const r = T.L.feed(T.clock.now(), { speed: kmh, lph: on === false ? 0 : 6, on: on !== false }); if (r.ended) e = r.ended; } return e; };
            T.answer = (rtt, zone) => { const t0 = T.t - T.slow; T.t += rtt || 400; return T.clock.server(T.t - (rtt || 400) / 2, t0, T.t - T.slow, zone === undefined ? ZONE : zone); };
            return T;
        };

        // the local time before any sync: the cluster's, to the second
        const A = car(la(11, 30, 22, 0));
        ok(!A.clock.known && A.clock.now() === A.t - SLOW, 'clock: not known yet: the head unit\'s own time');
        A.clock.kombi(shows(A.t));
        ok(hm(A.clock.now()) === '10:00 PM' && dayKey(A.clock.now()) === '2026-11-30', 'clock: the hours and the day as the dashboard shows them (' + dayKey(A.clock.now()) + ' ' + hm(A.clock.now()) + ')');
        const at = (h, mi, s) => { const t = la(12, 1, h, mi, s); return dayKey(t - SLOW); };
        ok(at(0, 0, -1) === '2026-11-30' && at(0, 0, 1) === '2026-12-01', 'clock: a new day at the dashboard\'s midnight, not 3 min 38 s early');
        ok(car(A.t, A.dir).clock.s.fixed === A.clock.s.fixed && hm(A.clock.now()) === '10:00 PM', 'clock: kept over a restart');

        // a book by the wrong clock: a trip over the month's last midnight, a route, a fill-up
        A.L.setPrice(4 / L_PER_GAL);
        A.t = la(11, 30, 23, 30);
        A.L.routeStart();
        A.drive(H, 60);                                           // 23:30 - 00:30
        const tr = A.drive(END_MS + 60000, 0, false);
        const rt = A.L.routeStop();
        A.L.addRefuel({ id: 'f' + Math.round(A.clock.now()), at: A.clock.now(), before: 10, after: 50, l: 40, perL: 1, cost: 40, odo: 1, prevAt: A.clock.now() - DAY, prevOdo: 0 });
        A.t = la(12, 1, 7, 0);
        A.drive(30 * 60000, 80);
        const t2 = A.drive(END_MS + 60000, 0, false);
        A.drive(10 * 60000, 40);                                  // one going on
        A.L.save(true);
        ok(tr && tr.start === la(11, 30, 23, 30, 0) - SLOW + 500 && monthKeyOf(tr.start) === '2026-11', 'clock: kept by the wrong clock at first');
        ok(tr.parts && near(tr.parts['2026-11-30'].km, 30, 0.05) && near(tr.parts['2026-12-01'].km, 30, 0.05), 'ledger: a trip over midnight keeps each day\'s part');
        const nov = A.L.day('2026-11-30').km, dec = A.L.day('2026-12-01').km;
        ok(near(nov, 30, 0.05) && near(dec, 30 + 40 + 40 / 6, 0.1), 'ledger: the days by the dashboard\'s midnight (' + nov.toFixed(1) + ', ' + dec.toFixed(1) + ' km)');
        fs.writeFileSync(path.join(A.dir, 'before.json'), fs.readFileSync(path.join(A.dir, 'state.json')));
        const copy = tmp();
        const cp = (a, b) => { fs.readdirSync(a).forEach((f) => { const x = path.join(a, f), y = path.join(b, f); if (fs.statSync(x).isDirectory()) { try { fs.mkdirSync(y); } catch (e) { /* there */ } cp(x, y); } else fs.writeFileSync(y, fs.readFileSync(x)); }); };
        cp(A.dir, copy);

        // the CRM's answer: everything moves once, the ids and the days stay
        const id1 = tr.id, rid = rt.id, curKm = A.L.cur.km;
        ok(A.answer(400, null) === null && !A.clock.known, 'clock: no zone in the answer: not used');
        ok(A.answer(400) === 'first' && A.clock.known && Math.abs(A.clock.now() - A.t) <= 1 && Math.abs(A.clock.skew - SLOW) <= 1, 'clock: the true time from the answer (' + A.clock.skew + ')');
        const all = A.L.pending(-1, 100), n1 = all.trips.find((x) => x.id === id1), n2 = all.trips.find((x) => x.id === t2.id);
        ok(all.trips.length === 2 && near(n1.start, la(11, 30, 23, 30), 501) && near(n1.end, la(12, 1, 0, 30), 501), 'adopt: the trips at their true time, their ids kept');
        ok(near(n2.start, la(12, 1, 7, 0), 501) && hm(n2.start) === '7:00 AM' && dayKey(n2.start) === '2026-12-01', 'adopt: 7:00 AM is 7:00 AM');
        ok(all.routes[0].id === rid && near(all.routes[0].start, la(11, 30, 23, 30), 1) && near(A.L.route.last.start, all.routes[0].start, 1), 'adopt: the route too, once');
        ok(near(all.refuels[0].at - all.refuels[0].prevAt, DAY, 1) && near(all.refuels[0].at, la(12, 1, 0, 41), 1), 'adopt: the fill-up and the one before');
        ok(near(A.L.day('2026-11-30').km, nov) && near(A.L.day('2026-12-01').km, dec) && A.L.cur.km === curKm && near(A.L.cur.start, la(12, 1, 7, 41), 501), 'adopt: the days\' totals and the trip going on stay');
        ok(readJ(path.join(A.dir, 'trips', '2026-11.json')).length === 1 && readJ(path.join(A.dir, 'trips', '2026-12.json')).length === 1, 'adopt: the months\' files');
        ok(!A.L.adopt(SLOW, 0) && A.L.pending(-1, 100).trips[0].start === n1.start, 'adopt: never twice');
        // a drive goes on over it: no gap, no second trip
        A.drive(60000, 60);
        ok(A.L.cur && near(A.L.cur.km, curKm + 1, 0.05), 'adopt: the trip goes on');
        A.L.save(true); A.open();
        ok(A.clock.known && Math.abs(A.clock.now() - A.t) <= 1 && A.L.ck && A.L.pending(-1, 100).trips.find((x) => x.id === id1).start === n1.start, 'adopt: the same after a restart');
        // the lists: the part after midnight on its own day
        const d1 = A.L.tripsOf('2026-12-01'), carry = d1[d1.length - 1];
        ok(d1.length === 3 && d1[0].live && carry.carry && carry.id === id1 && hm(carry.start) === '12:00 AM' && near(carry.km, 30, 0.05) && near(carry.from, n1.start, 1), 'ledger: the day shows the part after midnight (' + d1.length + ')');
        ok(A.L.tripsOf('2026-11-30').length === 1 && !A.L.tripsOf('2026-11-30')[0].carry && A.L.recent(10).length === 4, 'ledger: and the trip itself on its first day');
        // the phone deletes by the old id
        ok(A.L.deleteRecord('trip', id1) && near(A.L.day('2026-11-30').km, 0, 0.01) && near(A.L.day('2026-12-01').km, dec - 30 + 1, 0.06), 'ledger: deleted by its id from before, its part gone from each day');

        // stopped in the middle: some records moved, the state not: the next start finishes it, nothing moves twice
        const B = car(A.t, copy);
        B.clock.s.skew = SLOW; B.clock.known = true; B.clock.s.zone = ZONE; B.clock.s.first = { skew: SLOW, shift: 0 }; B.clock._save();
        const f11 = path.join(copy, 'trips', '2026-11.json'), l11 = readJ(f11);
        l11[0].start += SLOW; l11[0].end += SLOW; l11[0].ck = 1;
        fs.writeFileSync(path.join(copy, 'trips', '2026-12.json'), JSON.stringify(readJ(path.join(copy, 'trips', '2026-12.json'))));
        fs.writeFileSync(f11, JSON.stringify(l11));
        B.open();
        const bt = B.L.pending(-1, 100).trips;
        ok(bt.length === 2 && near(bt.find((x) => x.id === id1).start, la(11, 30, 23, 30), 501) && near(bt.find((x) => x.id === t2.id).start, la(12, 1, 7, 0), 501) && B.L.ck, 'adopt: interrupted, finished at the next start, nothing twice');

        // days counted on the wrong date altogether (a clock whole hours off the other way round)
        const C = car(la(12, 5, 12, 0)); C.slow = 30 * H; C.open();
        C.clock.kombi(shows(C.t));
        ok(dayKey(C.clock.now()) === '2026-12-04', 'clock: a date a day behind, the hours right');
        C.drive(10 * 60000, 60); C.answer();
        ok(near(C.L.day('2026-12-05').km, 10, 0.02) && C.L.day('2026-12-04').km === 0, 'adopt: the days move with it');

        // answers: a slow one changes nothing, a better one refines, the clock set anew is followed
        const D = car(la(12, 8, 10, 0));
        D.answer(400);
        const sk = D.clock.skew;
        D.t += 600000;
        ok(D.clock.server(D.t - 14000, D.t - SLOW - 14000, D.t - SLOW, ZONE) === 'same' && D.clock.skew === sk, 'clock: a slow answer does not move it');
        ok(D.clock.server(D.t, D.t - SLOW - 90000, D.t - SLOW, ZONE) === null && D.clock.server(5, 0, 1, ZONE) === null, 'clock: nonsense and answers over a minute are not used');
        D.drive(5 * 60000, 60);
        const c0 = D.L.cur.start;
        D.slow = 0;                                               // corrected while driving
        ok(D.answer(400) === 'step' && Math.abs(D.clock.now() - D.t) <= 1 && D.steps.length === 2 && !D.steps[1].first, 'clock: the head unit\'s clock set right: followed');
        D.drive(60000, 60);
        ok(D.L.cur.start === c0 && D.L.cur.end <= D.t && near(D.L.cur.km, 6, 0.05), 'ledger: the trip goes on over it (' + D.L.cur.km.toFixed(2) + ' km)');

        // without internet: the cluster's time shows it
        const E = car(la(12, 9, 10, 0));
        const look = (T, n, o) => { for (let i = 0; i < n; i++) { T.t += 10000; T.clock.kombi(shows(T.t, o)); } };
        look(E, 3); E.answer(400); look(E, 20);
        ok(Math.abs(E.clock.now() - E.t) <= 1 && E.steps.length === 1, 'clock: the cluster agrees: nothing');
        E.slow = 0; look(E, 5);
        ok(E.steps.length === 1, 'clock: a jump is not believed at once');
        look(E, 8);
        ok(E.steps.length === 2 && Math.abs(E.clock.now() - E.t) < 1000, 'clock: the jump followed by the cluster\'s time (' + (E.clock.now() - E.t) + ' ms)');
        E.slow = 400 * DAY + 5 * H + 433000; look(E, 12);
        ok(E.clock.now() >= E.clock.s.at - 5 * 60000 && Math.abs((E.clock.now() - E.t) % DAY) < 1000, 'clock: a clock back at its factory date: the time of day right, never before the last answer');
        E.answer(400);
        ok(Math.abs(E.clock.now() - E.t) <= 1, 'clock: the next answer sets the date');
        look(E, 20, H);
        ok(Math.abs(E.clock.now() - E.t) <= 1, 'clock: the cluster in another time zone changes nothing');
        // a cluster set 7 minutes ahead by hand
        look(E, 3, 7 * 60000); E.answer(400); look(E, 20, 7 * 60000);
        ok(Math.abs(E.clock.now() - E.t) <= 1 && near(E.clock.s.bias, 7 * 60000, 1500), 'clock: a cluster set ahead by hand: known, left alone (' + E.clock.s.bias + ')');
        for (let i = 0; i < 20; i++) { E.t += 10000; E.clock.kombi({ statusDisplayClockTimeDate: 1, displayHour: 3, displayMinute: 3, displaySecond: 3 }); }
        ok(Math.abs(E.clock.now() - E.t) <= 1, 'clock: a cluster time that stands still is not believed');

        // California's midnight, summer time, the weeks
        const eve = la(12, 18, 23, 59, 59);
        ok(dayKey(eve) === '2026-12-18' && dayKey(eve + 1000) === '2026-12-19' && midnight(2026, 11, 19) === eve + 1000, 'zone: the new day at 00:00:00 in California');
        const spring = Date.UTC(2027, 2, 14, 8), p3 = parts(Date.UTC(2027, 2, 14, 10));
        ok(midnight(2027, 2, 14) === spring && midnight(2027, 2, 15) - spring === 23 * H && p3.h === 3 && p3.d === 14, 'zone: summer time: 2 AM is 3 AM, a day of 23 hours');
        ok(midnight(2026, 12, 1) === Date.UTC(2027, 0, 1, 8) && midnight(2026, 12, 0) === Date.UTC(2026, 11, 31, 8), 'zone: months over the year\'s end');
        E.t = Date.UTC(2027, 2, 17, 19); E.slow = 0; E.clock.s.skew = 0;
        const wk = E.L.period('week', 0, 0), mo = E.L.period('month', 0), yr = E.L.period('year', 1);
        ok(wk.from === '2027-03-14' && wk.to === '2027-03-20' && wk.days.length === 7 && mo.days.length === 31 && yr.from === '2026-01-01' && yr.days.length === 365, 'zone: the week, the month, the year over it');

        // through sync.js: the first round by the old clock, then true times
        const F = car(la(12, 18, 23, 0));
        F.clock.kombi(shows(F.t));
        F.drive(20 * 60000, 60); F.drive(END_MS + 60000, 0, false);
        const S = new Sync({ ledger: F.L, clock: F.clock, dir: F.dir, log: LOG, now: () => F.t - F.slow, state: () => ({ at: F.clock.now() }) });
        const sent = [];
        S.request = async (b) => { const q = JSON.parse(b); sent.push(q); F.t += 600; return { status: 200, body: JSON.stringify({ ok: true, cursor: 0, deleted: [], edits: [], price: null, phones: 1, now: F.t - 300, zone: ZONE }) }; };
        await S.run(true);
        ok(sent[0].clock.known === false && near(sent[0].trips[0].start, la(12, 18, 23, 0) - SLOW, 501) && near(sent[0].state.at, F.t - SLOW, 1000), 'sync: the first round says its times are the old clock\'s');
        ok(F.clock.known && Math.abs(S.lastOk - F.t) <= 1 && S.pending() === 0, 'sync: the answer sets the clock; nothing sent again');
        F.drive(40 * 60000, 60); F.drive(END_MS + 60000, 0, false);
        await S.run(true);
        const tz = sent[1].trips[0];
        ok(sent[1].clock.known === true && near(sent[1].clock.skew, SLOW, 2) && sent[1].trips.length === 1 && near(tz.start, la(12, 18, 23, 31), 2000) && tz.parts && Object.keys(tz.parts).join() === '2026-12-18,2026-12-19', 'sync: the next trip at its true time, its days');
        F.slow += 12 * H;                                         // the clock falls back: no 12 hours without a sync
        ok(S.tick(true) !== null, 'sync: the clock set back does not stop the rounds');
        await new Promise((r) => setTimeout(r, 5));
        ck.reset();
        // a phone whose price or delete comes in the same answer
        ok(new Ledger({ dir: F.dir, now: () => F.t, log: LOG }).ck === true, 'ledger: the mark kept');
    }

    /* ---------- main.js: counting from the car's signals ---------- */
    {
        const sentDme = [];
        FakeDiagClass = class {
            constructor() { this.p = {}; this.available = true; }
            async init() { return this; }
            async physical(addr, sid, data, t, accept) {
                sentDme.push(sid.toString(16));
                let r;
                if (sid === 0x22 && data[0] === 0x56) r = [0x62, 0x56, 0x56, 0x05, 0xDC];      // 1500 x 0.00119209 ml/s = 6.44 l/h
                else if (sid === 0x19) r = [0x59, 0x02, 0xFF];                                  // no faults
                else r = [0x7F, sid, 0x11];
                return accept && !accept(r) ? null : r;
            }
            async functional() { return new Map(); }
        };
        require(path.join(APP, 'main.js'));
        ok(impl && typeof impl.background === 'function', 'main: loaded');
        const watches = {}, opts = {};
        const set = { auto: true, burst: false, interval: 30, whenOff: true, onOpen: true, fallback: 'all' };
        const dataDir = tmp(), heard = [];
        const bg = {
            settings: { get: (k) => set[k], onChange(fn) { heard.push(fn); }, set(k, v) { set[k] = v; heard.forEach((fn) => fn(k, v)); } }, log: LOG, dataDir,
            signals: { watch: async (iface, inst, handlers, log, o) => { watches[iface] = handlers; opts[iface] = o; return { shutdown: async () => {} }; } },
            timing: { tick: 20, settle: 5, sample: 25, fuelPoll: 25, sync: 20 },
        };
        const b = await impl.background(bg);
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        await wait(20);
        ['de.bmw.infotainment.vehicle.CDS', 'de.bmw.infotainment.vehicle.CDS2', 'de.bmw.infotainment.vehicle.Vehicle2', 'de.bmw.infotainment.KombiIF']
            .forEach((i) => ok(!!watches[i], 'main: watches ' + i.split('.').pop()));
        ok(opts['de.bmw.infotainment.KombiIF'] && opts['de.bmw.infotainment.KombiIF'].pollMs === 10000, 'main: the tank polled every 10 s');
        ok(fs.existsSync(path.join(dataDir, 'fuel', 'trips')), 'main: the book in dataDir/fuel');
        // the starter turning: nothing to the engine unit
        watches['de.bmw.infrastructure.VehicleCondition'].VehicleCondition({ statusConditionVehicle: 8 });
        watches['de.bmw.infotainment.vehicle.CDS'].statusEngineStatus({ statusEngineRunDrive: 'MOTOR_STARTET' });
        await wait(150);
        ok(sentDme.length === 0 && b.engineOn() === true, 'main: no fuel request while the starter turns (' + sentDme.join(' ') + ')');
        watches['de.bmw.infrastructure.VehicleCondition'].VehicleCondition({ statusConditionVehicle: 10 });
        watches['de.bmw.infotainment.vehicle.CDS'].statusEngineStatus({ statusEngineRunDrive: 'MOTOR_LAEUFT' });
        watches['de.bmw.infotainment.KombiIF'].statusRangeTankStatus({ mileageKilometre: 23456, fluidLevelFuelTank: 41, range: 512 });
        const speedT = setInterval(() => watches['de.bmw.infotainment.vehicle.Vehicle2'].statusCarSpeed2({ speedVehicleCentreOfGravity: 6400 }), 50);  // 100 km/h
        await wait(600);
        clearInterval(speedT);
        ok(b.engineOn() === true && b.live.speed === 100, 'main: the engine running, 100 km/h');
        ok(b.ledger.cur && b.ledger.tripA.km > 0.005, 'main: a trip started and Trip A counts (' + b.ledger.tripA.km.toFixed(4) + ' km)');
        ok(b.live.src === 'engine unit' && near(b.live.lph, 1500 * 0.00119209 * 3.6, 1e-6), 'main: the fuel from the engine unit (' + b.live.lph + ')');
        ok(b.ledger.tripA.l > 0 && b.ledger.tripA.cost > 0, 'main: fuel and money counted');
        ok(b.live.tank === 41 && b.live.range === 512 && b.ledger.odo === 23456, 'main: tank, range, odometer');
        ok(b.live.econ > 5 && b.live.econ < 60, 'main: the MPG now (' + (b.live.econ && b.live.econ.toFixed(1)) + ')');
        ok(sentDme.indexOf('22') >= 0, 'main: the engine unit asked for its fuel figure');
        // the engine off: no fuel, no more distance once standing
        watches['de.bmw.infotainment.vehicle.CDS'].statusEngineStatus({ statusEngineRunDrive: 'MOTOR_AUS' });
        watches['de.bmw.infotainment.vehicle.Vehicle2'].statusCarSpeed2({ speedVehicleCentreOfGravity: 0 });
        await wait(100);
        const l0 = b.ledger.tripA.l, km0 = b.ledger.tripA.km;
        await wait(200);
        ok(b.live.lph === 0 && b.ledger.tripA.l === l0 && b.ledger.tripA.km === km0, 'main: engine off and standing: nothing more counted');
        watches['de.bmw.infotainment.vehicle.Vehicle2'].statusCarSpeed2({ speedVehicleCentreOfGravity: 65535 });
        ok(b.live.speed === 0, 'main: an invalid speed is ignored');
        bg.settings.set('gasPrice', 3.9);
        ok(near(b.ledger.perL * L_PER_GAL, 3.9, 1e-4), 'main: a price picked in the settings is the new price');
        bg.settings.set('gasPrice', 0);
        ok(near(b.ledger.perL * L_PER_GAL, 3.9, 1e-4), 'main: "as set on the screen" keeps it');
        ok(b.sync && b.refuel && /^[A-Z2-9]{8}$/.test(b.sync.pair), 'main: the sync and the fill-ups watch');
        ok(b.refuel.win.length >= 1 && b.refuel.win[b.refuel.win.length - 1].v === 41, 'main: the cluster\'s level feeds the fill-ups');
        // the true time: the cluster's hours first, the CRM's answer moves the book
        const K = watches['de.bmw.infotainment.KombiIF'], sysNow = Date.now(), here = new Date(sysNow + 3 * 3600000 + 100000);
        ok(typeof K.statusShowTimeDate === 'function', 'main: watches the cluster\'s clock');
        K.statusShowTimeDate({ statusDisplayClockTimeDate: 1, displayHour: here.getUTCHours(), displayMinute: here.getUTCMinutes(), displaySecond: here.getUTCSeconds() });
        ok(!b.clock.known && hm(b.clock.now(), true) === ('0' + here.getUTCHours()).slice(-2) + ':' + ('0' + here.getUTCMinutes()).slice(-2), 'main: the hours as on the dashboard');
        const a0 = b.ledger.tripA.since, s0 = b.ledger.cur.start, today0 = b.ledger.cur.km;
        const sys1 = Date.now();
        b.clock.server(sys1 + 37582000, sys1, sys1, { name: 'America/Los_Angeles', at: [[1735689600000, -480]] });
        ok(b.ledger.ck && b.ledger.tripA.since === a0 + 37582000 && b.ledger.cur.start === s0 + 37582000 && b.refuel.win.length === 0, 'main: the answer moves Trip A and the trip to the true time');
        await wait(80);
        ok(b.ledger.cur && b.ledger.cur.start === s0 + 37582000 && b.ledger.cur.km >= today0, 'main: the trip goes on');
        b.sync.kick(0);
        await wait(SYNC_WAIT);
        ok(b.sync.status === 'no-service' || b.sync.status === 'offline', 'main: a sync round ran, no relay here (' + b.sync.status + ')');
        b.ledger.save(true);
        ok(fs.existsSync(path.join(dataDir, 'fuel', 'state.json')) && fs.existsSync(path.join(dataDir, 'fuel', 'days.json')), 'main: state.json and days.json written');

        /* ---------- every page drawn once, with some history ---------- */
        const { pages, TABS } = require(path.join(APP, 'pages.js'));
        const { Recorder, play } = require(path.join(ROOT, 'kit', 'runtime', 'record.js'));
        const { Canvas } = require(path.join(ROOT, 'kit', 'runtime', 'canvas.js'));
        // as on the car: drawn into a recording, played into pixels
        const frame = () => { const r = new Recorder(1600, 520); r.clear(t.bg); return r; };
        const show = (r) => { const c = new Canvas(1600, 520); play(r.words(), c); return c; };
        const themes = require(path.join(ROOT, 'kit', 'runtime', 'themes.js'));
        const t = themes.theme('m_tricolour');
        b.ledger.routeStart();
        const st = { tab: 0, calMonth: { y: new Date().getFullYear(), m: new Date().getMonth() }, calDay: dayKey(Date.now()), statsKind: 'week', statsBack: 0, scroll: {}, scrollKey: null };
        const act = new Proxy({}, { get: () => () => {} });
        const P = pages({ ledger: b.ledger, live: b.live, cleaner: b.cleaner, settings: bg.settings, act, st, U: units(bg.settings.get), next: b.next, sync: b.sync, clock: b.clock });
        ok(TABS.length === 8 && TABS.indexOf('Fill-ups') === 4 && TABS.indexOf('Phone') === 6, 'pages: eight tabs');
        if (!t || !Canvas) ok(false, 'pages: no theme / canvas to draw with');
        else {
            ['week', 'month', 'year'].forEach((kind, j) => {
                for (let i = 0; i < TABS.length; i++) {
                    if (j && i !== 3) continue;
                    st.tab = i; st.statsKind = kind;
                    let err = null;
                    try { const r = frame(); P.draw(r, t); show(r); } catch (e) { err = e; }
                    ok(!err, 'pages: ' + TABS[i] + (i === 3 ? ' (' + kind + ')' : '') + ' drawn' + (err ? ': ' + err.stack : ''));
                }
            });
            set.distUnit = 'km'; set.volUnit = 'l'; set.clock = '24'; set.weekStart = 'mon';
            let err = null;
            try { for (let i = 0; i < TABS.length; i++) { st.tab = i; const r = frame(); P.draw(r, t); show(r); } } catch (e) { err = e; }
            ok(!err, 'pages: metric, 24-hour, weeks from Monday' + (err ? ': ' + err.stack : ''));
        }
    }

    console.log(checks + ' checks, ' + fails + ' failed');
    process.exit(fails ? 1 : 0);
})().catch((e) => { console.log('FAIL ' + (e && e.stack || e)); process.exit(1); });
