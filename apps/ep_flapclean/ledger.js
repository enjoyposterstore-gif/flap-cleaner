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
 * Every date is the car's local time (the kit sets TZ from the cluster's clock: kit/carclock.js).
 */
const fs = require('fs');
const path = require('path');

const END_MS = 10 * 60000;
const MAX_DT = 5000;
const SAVE_MS = 60000;
const SPEED_STALE_MS = 5000;
const MOVING_KMH = 2;
const ROUTES_KEEP = 2000;
const PRICES_KEEP = 100;
const L_PER_GAL = 3.785411784;
const PRICE_PER_L = 4.5 / L_PER_GAL;            // a new install: $4.50 a gallon
const DAY = 86400000;

const isNum = (x) => typeof x === 'number' && isFinite(x);
const pad = (n) => (n < 10 ? '0' : '') + n;
const dayKey = (t) => { const d = new Date(t); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); };
const monthKey = (t) => dayKey(t).slice(0, 7);
/** 'YYYY-MM-DD' -> local midnight (ms) */
const keyTime = (k) => new Date(Number(k.slice(0, 4)), Number(k.slice(5, 7)) - 1, Number(k.slice(8, 10))).getTime();
const round = (x, d) => Math.round(x * Math.pow(10, d)) / Math.pow(10, d);
const blank = () => ({ km: 0, l: 0, cost: 0, driveMs: 0, idleMs: 0 });
const SUMS = ['km', 'l', 'cost', 'driveMs', 'idleMs'];
function add(a, d) { SUMS.forEach((k) => { a[k] = (a[k] || 0) + (d[k] || 0); }); return a; }
const pick = (o) => { const r = {}; SUMS.forEach((k) => { r[k] = o && isNum(o[k]) ? o[k] : 0; }); return r; };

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
        const days = readJson(path.join(this.dir, 'days.json'), {}) || {};
        this.days = {};
        Object.keys(days).forEach((k) => { if (/^\d{4}-\d\d-\d\d$/.test(k) && days[k]) this.days[k] = Object.assign(pick(days[k]), { n: isNum(days[k].n) ? days[k].n : 0 }); });
        const routes = readJson(path.join(this.dir, 'routes.json'), []);
        this.routes = Array.isArray(routes) ? routes.filter((r) => r && isNum(r.start) && isNum(r.end)) : [];
        this.months = {};                                   // 'YYYY-MM' -> that month's finished trips (read when asked)
        this.last = null;                                   // the last sample's time (not kept: a restart counts no gap)
        this.speedAt = 0;
        this.odoBase = null;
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
            this.cur = Object.assign(blank(), { start: now, end: now, vmax: 0, noFuelMs: 0, odo0: isNum(x.odo) ? x.odo : null, odo1: null, tank0: isNum(x.tank) ? x.tank : null, tank1: null });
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
        if (this.route.on) add(this.route, d);
        if (this.cur) { add(this.cur, d); if (v > this.cur.vmax) this.cur.vmax = v; }
        add(this._day(now), d);
        this.ver++;
        this.dirty = true;
        return { started, ended };
    }

    _day(t) {
        const k = dayKey(t);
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
        const tr = { start: c.start, end: c.end, km: round(c.km, 3), l: round(c.l, 4), cost: round(c.cost, 4), driveMs: c.driveMs, idleMs: c.idleMs,
            vmax: round(c.vmax || 0, 1), noFuelMs: c.noFuelMs || 0, odo0: c.odo0, odo1: c.odo1, tank0: c.tank0, tank1: c.tank1 };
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
            v: 1, tripA: this.tripA, route: this.route, cur: this.cur, perL: this.perL, prices: this.prices, flowK: this.flowK,
            odo: this.odo, tank: this.tank, range: this.range,
        });
        this._write(path.join(this.dir, 'days.json'), this.days);
        return true;
    }

    /* ---------------- buttons ---------------- */

    setPrice(perL) {
        if (!isNum(perL) || perL <= 0) return;
        this.perL = round(perL, 6);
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
        const r = this.route, rec = Object.assign(pick(r), { start: r.start, end: this.now(), n: r.count });
        SUMS.forEach((k) => { rec[k] = k === 'km' || k === 'l' || k === 'cost' ? round(rec[k], 4) : rec[k]; });
        this.routes.push(rec);
        while (this.routes.length > ROUTES_KEEP) this.routes.shift();
        this._write(path.join(this.dir, 'routes.json'), this.routes);
        this.route = Object.assign(blank(), { on: false, start: null, last: rec, count: r.count });
        this.ver++; this.dirty = true;
        this.save(true);
        return rec;
    }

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
        const now = new Date(this.now());
        let a, b;
        if (kind === 'week') {
            const ws = weekStart === 1 ? 1 : 0, off = (now.getDay() - ws + 7) % 7;
            a = new Date(now.getFullYear(), now.getMonth(), now.getDate() - off - 7 * (back || 0));
            b = new Date(a.getFullYear(), a.getMonth(), a.getDate() + 6);
        } else if (kind === 'month') {
            a = new Date(now.getFullYear(), now.getMonth() - (back || 0), 1);
            b = new Date(a.getFullYear(), a.getMonth() + 1, 0);
        } else {
            a = new Date(now.getFullYear() - (back || 0), 0, 1);
            b = new Date(a.getFullYear(), 11, 31);
        }
        const days = [];
        for (let d = new Date(a); d <= b; d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)) days.push(dayKey(d.getTime()));
        return { kind, from: dayKey(a.getTime()), to: dayKey(b.getTime()), days, a: a.getTime(), b: b.getTime() };
    }

    /** The trips of day k, newest first; the one going on (live: true) included when it started that day. */
    tripsOf(k) {
        const list = this._month(k.slice(0, 7)).filter((tr) => dayKey(tr.start) === k);
        const out = list.slice().reverse();
        if (this.cur && dayKey(this.cur.start) === k) out.unshift(Object.assign({ live: true }, this.cur));
        return out;
    }

    /** The latest trips, newest first (the one going on first): at most n, from the months with driving. */
    recent(n) {
        const out = [];
        if (this.cur) out.push(Object.assign({ live: true }, this.cur));
        const months = {};
        Object.keys(this.days).forEach((k) => { months[k.slice(0, 7)] = true; });
        Object.keys(months).sort().reverse().some((m) => {
            const l = this._month(m);
            for (let i = l.length - 1; i >= 0 && out.length < n; i--) out.push(l[i]);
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

module.exports = { Ledger, dayKey, monthKey, keyTime, blank, add, END_MS, MAX_DT, SAVE_MS, PRICE_PER_L, L_PER_GAL, DAY };
