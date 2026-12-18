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
const { units, dur, clock3, hm } = require(path.join(APP, 'units.js'));

let checks = 0, fails = 0;
const ok = (c, m) => { checks++; if (!c) { fails++; console.log('FAIL ' + m); } };
const near = (a, b, tol) => Math.abs(a - b) <= (tol || 1e-6);
const quiet = { info() {}, warn() {}, error() {} };
const LOG = process.env.VERBOSE ? { info: console.log, warn: console.log, error: console.log } : quiet;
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
            timing: { tick: 20, settle: 5, sample: 25, fuelPoll: 25 },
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
        const P = pages({ ledger: b.ledger, live: b.live, cleaner: b.cleaner, settings: bg.settings, act, st, U: units(bg.settings.get), next: b.next });
        ok(TABS.length === 6, 'pages: six tabs');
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
