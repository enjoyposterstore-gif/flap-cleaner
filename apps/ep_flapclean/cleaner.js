'use strict';
/**
 * cleaner.js - finds the lower radiator blind faults (13822A, 138204: "Lower radiator blind: Control deviation
 * detected") in the engine unit (DME, diagnostic address 0x12) and clears them, the way Fault Scanner talks to the
 * car (kit/runtime/diag.js: UDS over the head unit's TASU transport).
 *
 *   Read  : 19 02 FF to the engine unit (physical): every stored fault with its status. A code counts as stored when
 *           its status has one of the bits failed now / this cycle / pending / confirmed / since the last clear /
 *           warning lamp (0xAF); "not tested yet" alone (0x50) is no fault. No answer: once, the same request to every
 *           unit at once (functional, as Fault Scanner scans) finds the unit that holds the codes.
 *   Clear : a ladder, from the gentlest step down, stopping at the first the unit takes (54):
 *             code    : 14 <code> to the unit (ISO 14229 ClearDiagnosticInformation with the code as groupOfDTC);
 *                       refused for its session or conditions: once more in the extended session (10 03, then back
 *                       to 10 01; never with the engine running);
 *             codeAll : 14 <code> to every unit at once (functional; a unit without the code keeps its memory);
 *             unit    : 14 FF FF FF to the unit: its whole memory (as Fault Scanner clears one unit);
 *             all     : 14 FF FF FF to every unit at once, then to the unit alone if it did not confirm: Fault
 *                       Scanner's Clear all. The engine units of some cars (this G20's) take no other clear: they
 *                       answer every other step with 7F 14 22 "conditions not correct".
 *           How far down it may go is the setting "If the engine unit won't clear just these codes": off (codes
 *           only), unit, all (default). The step that worked is remembered for 24 h: meanwhile the ladder starts there.
 *           Then read again: a code back at once after a clear the unit took is active right now (the flap's motor or
 *           its linkage still fails its test): reported.
 *
 * Every request goes through a guard (o.canSend(reason), Stop all): the moment either says no, the check ends where
 * it is (only a return to the default session, 10 01, still goes out).
 *
 * Kept in data/flapclean.json: the step that worked, the units that hold the codes, the last 40 checks.
 */
const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');
const { parseDtcReply, NRC } = require('./kit/diag');

const CODES = ['13822A', '138204'];
const TEXTS = {
    '13822A': 'Lower radiator blind: control deviation',
    '138204': 'Lower radiator blind: control deviation',
};
const DME = 0x12;
const READ = [0x02, 0xFF];
const STORED = 0xAF;
const RETRY_NRC = [0x22, 0x33, 0x7E, 0x7F];
const KEEP = 40;
const METHOD_RETRY_MS = 24 * 3600000;
const STEPS = ['code', 'codeAll', 'unit', 'all'];
const DEEPEST = { off: 1, unit: 2, all: 3 };   // the setting "fallback": the last step allowed
const SETTLE_MS = 1500;

const hex = (n, w) => n.toString(16).toUpperCase().padStart(w || 2, '0');
const bytesOf = (code) => [0, 2, 4].map((i) => parseInt(code.slice(i, i + 2), 16));
const nrcText = (n) => NRC[n] || 'NRC ' + hex(n);
const said = (r) => (!r ? 'no answer' : r[0] === 0x54 ? 'cleared' : r[0] === 0x7F ? nrcText(r[2]) : 'reply ' + r.map((b) => hex(b)).join(''));
/** Why a clear was not taken, in words. */
const describe = (r, whole) => (!r ? (whole ? 'no answer to the whole clear' : 'no answer')
    : r[0] !== 0x7F ? 'reply ' + r.map((b) => hex(b)).join('')
        : r[2] === 0x22 ? (whole ? 'whole clear refused now (conditions not correct)' : 'refused now (conditions not correct)')
            : r[2] === 0x31 && !whole ? 'cannot clear single codes' : (whole ? 'whole clear: ' : '') + nrcText(r[2]));
const dayOf = (t) => { const d = new Date(t); return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate(); };

class Cleaner extends EventEmitter {
    /**
     * o.getDiag(): resolves with the diagnostic link (kit/runtime/diag.js Diag, init done)
     * o.settings: get('fallback') 'all' (default) | 'unit' | 'off'
     * o.dataDir, o.log; o.sleep(ms) and o.now() for the tests
     */
    constructor(o) {
        super();
        this.getDiag = o.getDiag;
        this.settings = o.settings;
        this.log = o.log;
        this.now = o.now || Date.now;
        this.sleep = o.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
        this.settleMs = o.settleMs || SETTLE_MS;
        // the engine running: no extended session (10 03) for the engine unit, its clear goes to every unit instead
        this.engineRunning = o.engineRunning || (() => false);
        // may this check send now (main.js: the ignition on, or just switched off; a press of the button)
        this.canSend = o.canSend || (() => true);
        this.file = path.join(o.dataDir, 'flapclean.json');
        this.s = { units: [DME], method: null, methodAt: 0, history: [], last: null, total: 0, day: '', today: 0, checks: 0 };
        try { Object.assign(this.s, JSON.parse(fs.readFileSync(this.file, 'utf8'))); } catch (e) { /* first start */ }
        if (!Array.isArray(this.s.units) || !this.s.units.length) this.s.units = [DME];
        if (!Array.isArray(this.s.history)) this.s.history = [];
        this.busy = false;
        this.phase = '';
        this.queued = null;
        this.current = null;
        this.stopped = false;           // Stop all (kit/runtime/panic.js): nothing is sent until it ends
        this.lastRunAt = 0;             // this start's last check (the timer counts from it)
        this.lastEndAt = 0;             // when it ended (the start's every-second clearing counts from it)
        this.discovered = false;        // every unit asked once this start
    }

    /** A new day (the car's clock): today's count starts at 0. */
    _day(t) {
        if (this.s.day !== dayOf(t)) { this.s.day = dayOf(t); this.s.today = 0; }
    }

    /** What the page and the widget show. */
    view() {
        const s = this.s;
        this._day(this.now());
        return { busy: this.busy, phase: this.phase, last: s.last, history: s.history, total: s.total, today: s.today,
            checks: s.checks, method: s.method, units: s.units, lastRunAt: this.lastRunAt };
    }

    _changed(phase) {
        if (phase !== undefined) this.phase = phase;
        this.emit('change');
    }

    _save() {
        const tmp = this.file + '.' + process.pid + '.tmp';
        try { fs.writeFileSync(tmp, JSON.stringify(this.s)); fs.renameSync(tmp, this.file); } catch (e) { this.log.warn('flapclean: save: ' + e); }
    }

    /** One check (and clear) now; while one runs, the next is queued (one at most). Resolves with its record. */
    run(reason) {
        if (this.stopped) { this.log.info('flapclean: ' + reason + ': Stop all is on, nothing sent'); return Promise.resolve(null); }
        if (!this.canSend(reason)) { this.log.info('flapclean: ' + reason + ': not now (ignition off), nothing sent'); return Promise.resolve(null); }
        if (this.busy) {
            this.queued = reason;           // (the latest ask: an engine switched off during a check is the one to do)
            return this.current;
        }
        this.busy = true;
        this.lastRunAt = this.now();
        this._changed('Reading the engine unit...');
        this.current = this._run(reason).catch((e) => {
            if (e && e.stop) return this._record({ reason, result: 'stopped', note: e.message });
            this.log.warn('flapclean: ' + reason + ': ' + (e && e.stack || e));
            return this._record({ reason, result: 'error', note: String(e && e.message || e) });
        }).then((rec) => {
            this.busy = false;
            this.lastEndAt = this.now();
            this._changed('');
            const next = this.queued;
            this.queued = null;
            if (next && !this.stopped) setTimeout(() => this.run(next), 0);
            return rec;
        });
        return this.current;
    }

    /** The link, every request checked first: Stop all or the ignition off ends the check (throws { stop }). */
    _guard(diag, reason) {
        const self = this;
        const check = (sid, data) => {
            if (sid === 0x10 && data && data[0] === 0x01) return;          // back to the default session: always
            const why = self.stopped ? 'Stopped: Stop all' : !self.canSend(reason) ? 'Stopped: ignition off' : null;
            if (why) { const e = new Error(why); e.stop = true; throw e; }
        };
        return {
            p: diag.p, error: diag.error,
            physical(addr, sid, data) { check(sid, data); return diag.physical.apply(diag, arguments); },
            functional(sid, data) { check(sid, data); return diag.functional.apply(diag, arguments); },
        };
    }

    async _run(reason) {
        const raw = await this.getDiag();
        if (!raw || !raw.p) return this._record({ reason, result: 'nolink', note: 'No diagnostic link' + (raw && raw.error ? ': ' + raw.error : '') });
        const diag = this._guard(raw, reason);
        this.s.checks++;
        const before = await this._read(diag, true);
        if (!before.answered.length) return this._record({ reason, result: 'noanswer', note: 'No answer from the engine unit (ignition on?)' });
        const found = CODES.filter((c) => before.at[c].length);
        if (!found.length) return this._record({ reason, result: 'clean', other: before.other });
        this.log.info('flapclean: ' + reason + ': found ' + found.map((c) => c + ' (' + before.at[c].map((x) => hex(x.addr) + ' status ' + hex(x.status)).join(', ') + ')').join(', '));

        // the ladder (see the top): from the remembered step, else from the gentlest; down to the one allowed
        const fallback = this.settings.get('fallback') || 'all';
        const deepest = DEEPEST[fallback] !== undefined ? DEEPEST[fallback] : DEEPEST.all;
        const known = STEPS.indexOf(this.s.method);
        const from = known >= 0 && known <= deepest && this.now() - this.s.methodAt < METHOD_RETRY_MS ? known : 0;
        const holders = {};
        found.forEach((c) => { holders[c] = before.at[c].map((x) => x.addr); });
        const took = {}, why = {};
        let deepestUsed = -1;
        for (let i = from; i <= deepest && !this.stopped; i++) {
            const left = found.filter((c) => !took[c]);
            if (!left.length) break;
            const step = STEPS[i];
            this._changed(step === 'all' ? 'Clearing every control unit...' : step === 'unit' ? 'Clearing the engine unit...' : 'Clearing ' + left.join(', ') + '...');
            const res = await this._step(diag, step, left, holders);
            left.forEach((c) => {
                if (res[c] && res[c].ok) { took[c] = step; deepestUsed = Math.max(deepestUsed, i); } else why[c] = res[c] ? res[c].why : 'no answer';
            });
            this.log.info('flapclean: step ' + step + ': ' + left.map((c) => c + ' ' + (took[c] ? 'taken' : why[c])).join(', '));
        }
        const allTaken = found.every((c) => took[c]);
        if (allTaken) { this.s.method = STEPS[deepestUsed]; this.s.methodAt = this.now(); }
        await this.sleep(this.settleMs);
        const after = await this._read(diag, false);
        // (no answer to the read after it: a code whose clear was taken counts as cleared, unchecked)
        const verified = after.answered.length > 0;
        const codes = {};
        found.forEach((c) => {
            if (!took[c]) codes[c] = 'refused';
            else if (!verified) codes[c] = 'unchecked';
            else codes[c] = after.at[c].length ? 'back' : 'cleared';
        });
        const still = found.filter((c) => codes[c] === 'refused' || codes[c] === 'back');
        const how = deepestUsed >= 2 ? STEPS[deepestUsed] : deepestUsed >= 0 ? 'code' : null;
        const cleared = found.filter((c) => codes[c] === 'cleared').length;
        this._day(this.now());
        if (cleared) { this.s.total += cleared; this.s.today += cleared; }
        const refusals = found.filter((c) => codes[c] === 'refused').map((c) => why[c]).filter((x, i, a) => x && a.indexOf(x) === i);
        const hint = deepest === 1 ? 'The engine unit won\'t clear just these codes: allow clearing its memory in Settings'
            : 'The engine unit takes only the clear sent to every unit: allow "Clear every unit" in Settings';
        const note = refusals.length ? (deepest < 3 ? hint + ' (' + refusals.join('; ') + ')' : refusals.join('; '))
            : found.some((c) => codes[c] === 'back') ? 'Back at once: the flap fails its test right now (motor or linkage)' : '';
        return this._record({ reason, result: still.length ? (cleared ? 'partly' : 'kept') : verified ? 'cleared' : 'sent', codes, how, other: before.other,
            wiped: how === 'unit' || how === 'all' ? before.other : 0, note });
    }

    _record(rec) {
        rec.at = this.now();
        this._day(rec.at);
        this.s.last = rec;
        // a check like the one before it (nothing found; or the same outcome for the same reason, as the start's
        // every-second tries) is counted on that line: the list keeps what changed
        const top = this.s.history[0];
        const same = top && top.result === rec.result && (rec.result === 'clean'
            || (top.reason === rec.reason && top.note === rec.note && top.how === rec.how && JSON.stringify(top.codes) === JSON.stringify(rec.codes)));
        if (same) { top.at = rec.at; top.n = (top.n || 1) + 1; top.reason = rec.reason; } else this.s.history.unshift(rec);
        if (this.s.history.length > KEEP) this.s.history.length = KEEP;
        this._save();
        this.emit('record', rec);
        this.log.info('flapclean: ' + rec.reason + ': ' + rec.result + (rec.codes ? ' ' + JSON.stringify(rec.codes) : '') + (rec.how ? ' by ' + rec.how : '') + (rec.note ? ' - ' + rec.note : ''));
        return rec;
    }

    /**
     * The faults of the units in this.s.units: { answered: [addr], at: { code: [{ addr, status }] }, other: n }.
     * discover: none of them answered -> every unit at once, and the units that hold a code are kept for next time.
     */
    async _read(diag, discover) {
        const res = { answered: [], at: {}, other: 0 };
        CODES.forEach((c) => { res.at[c] = []; });
        const take = (addr, uds) => {
            const p = parseDtcReply(uds, READ);
            if (!p.ok) return false;
            if (res.answered.indexOf(addr) < 0) res.answered.push(addr);
            p.dtcs.forEach((d) => {
                if (!(d.status & STORED)) return;
                if (CODES.indexOf(d.code) >= 0) res.at[d.code].push({ addr, status: d.status });
                else if (addr === DME || this.s.units.indexOf(addr) >= 0) res.other++;
            });
            return true;
        };
        for (const addr of this.s.units) {
            const u = await diag.physical(addr, 0x19, READ, 5000, (x) => (x[0] === 0x59 && x[1] === READ[0]) || (x[0] === 0x7F && x[1] === 0x19));
            if (u && !take(addr, u)) this.log.info('flapclean: read ' + hex(addr) + ': ' + (u[0] === 0x7F ? nrcText(u[2]) : 'reply ' + u.map((b) => hex(b)).join('')));
        }
        // every unit asked once a start (and whenever the units kept answer nothing): the unit that holds the codes
        const anyCode = CODES.some((c) => res.at[c].length);
        if (!discover || anyCode || (res.answered.length && this.discovered)) return res;
        this.discovered = true;
        this._changed('Asking every control unit...');
        let all = new Map();
        try { all = await diag.functional(0x19, READ, { idleMs: 4000, maxMs: 25000 }); } catch (e) { this.log.warn('flapclean: functional read: ' + e); }
        const holders = [];
        all.forEach((uds, addr) => {
            const p = parseDtcReply(uds, READ);
            if (p.ok && p.dtcs.some((d) => (d.status & STORED) && CODES.indexOf(d.code) >= 0)) holders.push(addr);
        });
        if (holders.length) {
            this.s.units = [DME].concat(holders.filter((a) => a !== DME));
            this.log.info('flapclean: the codes are kept by ' + holders.map((a) => hex(a)).join(', '));
        }
        this.log.info('flapclean: every unit asked: ' + all.size + ' answered, the codes ' + (holders.length ? 'at ' + holders.map((a) => hex(a)).join(', ') : 'at none'));
        // read the way the units are read every time (their other faults counted the same way), each unit once
        all.forEach((uds, addr) => { if (this.s.units.indexOf(addr) >= 0 && res.answered.indexOf(addr) < 0) take(addr, uds); });
        if (all.size && !res.answered.length) res.answered.push(-1);       // units answered, none holds the codes
        return res;
    }

    /** One step of the ladder for these codes: { code: { ok, why } } (ok: every unit holding it took the clear). */
    async _step(diag, step, left, holders) {
        const out = {};
        const byUnit = (replies, whole) => {
            left.forEach((c) => {
                const bad = holders[c].map((a) => replies.get(a)).filter((r) => !(r && r[0] === 0x54))[0];
                out[c] = { ok: !holders[c].some((a) => !(replies.get(a) && replies.get(a)[0] === 0x54)), why: describe(bad, whole) };
            });
            return out;
        };
        if (step === 'code') {
            for (const c of left) {
                const replies = new Map();
                for (const a of holders[c]) replies.set(a, await this._ask(diag, a, bytesOf(c), c));
                const bad = holders[c].map((a) => replies.get(a)).filter((r) => !(r && r[0] === 0x54))[0];
                out[c] = { ok: bad === undefined, why: describe(bad, false) };
            }
            return out;
        }
        if (step === 'codeAll') {
            for (const c of left) {
                let all = new Map();
                try { all = await diag.functional(0x14, bytesOf(c), { idleMs: 3000, maxMs: 15000 }); } catch (e) { this.log.warn('flapclean: functional clear ' + c + ': ' + e); }
                this.log.info('flapclean: clear ' + c + ' to every unit: ' + holders[c].map((a) => hex(a) + ' ' + said(all.get(a))).join(', ') + ' (' + all.size + ' units answered)');
                const bad = holders[c].map((a) => all.get(a)).filter((r) => !(r && r[0] === 0x54))[0];
                out[c] = { ok: bad === undefined, why: describe(bad, false) };
            }
            return out;
        }
        const units = [];
        left.forEach((c) => holders[c].forEach((a) => { if (units.indexOf(a) < 0) units.push(a); }));
        const replies = new Map();
        if (step === 'all') {
            let all = new Map();
            try { all = await diag.functional(0x14, [0xFF, 0xFF, 0xFF], { idleMs: 5000, maxMs: 25000 }); } catch (e) { this.log.warn('flapclean: clear all: ' + e); }
            this.log.info('flapclean: clear all: ' + Array.from(all.values()).filter((u) => u[0] === 0x54).length + ' of ' + all.size + ' units cleared; ' + units.map((a) => hex(a) + ' ' + said(all.get(a))).join(', '));
            units.forEach((a) => { if (all.get(a)) replies.set(a, all.get(a)); });
        }
        for (const a of units) {
            if (replies.get(a) && replies.get(a)[0] === 0x54) continue;
            replies.set(a, (await this._ask(diag, a, [0xFF, 0xFF, 0xFF], 'whole memory')) || replies.get(a));
        }
        return byUnit(replies, true);
    }

    /** 14 <data> to one unit: asked once more when silent; refused for its session or conditions with the engine not
     *  running: in the extended session (then back to the default one). The reply, or null. */
    async _ask(diag, addr, data, what) {
        const accept = (u) => u[0] === 0x54 || (u[0] === 0x7F && u[1] === 0x14);
        const ask = () => diag.physical(addr, 0x14, data, 8000, accept);
        let r = await ask();
        if (!r) r = await ask();
        if (r && r[0] === 0x7F && RETRY_NRC.indexOf(r[2]) >= 0 && !this.engineRunning()) {
            const first = r;
            const ext = await this._session(diag, addr, 0x03);
            if (ext) { r = (await ask()) || first; await this._session(diag, addr, 0x01); }
            this.log.info('flapclean: clear ' + what + ' at ' + hex(addr) + ': ' + nrcText(first[2]) + ', extended session ' + (ext ? 'yes' : 'no') + ', then ' + said(r));
        }
        return r;
    }

    async _session(diag, addr, n) {
        const r = await diag.physical(addr, 0x10, [n], 3000, (u) => (u[0] === 0x50 && u[1] === n) || (u[0] === 0x7F && u[1] === 0x10));
        return !!(r && r[0] === 0x50);
    }
}

module.exports = { Cleaner, CODES, TEXTS, DME, STORED, STEPS, bytesOf };
