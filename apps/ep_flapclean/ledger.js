'use strict';
/**
 * ledger.js - the fuel book: what every second of driving cost, added to the counters it belongs to.
 *
 *   Trip A  everything since its Reset (the reset one kept: Undo)
 *   Route   from Start to Stop (a shift, an errand); it goes on across the car switched off; Stop keeps it
 *   Trips   every drive by itself: from the engine's start until the engine has been off and the car standing for
 *           END_MS (a stop to refuel or start-stop at the lights stay one trip), as Live Data's trip computer
 *   Days    each sample in the calendar day it happened (a trip over midnight is split fairly): the calendar, the
 *           week and the month
 *
 * Counted from samples about twice a second: feed(now, { speed (km/h), lph (l/h; null: not known), on (engine
 * running), odo (km), tank (l), range (km) }). Distance = speed over time; without a speed for SPEED_STALE_MS, the
 * odometer's steps. Fuel = l/h over time. Money = litres x the price per litre at that moment (a new price does not
 * change what was spent). A gap over MAX_DT between samples is not counted (the app was held up, the car asleep).
 *
 * Files in dir (small; written at most every SAVE_MS while driving and at once on Start / Stop / Reset / a trip's end):
 *   state.json          Trip A, the route, the trip going on, the price, the fuel signal's scaling
 *   days.json           { 'YYYY-MM-DD': { km, l, cost, driveMs, idleMs, n } }   (n: trips started that day)
 *   trips/YYYY-MM.json  the month's finished trips, oldest first
 *   routes.json         the finished routes, oldest first (the last ROUTES_KEEP)
 *   refuels.json        the fill-ups the tank's level showed (refuel.js), oldest first (the last REFUELS_KEEP)
 * Every record kept has an id ('t' / 'r' / 'f' + its start in ms) and rv, a number from one counter (rev) raised at
 * each write: sync.js sends what is newer than what the server took. The phone may delete a record or set a fill-up's
 * litres and money from the receipt (deleteRecord, editRefuel).
 * A trip that ran over midnight keeps its part of each day (parts: { 'YYYY-MM-DD': sums }).
 * Every time is the true one and every date the car's local one (clock.js). What was written before the true time was
 * known has no ck: adopt() moves it once; the ids stay, the CRM and the phone know the records by them.
 */
const fs = require('fs');
const path = require('path');
const { parts, midnight } = require('./clock');

const END_MS = 10 * 60000;
const MAX_DT = 5000;
const SAVE_MS = 60000;
const SPEED_STALE_MS = 5000;
const MOVING_KMH = 2;
const ROUTES_KEEP = 2000;
const REFUELS_KEEP = 2000;
const PRICES_KEEP = 100;
const L_PER_GAL = 3.785411784;
const PRICE_PER_L = 4.5 / L_PER_GAL;            // a new install: $4.50 a gallon
const DAY = 86400000;

const isNum = (x) => typeof x === 'number' && isFinite(x);
const pad = (n) => (n < 10 ? '0' : '') + n;
const keyOf = (y, m, d) => y + '-' + pad(m + 1) + '-' + pad(d);
const dayKey = (t) => { const p = parts(t); return keyOf(p.y, p.m, p.d); };
const monthKey = (t) => dayKey(t).slice(0, 7);
/** 'YYYY-MM-DD' -> local midnight (ms) */
const keyTime = (k) => midnight(Number(k.slice(0, 4)), Number(k.slice(5, 7)) - 1, Number(k.slice(8, 10)));
/** the day n days from day k (a key in, a key out: no hours in between) */
const keyPlus = (k, n) => { const d = new Date(Date.UTC(Number(k.slice(0, 4)), Number(k.slice(5, 7)) - 1, Number(k.slice(8, 10)) + n)); return keyOf(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()); };
const round = (x, d) => Math.round(x * Math.pow(10, d)) / Math.pow(10, d);
/** a record's id: its own, else (2.0.x) from its start */
const idOf = (kind, r) => r.id || (kind === 'trip' ? 't' : kind === 'route' ? 'r' : 'f') + Math.round(r.start || r.at);
const blank = () => ({ km: 0, l: 0, cost: 0, driveMs: 0, idleMs: 0 });
const SUMS = ['km', 'l', 'cost', 'driveMs', 'idleMs'];
function add(a, d) { SUMS.forEach((k) => { a[k] = (a[k] || 0) + (d[k] || 0); }); return a; }
const pick = (o) => { const r = {}; SUMS.forEach((k) => { r[k] = o && isNum(o[k]) ? o[k] : 0; }); return r; };

const roundParts = (ps) => {
    const out = {};
    Object.keys(ps).forEach((k) => { const a = ps[k]; out[k] = { km: round(a.km, 6), l: round(a.l, 6), cost: round(a.cost, 6), driveMs: a.driveMs, idleMs: a.idleMs }; });
    return out;
};

function readJson(file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fallback; }
}

class Ledger {
    /** o = { dir, now, log } */
    constructor(o) {
        this.dir = o.dir;
        this.now = o.now || Date.now;
        this.log = o.log || { info() {}, warn() {} };
        this.tripsDir = path.join(this.dir, 'trips');
        try { fs.mkdirSync(this.tripsDir); } catch (e) { /* there already */ }
        const s = readJson(path.join(this.dir, 'state.json'), {}) || {};
        const t0 = this.now();
        this.tripA = Object.assign(blank(), { since: t0, prev: null }, s.tripA && isNum(s.tripA.since) ? s.tripA : {});
        this.route = Object.assign(blank(), { on: false, start: null, last: null, count: 0 }, s.route || {});
        this.cur = s.cur && isNum(s.cur.start) && isNum(s.cur.end) ? Object.assign(blank(), s.cur) : null;
        this.perL = isNum(s.perL) && s.perL > 0 ? s.perL : PRICE_PER_L;
        this.prices = Array.isArray(s.prices) ? s.prices.filter((p) => p && isNum(p.at) && isNum(p.perL)) : [];
        this.flowK = isNum(s.flowK) && s.flowK > 0 ? s.flowK : null;
        this.odo = isNum(s.odo) ? s.odo : null;            // the last known (for the page while the car says nothing yet)
        this.tank = isNum(s.tank) ? s.tank : null;
        this.range = isNum(s.range) ? s.range : null;
        this.rev = isNum(s.rev) ? s.rev : 0;                // the records' write counter (sync.js)
        this.priceRev = isNum(s.priceRev) ? s.priceRev : 0; // rev at the last price set on the car (not from the phone)
        this.fill = Object.assign(blank(), s.fill || {});   // since the last fill-up: distance and fuel (MPG tank to tank)
        this.tankBase = s.tankBase && isNum(s.tankBase.level) ? s.tankBase : null;   // refuel.js: the level before
        this.refuelOpen = s.refuelOpen && typeof s.refuelOpen.id === 'string' ? s.refuelOpen : null;
        const refuels = readJson(path.join(this.dir, 'refuels.json'), []);
        this.refuels = Array.isArray(refuels) ? refuels.filter((r) => r && typeof r.id === 'string' && isNum(r.at) && isNum(r.l)) : [];
        const days = readJson(path.join(this.dir, 'days.json'), {}) || {};
        this.days = {};
        Object.keys(days).forEach((k) => { if (/^\d{4}-\d\d-\d\d$/.test(k) && days[k]) this.days[k] = Object.assign(pick(days[k]), { n: isNum(days[k].n) ? days[k].n : 0 }); });
        const routes = readJson(path.join(this.dir, 'routes.json'), []);
        this.routes = Array.isArray(routes) ? routes.filter((r) => r && isNum(r.start) && isNum(r.end)) : [];
        this.months = {};                                   // 'YYYY-MM' -> that month's finished trips (read when asked)
        this.last = null;                                   // the last sample's time (not kept: a restart counts no gap)
        this.speedAt = 0;
        this.odoBase = null;
        this.ck = s.ck === true;                            // the times here are true ones (adopt)
        this.ver = 0;
        this.dirty = false;
        this.savedAt = t0;
    }

    /* ---------------- counting ---------------- */

    /** A sample. Returns { started, ended } (ended: the trip just kept, or null). */
    feed(now, x) {
        const v = isNum(x.speed) && x.speed > 0 ? x.speed : 0, moving = v > MOVING_KMH, on = !!x.on;
        let ended = null, started = false;
        if (isNum(x.tank)) this.tank = x.tank;
        if (isNum(x.range)) this.range = x.range;
        // a trip with no sign of life for END_MS is over (the engine off and the car standing, or the head unit asleep)
        if (this.cur && now - this.cur.end > END_MS) ended = this._finish();
        const dt = this.last === null ? 0 : now - this.last;
        this.last = now;
        if (!this.cur && (on || moving)) {
            this.cur = Object.assign(blank(), { start: now, end: now, parts: {}, vmax: 0, noFuelMs: 0, odo0: isNum(x.odo) ? x.odo : null, odo1: null, tank0: isNum(x.tank) ? x.tank : null, tank1: null });
            this._day(now).n++;
            started = true;
            this.dirty = true;
        }
        if (this.cur && (on || moving)) this.cur.end = now;
        if (this.cur && isNum(x.odo)) { if (this.cur.odo0 === null) this.cur.odo0 = x.odo; this.cur.odo1 = x.odo; }
        if (this.cur && isNum(x.tank)) { if (this.cur.tank0 === null) this.cur.tank0 = x.tank; this.cur.tank1 = x.tank; }
        // distance: the speed over time; no speed for a while: the odometer's whole-km steps
        let km = 0;
        if (isNum(x.speed)) this.speedAt = now;
        if (isNum(x.odo)) {
            if (isNum(this.odoBase) && x.odo > this.odoBase && x.odo - this.odoBase < 50 && now - this.speedAt > SPEED_STALE_MS && dt > 0 && dt <= MAX_DT) km += x.odo - this.odoBase;
            this.odoBase = x.odo;
            this.odo = x.odo;
        }
        if (dt <= 0 || dt > MAX_DT) return { started, ended };
        km += v * dt / 3600000;
        let l = 0;
        if (isNum(x.lph) && x.lph >= 0) l = x.lph * dt / 3600000;
        else if (on && this.cur) this.cur.noFuelMs += dt;
        const d = { km, l, cost: l * this.perL, driveMs: moving ? dt : 0, idleMs: !moving && on ? dt : 0 };
        if (!(d.km || d.l || d.driveMs || d.idleMs)) return { started, ended };
        add(this.tripA, d);
        add(this.fill, d);
        if (this.route.on) add(this.route, d);
        const k = dayKey(now);
        if (this.cur) {
            add(this.cur, d);
            if (v > this.cur.vmax) this.cur.vmax = v;
            if (this.cur.parts) add(this.cur.parts[k] || (this.cur.parts[k] = blank()), d);
        }
        add(this._dayOf(k), d);
        this.ver++;
        this.dirty = true;
        return { started, ended };
    }

    _day(t) { return this._dayOf(dayKey(t)); }
    _dayOf(k) {
        return this.days[k] || (this.days[k] = Object.assign(blank(), { n: 0 }));
    }

    /** Ends the trip going on: kept in its month's file, or dropped (started and stopped without going anywhere). */
    _finish() {
        const c = this.cur;
        this.cur = null;
        this.ver++;
        this.dirty = true;
        if (!c) return null;
        if (c.km < 0.1 && c.l < 0.05) {
            const d = this.days[dayKey(c.start)];
            if (d && d.n > 0) d.n--;
            return null;
        }
        const tr = { id: 't' + Math.round(c.start), rv: ++this.rev, start: c.start, end: c.end, km: round(c.km, 3), l: round(c.l, 4), cost: round(c.cost, 4), driveMs: c.driveMs, idleMs: c.idleMs,
            vmax: round(c.vmax || 0, 1), noFuelMs: c.noFuelMs || 0, odo0: c.odo0, odo1: c.odo1, tank0: c.tank0, tank1: c.tank1 };
        if (this.ck) tr.ck = 1;
        if (c.parts && Object.keys(c.parts).length > 1) tr.parts = roundParts(c.parts);
        const k = monthKey(tr.start), list = this._month(k);
        list.push(tr);
        this._writeMonth(k);
        this.save(true);
        return tr;
    }

    /** A month's finished trips (oldest first), read from its file once. */
    _month(k) {
        if (!this.months[k]) {
            const l = readJson(path.join(this.tripsDir, k + '.json'), []);
            this.months[k] = Array.isArray(l) ? l.filter((tr) => tr && isNum(tr.start) && isNum(tr.end)) : [];
        }
        return this.months[k];
    }

    /** Every month with driving (disk: or a trips file), the latest first. */
    _monthKeys(disk) {
        const months = {};
        Object.keys(this.days).forEach((k) => { months[k.slice(0, 7)] = true; });
        Object.keys(this.months).forEach((k) => { months[k] = true; });
        if (disk) try { fs.readdirSync(this.tripsDir).forEach((f) => { const m = /^(\d{4}-\d\d)\.json$/.exec(f); if (m) months[m[1]] = true; }); } catch (e) { /* none */ }
        return Object.keys(months).sort().reverse();
    }

    _writeMonth(k) {
        this._write(path.join(this.tripsDir, k + '.json'), this.months[k] || []);
    }

    _write(file, obj) {
        const tmp = file + '.' + process.pid + '.tmp';
        try { fs.writeFileSync(tmp, JSON.stringify(obj)); fs.renameSync(tmp, file); } catch (e) { this.log.warn('fuel log: save ' + path.basename(file) + ': ' + e); }
    }

    /** state.json and days.json: when changed, at most every SAVE_MS unless forced. */
    save(force) {
        const now = this.now();
        if (!this.dirty || (!force && now - this.savedAt < SAVE_MS)) return false;
        this.dirty = false;
        this.savedAt = now;
        this._write(path.join(this.dir, 'state.json'), {
            v: 1, ck: this.ck, tripA: this.tripA, route: this.route, cur: this.cur, perL: this.perL, prices: this.prices, flowK: this.flowK,
            odo: this.odo, tank: this.tank, range: this.range, rev: this.rev, priceRev: this.priceRev, fill: this.fill,
            tankBase: this.tankBase, refuelOpen: this.refuelOpen,
        });
        this._write(path.join(this.dir, 'days.json'), this.days);
        return true;
    }

    /* ---------------- buttons ---------------- */

    /** A new price from now on; o.remote: the phone's (not sent back as the car's own). */
    setPrice(perL, o) {
        if (!isNum(perL) || perL <= 0) return;
        this.perL = round(perL, 6);
        if (!(o && o.remote)) this.priceRev = ++this.rev;
        const at = this.now(), last = this.prices[this.prices.length - 1];
        // presses in a row (- - - +) are one change
        if (last && at - last.at < 60000) last.perL = this.perL; else this.prices.push({ at, perL: this.perL });
        while (this.prices.length > PRICES_KEEP) this.prices.shift();
        this.ver++; this.dirty = true;
        this.save(true);
    }

    resetTripA() {
        const prev = Object.assign(pick(this.tripA), { since: this.tripA.since, until: this.now() });
        this.tripA = Object.assign(blank(), { since: this.now(), prev });
        this.ver++; this.dirty = true;
        this.save(true);
    }

    /** Undo the last Reset: what was counted since is added back to it. */
    undoResetTripA() {
        const p = this.tripA.prev;
        if (!p) return false;
        this.tripA = Object.assign(add(pick(p), this.tripA), { since: p.since, prev: null });
        this.ver++; this.dirty = true;
        this.save(true);
        return true;
    }

    routeStart() {
        if (this.route.on) return false;
        this.route = Object.assign(blank(), { on: true, start: this.now(), last: this.route.last, count: (this.route.count || 0) + 1 });
        this.ver++; this.dirty = true;
        this.save(true);
        return true;
    }

    routeStop() {
        if (!this.route.on) return null;
        const r = this.route, rec = Object.assign({ id: 'r' + Math.round(r.start), rv: ++this.rev }, pick(r), { start: r.start, end: Math.max(r.start, this.now()), n: r.count });
        if (this.ck) rec.ck = 1;
        SUMS.forEach((k) => { rec[k] = k === 'km' || k === 'l' || k === 'cost' ? round(rec[k], 4) : rec[k]; });
        this.routes.push(rec);
        while (this.routes.length > ROUTES_KEEP) this.routes.shift();
        this._write(path.join(this.dir, 'routes.json'), this.routes);
        this.route = Object.assign(blank(), { on: false, start: null, last: rec, count: r.count });
        this.ver++; this.dirty = true;
        this.save(true);
        return rec;
    }

    /* ---------------- fill-ups (refuel.js finds them) ---------------- */

    /** A new fill-up: kept, the fuel since the last one starts again. */
    addRefuel(rec) {
        rec.rv = ++this.rev;
        if (this.ck) rec.ck = 1;
        this.refuels.push(rec);
        while (this.refuels.length > REFUELS_KEEP) this.refuels.shift();
        this.fill = blank();
        this._writeRefuels();
        this.ver++; this.dirty = true;
        this.save(true);
        return rec;
    }

    /** A fill-up's litres / money changed (the level still rising, or the phone's receipt). */
    updateRefuel(id, ch) {
        const r = this.refuels.find((x) => x.id === id);
        if (!r) return null;
        Object.keys(ch).forEach((k) => { if (ch[k] !== undefined) r[k] = ch[k]; });
        r.rv = ++this.rev;
        this._writeRefuels();
        this.ver++; this.dirty = true;
        this.save(true);
        return r;
    }

    _writeRefuels() { this._write(path.join(this.dir, 'refuels.json'), this.refuels); }

    /* ---------------- the phone's changes (sync.js) ---------------- */

    /** The phone deleted a record: gone here too; a trip's totals leave its days. true when something went. */
    deleteRecord(kind, id) {
        let gone = false;
        if (kind === 'trip') {
            // (looked for in every month: an id made before the true time was known names another moment)
            gone = this._monthKeys(true).some((k) => {
                const list = this._month(k), i = list.findIndex((tr) => idOf('trip', tr) === id);
                if (i < 0) return false;
                const tr = list.splice(i, 1)[0];
                this._writeMonth(k);
                this._unday(tr);
                return true;
            });
        } else if (kind === 'route') {
            const i = this.routes.findIndex((r) => idOf('route', r) === id);
            if (i >= 0) {
                this.routes.splice(i, 1);
                this._write(path.join(this.dir, 'routes.json'), this.routes);
                if (this.route.last && idOf('route', this.route.last) === id) this.route.last = this.routes[this.routes.length - 1] || null;
                gone = true;
            }
        } else if (kind === 'refuel') {
            const i = this.refuels.findIndex((r) => r.id === id);
            if (i >= 0) {
                this.refuels.splice(i, 1);
                this._writeRefuels();
                if (this.refuelOpen && this.refuelOpen.id === id) this.refuelOpen = null;
                gone = true;
            }
        }
        if (gone) { this.ver++; this.dirty = true; this.save(true); }
        return gone;
    }

    /** A trip's totals out of the days it ran in, its count from its first. */
    _unday(tr) {
        this.split(tr).forEach((p, i) => {
            const d = this.days[p.k];
            if (!d) return;
            SUMS.forEach((s) => { d[s] = Math.max(0, (d[s] || 0) - p[s]); });
            if (i === 0 && d.n > 0) d.n--;
        });
    }

    /**
     * A trip by its days, the first one first: [{ k, start, end, km, l, cost, driveMs, idleMs }]. Over midnight: its own
     * parts, else (written before 2.1.1) shared out by time.
     */
    split(tr) {
        const out = [], span = Math.max(1, tr.end - tr.start), own = tr.parts && Object.keys(tr.parts).length > 0 ? tr.parts : null;
        let a = tr.start, k = dayKey(a);
        for (let i = 0; i < 400; i++) {
            const next = keyTime(keyPlus(k, 1)), b = Math.min(next, tr.end), only = i === 0 && b >= tr.end;
            const p = only ? pick(tr) : own ? pick(own[k]) : {};
            if (!only && !own) SUMS.forEach((s) => { p[s] = (tr[s] || 0) * (b - a) / span; });
            out.push(Object.assign(p, { k, start: a, end: b }));
            if (next >= tr.end) break;
            a = next; k = keyPlus(k, 1);
        }
        return out;
    }

    /* ---------------- the true time (clock.js) ---------------- */

    /**
     * The true time became known: every time written by the head unit's own clock (no ck) moves by skew ms. shift: how
     * far the local time of day moved by it (zone included): the days' totals were counted by that one, so they stay
     * unless whole days were wrong. Interrupted, it goes on at the next start (each record has its own ck).
     */
    adopt(skew, shift) {
        if (this.ck) return false;
        const mv = (o, keys) => { keys.forEach((k) => { if (o && isNum(o[k])) o[k] += skew; }); return o; };
        const days = Math.round((shift || 0) / DAY);
        const reKey = (o) => { const out = {}; Object.keys(o).forEach((k) => { out[days ? keyPlus(k, days) : k] = o[k]; }); return out; };
        let n = 0;
        const one = (kind, r, keys) => {
            if (!r || r.ck) return r;
            r.id = idOf(kind, r);
            mv(r, keys);
            if (r.parts) r.parts = reKey(r.parts);
            r.ck = 1;
            n++;
            return r;
        };
        // the trips: some may belong to another month now
        const was = this._monthKeys(true), all = {};
        was.forEach((m) => this._month(m).forEach((tr) => { const r = one('trip', tr, ['start', 'end']); all[r.id] = r; }));
        const months = {};
        Object.keys(all).forEach((id) => { const m = monthKey(all[id].start); (months[m] || (months[m] = [])).push(all[id]); });
        was.forEach((m) => { if (!months[m]) months[m] = []; });
        Object.keys(months).forEach((m) => { this.months[m] = months[m].sort((a, b) => a.start - b.start); });
        // (the later months first: a trip moved on is in its new file before it leaves the old one)
        Object.keys(months).sort().reverse().forEach((m) => this._writeMonth(m));
        const last = this.route.last;
        this.routes.forEach((r) => one('route', r, ['start', 'end']));
        if (last) one('route', last, ['start', 'end']);
        this._write(path.join(this.dir, 'routes.json'), this.routes);
        this.refuels.forEach((r) => one('refuel', r, ['at', 'prevAt']));
        this._writeRefuels();
        mv(this.tripA, ['since']);
        mv(this.tripA.prev, ['since', 'until']);
        if (this.route.on) mv(this.route, ['start']);
        mv(this.cur, ['start', 'end']);
        if (this.cur && this.cur.parts) this.cur.parts = reKey(this.cur.parts);
        mv(this.tankBase, ['at']);
        mv(this.refuelOpen, ['until']);
        this.prices.forEach((p) => mv(p, ['at']));
        if (days) this.days = reKey(this.days);
        this.last = null;
        this.speedAt = this.speedAt ? this.speedAt + skew : 0;
        this.ck = true;
        this.ver++; this.dirty = true;
        this.save(true);
        this.log.info('fuel log: ' + n + ' records moved to the true time (' + (skew / 60000).toFixed(1) + ' min)' + (days ? ', the days by ' + days : ''));
        return true;
    }

    /**
     * The head unit's clock was set anew and clock.js followed by delta: the records stay (they were right), the trip
     * going on keeps its length.
     */
    clockStep(delta) {
        const now = this.now(), c = this.cur;
        this.last = null;
        this.speedAt = 0;
        if (c) {
            // its start from before the change is right, from after it moves: the one that fits how long it has run
            const ran = c.driveMs + c.idleMs, a = now - c.start, b = a - delta;
            if (b >= 0 && (a < 0 || Math.abs(b - ran) < Math.abs(a - ran))) c.start += delta;
            if (Math.abs(now - c.end - delta) < Math.abs(now - c.end)) c.end += delta;
            c.end = Math.max(c.start, Math.min(c.end, now));
        }
        if (this.refuelOpen) this.refuelOpen.until = Math.min(this.refuelOpen.until, now + END_MS);
        this.ver++; this.dirty = true;
        this.save(true);
    }

    /** The phone's receipt for a fill-up: its litres, money, price. */
    editRefuel(id, e) {
        const ch = {};
        if (isNum(e.l) && e.l > 0) ch.l = e.l;
        if (isNum(e.cost) && e.cost >= 0) ch.cost = e.cost;
        if (isNum(e.perL) && e.perL > 0) ch.perL = e.perL;
        if (e.paid) ch.paid = true;
        return this.updateRefuel(id, ch);
    }

    /**
     * What sync.js has to send: every record written after rev `since` (an older one without rv counts as 0), oldest
     * write first, at most n. -> { trips, routes, refuels, top (the highest rv in it), more }
     */
    pending(since, n) {
        const all = [];
        this._monthKeys(true).forEach((m) => this._month(m).forEach((tr) => { if ((tr.rv || 0) > since) all.push(['trips', 'trip', tr]); }));
        this.routes.forEach((r) => { if ((r.rv || 0) > since) all.push(['routes', 'route', r]); });
        this.refuels.forEach((r) => { if ((r.rv || 0) > since) all.push(['refuels', 'refuel', r]); });
        all.sort((a, b) => (a[2].rv || 0) - (b[2].rv || 0));
        const out = { trips: [], routes: [], refuels: [], top: since, more: all.length > n };
        all.slice(0, n).forEach((x) => {
            out[x[0]].push(Object.assign({}, x[2], { id: idOf(x[1], x[2]) }));
            out.top = Math.max(out.top, x[2].rv || 0);
        });
        return out;
    }

    /** How many records wait to be sent. */
    pendingCount(since) { const p = this.pending(since, 1e9); return p.trips.length + p.routes.length + p.refuels.length; }

    /* ---------------- asking ---------------- */

    /** A day's totals: { km, l, cost, driveMs, idleMs, n } (zeros for a day without driving). */
    day(k) { return Object.assign(blank(), { n: 0 }, this.days[k] || {}); }

    /** The totals of the days from key a to key b (both included). days: how many of them had driving. */
    sum(a, b) {
        const out = Object.assign(blank(), { n: 0, days: 0 });
        Object.keys(this.days).forEach((k) => {
            if (k < a || k > b) return;
            const d = this.days[k];
            add(out, d);
            out.n += d.n || 0;
            if (d.km > 0.05 || d.l > 0.01) out.days++;
        });
        return out;
    }

    /**
     * A period: kind 'week' (from weekStart: 0 Sunday, 1 Monday), 'month', 'year'; back = how many before this one.
     * -> { from, to (day keys), days: [day key ...], label parts }
     */
    period(kind, back, weekStart) {
        const n = parts(this.now()), mon = (y, m) => { const d = new Date(Date.UTC(y, m, 1)); return keyOf(d.getUTCFullYear(), d.getUTCMonth(), 1); };
        let from, to;
        if (kind === 'week') {
            const ws = weekStart === 1 ? 1 : 0;
            from = keyPlus(keyOf(n.y, n.m, n.d), -((n.wd - ws + 7) % 7) - 7 * (back || 0));
            to = keyPlus(from, 6);
        } else if (kind === 'month') {
            from = mon(n.y, n.m - (back || 0));
            to = keyPlus(mon(n.y, n.m - (back || 0) + 1), -1);
        } else {
            from = (n.y - (back || 0)) + '-01-01';
            to = (n.y - (back || 0)) + '-12-31';
        }
        const days = [];
        for (let k = from; k <= to; k = keyPlus(k, 1)) days.push(k);
        return { kind, from, to, days, a: keyTime(from), b: keyTime(to) };
    }

    /**
     * A trip as the lists show it: itself, and for each day it went on into after midnight that day's part (carry: true,
     * from: the trip's start). Newest first.
     */
    _rows(tr) {
        const p = this.split(tr);
        return p.slice(1).reverse().map((x, i) => Object.assign({ id: tr.id, carry: true, from: tr.start, live: !!tr.live && i === 0 }, x)).concat([tr]);
    }

    /** The trips of day k, newest first; the one going on (live: true) and the part after midnight of one before included. */
    tripsOf(k) {
        const months = [keyPlus(k, -1).slice(0, 7), k.slice(0, 7)].filter((m, i, a) => a.indexOf(m) === i);
        const list = [];
        months.forEach((m) => this._month(m).forEach((tr) => { if (dayKey(tr.start) <= k && dayKey(tr.end) >= k) list.push(tr); }));
        if (this.cur) list.push(Object.assign({ live: true }, this.cur));
        const out = [];
        list.reverse().forEach((tr) => this._rows(tr).forEach((r) => { if (dayKey(r.start) === k) out.push(r); }));
        return out;
    }

    /** The latest trips, newest first (the one going on first): at most n rows, from the months with driving. */
    recent(n) {
        const out = [];
        if (this.cur) out.push.apply(out, this._rows(Object.assign({ live: true }, this.cur)));
        this._monthKeys().some((m) => {
            const l = this._month(m);
            for (let i = l.length - 1; i >= 0 && out.length < n; i--) out.push.apply(out, this._rows(l[i]));
            return out.length >= n;
        });
        return out;
    }

    /** Routes, newest first, the one going on first (live: true). */
    routeList(n) {
        const out = [];
        if (this.route.on) out.push(Object.assign({ live: true, end: this.now(), n: this.route.count }, pick(this.route), { start: this.route.start }));
        for (let i = this.routes.length - 1; i >= 0 && out.length < (n || 1e9); i--) out.push(this.routes[i]);
        return out;
    }

    /** The routes that started on day k, newest first. */
    routesOf(k) { return this.routeList().filter((r) => dayKey(r.start) === k); }

    /** The first day with driving, or null. */
    firstDay() { const k = Object.keys(this.days).sort()[0]; return k || null; }
}

module.exports = { Ledger, dayKey, monthKey, keyTime, keyPlus, blank, add, idOf, END_MS, MAX_DT, SAVE_MS, PRICE_PER_L, L_PER_GAL, DAY };
