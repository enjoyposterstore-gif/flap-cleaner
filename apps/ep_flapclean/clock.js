'use strict';
/**
 * clock.js - the true time and the car's local days.
 *
 * The head unit's own clock can be wrong: on the owner's G20 it runs 10 h 26 min 22 s behind UTC, always by the same
 * amount. The kit (carclock.js) takes it as UTC and makes the offset up from the cluster's time (here UTC+2:30), so
 * the hours shown were right to a few minutes, but every time kept and sent was 10 h 26 min too early.
 *
 *   skew   what to add to Date.now() for the true time: from the CRM's answer to a sync ({ now, zone }), kept in
 *          clock.json, checked again at each sync. The round trip's middle is the moment it stands for.
 *   zone   the CRM's table of the local time (California): [[from this ms on, minutes east of UTC], ...]. A day, a
 *          week and a month are its; no rules of summer time here.
 *
 * Until the first sync the true time is not known (known false): then the local time of day is the cluster's, to the
 * second (fixed), as the driver reads it on the dashboard. Once known, the cluster's time is only a guard: the head
 * unit's clock set anew without internet shows as a jump between the two, and skew follows it (kombi()).
 *
 *   const clock = new CarClock({ dir, log });
 *   clock.now()                       the true time (ms); the head unit's own while not known
 *   clock.server(now, t0, t1, zone)   the CRM's time, asked at t0, answered at t1 (head unit's clock)
 *   clock.kombi(v)                    the cluster's statusShowTimeDate
 *   clock.onStep = (s) => {}          { first, skew, shift } the time became known, or { delta } the clock was set anew
 *
 *   parts(t), midnight(y, m, d)       the local time of t; the local midnight of a day (over- and underflow as Date's)
 */
const fs = require('fs');
const path = require('path');

const DAY = 86400000;
const MAX_RTT_MS = 60000;
const STEP_MS = 5000;                // a smaller correction is no step: nothing else has to know
const AGREE_MS = 4 * 60000;          // the cluster within this of the time here: the same
const QUARTER = 900000;
const ZONE_NEAR_MS = 2 * 60000;      // a jump this near whole quarter hours is the cluster's time zone, not a clock
const JUMP_SPAN_MS = 90000;          // a jump must last this long, the same all along
const YEAR_2025 = 1735689600000;

const isNum = (x) => typeof x === 'number' && isFinite(x);
/** into (-12 h, 12 h] */
const wrap = (d) => { const r = ((d % DAY) + DAY) % DAY; return r > DAY / 2 ? r - DAY : r; };

/* ---------------- the local time ---------------- */

let table = null;                    // the CRM's zone
let fixed = null;                    // ms east of the head unit's clock, from the cluster (while the time is not known)

function goodTable(at) {
    return Array.isArray(at) && at.length > 0 && at.length < 200 &&
        at.every((x, i) => Array.isArray(x) && isNum(x[0]) && isNum(x[1]) && Math.abs(x[1]) <= 840 && (i === 0 || x[0] > at[i - 1][0]));
}

/** ms east of UTC at t; without a zone the process's own (the kit's carclock.js). */
function offsetMs(t) {
    if (table) {
        let m = table[0][1];
        for (let i = 1; i < table.length && table[i][0] <= t; i++) m = table[i][1];
        return m * 60000;
    }
    if (fixed !== null) return fixed;
    return -new Date(t).getTimezoneOffset() * 60000;
}

/** The local time of t: { y, m (0-11), d, wd (0 Sunday), h, mi } */
function parts(t) {
    const d = new Date(t + offsetMs(t));
    return { y: d.getUTCFullYear(), m: d.getUTCMonth(), d: d.getUTCDate(), wd: d.getUTCDay(), h: d.getUTCHours(), mi: d.getUTCMinutes() };
}

function midnight(y, m, d) {
    const u = Date.UTC(y, m, d), t = u - offsetMs(u);
    return u - offsetMs(t);
}

/* ---------------- the true time ---------------- */

class CarClock {
    /** o = { dir, log, sys (the head unit's clock) } */
    constructor(o) {
        this.file = path.join(o.dir, 'clock.json');
        this.log = o.log || { info() {}, warn() {} };
        this.sys = o.sys || Date.now;
        this.onStep = null;
        let s = {};
        try { s = JSON.parse(fs.readFileSync(this.file, 'utf8')) || {}; } catch (e) { /* first run */ }
        const known = isNum(s.skew) && !!s.zone && goodTable(s.zone.at);
        this.s = {
            skew: known ? s.skew : 0, zone: known ? s.zone : null, rtt: isNum(s.rtt) ? s.rtt : MAX_RTT_MS,
            at: isNum(s.at) ? s.at : 0,                         // the true time of the last answer
            first: known && s.first && isNum(s.first.skew) ? s.first : null,   // how the times before it was known move
            fixed: isNum(s.fixed) ? s.fixed : null,
            bias: isNum(s.bias) ? s.bias : 0,                   // the cluster's clock ahead of the true local time
        };
        this.known = known;
        this.seen = null;            // the cluster's last reading: { tod, at (head unit's clock) }
        this.jump = null;            // { d, since, n }
        table = known ? this.s.zone.at : null;
        fixed = known ? null : this.s.fixed;
    }

    _save() {
        const tmp = this.file + '.' + process.pid + '.tmp';
        try { fs.writeFileSync(tmp, JSON.stringify(this.s)); fs.renameSync(tmp, this.file); } catch (e) { this.log.warn('clock: save: ' + e.message); }
    }

    now() { return this.sys() + this.s.skew; }
    /** a time the head unit's clock gave (the fault cleaner's records) as the true one */
    fromSys(t) { return t + this.s.skew; }
    get skew() { return this.s.skew; }

    /** The CRM's answer. Returns 'first', 'step', 'same' or null (not usable). */
    server(serverNow, t0, t1, zone) {
        const rtt = t1 - t0;
        if (!isNum(serverNow) || serverNow < YEAR_2025 || !(rtt >= 0) || rtt > MAX_RTT_MS) return null;
        const good = zone && goodTable(zone.at);
        if (!this.known && !good) return null;
        const skew = Math.round(serverNow - (t0 + t1) / 2), diff = skew - this.s.skew, sys = this.sys();
        const before = sys + offsetMs(sys);
        let what = 'same';
        if (good) {
            this.s.zone = { name: String(zone.name || '').slice(0, 40), at: zone.at };
            table = zone.at;
            fixed = null;
        }
        if (!this.known) {
            this.known = true;
            this.s.skew = skew; this.s.rtt = rtt;
            const shift = sys + skew + offsetMs(sys + skew) - before;
            this.s.first = { skew, shift };
            what = 'first';
            this.log.info('clock: the true time from the CRM: the head unit\'s clock is ' + (skew / 60000).toFixed(1) + ' min behind; local days as ' + this.s.zone.name);
        } else if (Math.abs(diff) > rtt / 2 + this.s.rtt / 2 + 2000) {
            this.s.skew = skew; this.s.rtt = rtt;
            what = 'step';
            if (Math.abs(diff) > STEP_MS) this.log.info('clock: the head unit\'s clock was set anew: ' + (skew / 60000).toFixed(1) + ' min behind now');
        } else if (rtt < this.s.rtt) {
            // the same, measured better
            this.s.skew = skew; this.s.rtt = rtt;
        }
        this.s.at = serverNow;
        this.jump = null;
        if (this.seen && sys - this.seen.at >= 0 && sys - this.seen.at < 30000) this.s.bias = Math.abs(this._ahead(this.seen)) < QUARTER ? this._ahead(this.seen) : 0;
        this._save();
        if (this.onStep && what === 'first') this.onStep({ first: true, skew: this.s.first.skew, shift: this.s.first.shift });
        else if (this.onStep && what === 'step' && Math.abs(diff) > STEP_MS) this.onStep({ first: false, delta: diff });
        return what;
    }

    /** how far the cluster's time of day is ahead of the local time here */
    _ahead(k) {
        const t = k.at + this.s.skew;
        return wrap(k.tod - (t + offsetMs(t)));
    }

    /** The cluster's time (the fields as kit/carclock.js reads them). */
    kombi(v) {
        const st = v && v.statusDisplayClockTimeDate;
        if (typeof st !== 'number' || st === 15 || st % 2 !== 1 || !(v.displayHour < 24 && v.displayMinute < 60)) return;
        const tod = ((v.displayHour * 60 + v.displayMinute) * 60 + (v.displaySecond < 60 ? v.displaySecond : 30)) * 1000, sys = this.sys();
        this.seen = { tod, at: sys };
        if (!this.known) {
            let off = wrap(tod - sys);
            if (off < -10.5 * 3600000) off += DAY;             // UTC+12 to +14 is lived in, UTC-12 and -11 hardly
            if (this.s.fixed !== null && Math.abs(wrap(off - this.s.fixed)) < 60000) return;
            this.s.fixed = fixed = off;
            this._save();
            return;
        }
        const d = wrap(this._ahead(this.seen) - this.s.bias);
        if (Math.abs(d) <= AGREE_MS) { this.jump = null; return; }
        const j = this.jump;
        if (!j || Math.abs(wrap(d - j.d)) > 62000 || sys < j.since) { this.jump = { d, since: sys, n: 1 }; return; }
        j.n++;
        if (j.n < 4 || sys - j.since < JUMP_SPAN_MS) return;
        const off = Math.abs(d) % QUARTER;
        if (Math.min(off, QUARTER - off) <= ZONE_NEAR_MS) return;   // another time zone on the cluster: the CRM's counts
        let delta = d;
        while (this.now() + delta < this.s.at - AGREE_MS) delta += DAY;
        this.s.skew += delta;
        this.s.rtt = MAX_RTT_MS;                                // the next answer measures it properly
        this.jump = null;
        this._save();
        this.log.info('clock: the cluster\'s time says the head unit\'s clock was set anew: ' + (this.s.skew / 60000).toFixed(1) + ' min behind now');
        if (this.onStep) this.onStep({ first: false, delta });
    }
}

/** for the tests: no zone from anywhere */
function reset() { table = null; fixed = null; }

module.exports = { CarClock, parts, midnight, offsetMs, reset, DAY };
