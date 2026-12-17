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
 *   Clear : first ONLY these codes: 14 <code> (ISO 14229 ClearDiagnosticInformation with the code as groupOfDTC), to
 *           the unit; refused for its session or conditions: once more in the extended session (10 03, then back to
 *           10 01; never with the engine running); refused otherwise or no answer: to every unit at once (functional; a unit without the code
 *           answers "out of range" and keeps its memory). Then read again.
 *           Only when the unit said it cannot clear single codes (7F 14 31) and the setting "If the engine unit won't
 *           clear just these codes" allows it: the unit's whole memory (14 FF FF FF, as Fault Scanner clears one
 *           unit), or every unit's (Fault Scanner's Clear all), then read again.
 *   A code back at once after a clear the unit took is active right now: the flap's motor or its linkage still fails
 *   its test. It is reported, never answered with a whole-memory clear (that would only wipe the unit's other faults).
 *   A refusal for the conditions (7F 14 22) or no answer: reported as not cleared.
 *
 * Every request goes through a guard (o.canSend(reason), Stop all): the moment either says no, the check ends where
 * it is (only a return to the default session, 10 01, still goes out).
 *
 * A unit that answers 7F 14 31 to a single code cannot clear single codes: remembered for 24 h, meanwhile straight
 * to the whole-memory clear (when allowed). Kept in data/flapclean.json with the last 40 checks.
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
const SELECTIVE_RETRY_MS = 24 * 3600000;
const SETTLE_MS = 1500;

const hex = (n, w) => n.toString(16).toUpperCase().padStart(w || 2, '0');
const bytesOf = (code) => [0, 2, 4].map((i) => parseInt(code.slice(i, i + 2), 16));
const nrcText = (n) => NRC[n] || 'NRC ' + hex(n);
const dayOf = (t) => { const d = new Date(t); return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate(); };

class Cleaner extends EventEmitter {
    /**
     * o.getDiag(): resolves with the diagnostic link (kit/runtime/diag.js Diag, init done)
     * o.settings: get('fallback') 'unit' (default) | 'all' | 'off'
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
        this.s = { units: [DME], selective: null, selectiveAt: 0, history: [], last: null, total: 0, day: '', today: 0, checks: 0 };
        try { Object.assign(this.s, JSON.parse(fs.readFileSync(this.file, 'utf8'))); } catch (e) { /* first start */ }
        if (!Array.isArray(this.s.units) || !this.s.units.length) this.s.units = [DME];
        if (!Array.isArray(this.s.history)) this.s.history = [];
        this.busy = false;
        this.phase = '';
        this.queued = null;
        this.current = null;
        this.stopped = false;           // Stop all (kit/runtime/panic.js): nothing is sent until it ends
        this.lastRunAt = 0;             // this start's last check (the timer counts from it)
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
            checks: s.checks, selective: s.selective, units: s.units, lastRunAt: this.lastRunAt };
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

        // 1. only these codes
        const sent = {};
        const skipSelective = this.s.selective === false && this.now() - this.s.selectiveAt < SELECTIVE_RETRY_MS;
        if (!skipSelective) {
            for (const code of found) {
                if (this.stopped) break;
                for (const x of before.at[code]) {
                    this._changed('Clearing ' + code + '...');
                    const r = await this._clearCode(diag, x.addr, code);
                    sent[code] = r;
                    if (r.nrc === 0x31) { this.s.selective = false; this.s.selectiveAt = this.now(); }
                    else if (r.ok && this.s.selective !== false) this.s.selective = true;
                }
            }
        }
        await this.sleep(this.settleMs);
        let after = await this._read(diag, false);
        // (no answer to the read after it: a code whose clear was taken counts as cleared, unchecked)
        let verified = after.answered.length > 0;
        let still = verified ? found.filter((c) => after.at[c].length) : found.filter((c) => !(sent[c] && sent[c].ok));
        let how = skipSelective ? null : 'code';

        // 2. the unit's whole memory, or every unit's: only for a unit that can't clear single codes, when allowed
        const fallback = this.settings.get('fallback') || 'unit';
        const single = skipSelective || Object.keys(sent).some((c) => sent[c].nrc === 0x31);
        let whole = null;
        if (still.length && single && fallback !== 'off') {
            const units = [];
            still.forEach((c) => before.at[c].forEach((x) => { if (units.indexOf(x.addr) < 0) units.push(x.addr); }));
            this._changed(fallback === 'all' ? 'Clearing every control unit...' : 'Clearing the engine unit...');
            whole = await this._clearWhole(diag, units, fallback);
            await this.sleep(this.settleMs);
            const again = await this._read(diag, false);
            if (again.answered.length) {
                after = again;
                verified = true;
                still = found.filter((c) => again.at[c].length);
            } else {
                verified = false;
                if (whole.ok) still = [];
            }
            how = fallback === 'all' ? 'all' : 'unit';
        }

        const codes = {};
        found.forEach((c) => {
            const r = sent[c], taken = (r && r.ok) || (whole && whole.ok);
            if (still.indexOf(c) < 0) codes[c] = verified ? 'cleared' : 'unchecked';
            else codes[c] = taken ? (verified ? 'back' : 'unchecked') : 'refused';
        });
        const cleared = found.filter((c) => codes[c] === 'cleared').length;
        this._day(this.now());
        if (cleared) { this.s.total += cleared; this.s.today += cleared; }
        const refusals = [].concat(Object.keys(sent).map((c) => sent[c]), whole ? [whole] : [])
            .filter((r) => r && !r.ok && r.why).map((r) => r.why);
        const note = still.length && fallback === 'off' && single
            ? 'The engine unit cannot clear single codes: allow the whole-memory clear in Settings'
            : found.some((c) => codes[c] === 'back') ? 'Back at once: the flap fails its test right now (motor or linkage)'
                : refusals.length && still.length ? refusals.filter((x, i, a) => a.indexOf(x) === i).join('; ') : '';
        return this._record({ reason, result: still.length ? (cleared ? 'partly' : 'kept') : verified ? 'cleared' : 'sent', codes, how, other: before.other,
            wiped: how === 'unit' || how === 'all' ? before.other : 0, note });
    }

    _record(rec) {
        rec.at = this.now();
        this._day(rec.at);
        this.s.last = rec;
        // a quiet check (nothing found, by the timer) replaces the quiet one before it: the list keeps what happened
        const top = this.s.history[0];
        if (top && rec.result === 'clean' && top.result === 'clean') { top.at = rec.at; top.n = (top.n || 1) + 1; top.reason = rec.reason; } else this.s.history.unshift(rec);
        if (this.s.history.length > KEEP) this.s.history.length = KEEP;
        this._save();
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

    /** 14 <code> to one unit: { ok, nrc, why }. */
    async _clearCode(diag, addr, code) {
        const data = bytesOf(code);
        const accept = (u) => u[0] === 0x54 || (u[0] === 0x7F && u[1] === 0x14);
        const ask = () => diag.physical(addr, 0x14, data, 8000, accept);
        let r = await ask();
        if (!r) r = await ask();
        if (r && r[0] === 0x7F && RETRY_NRC.indexOf(r[2]) >= 0 && !this.engineRunning()) {
            const first = r;
            const ext = await this._session(diag, addr, 0x03);
            if (ext) { r = (await ask()) || first; await this._session(diag, addr, 0x01); }
            this.log.info('flapclean: clear ' + code + ' at ' + hex(addr) + ': ' + nrcText(first[2]) + ', extended session ' + (ext ? 'yes' : 'no') + ', then ' + (r[0] === 0x54 ? 'cleared' : nrcText(r[2])));
        }
        if (!(r && r[0] === 0x54) && !(r && r[0] === 0x7F && r[2] === 0x31) && !this.stopped) {
            // as the workshop tester sends a clear: to every unit at once (units that refuse it addressed alone take it)
            let all = new Map();
            try { all = await diag.functional(0x14, data, { idleMs: 3000, maxMs: 15000 }); } catch (e) { this.log.warn('flapclean: functional clear ' + code + ': ' + e); }
            if (all.get(addr)) r = all.get(addr);
            this.log.info('flapclean: clear ' + code + ' to every unit: ' + (all.get(addr) ? (r[0] === 0x54 ? 'cleared' : nrcText(r[2])) : 'no answer from ' + hex(addr)) + ' (' + all.size + ' units answered)');
        }
        const ok = !!(r && r[0] === 0x54), nrc = r && r[0] === 0x7F ? r[2] : null;
        return { ok, nrc, why: ok ? '' : !r ? 'no answer' : nrc === 0x22 ? 'refused now (conditions not correct)' : nrc === 0x31 ? 'cannot clear single codes' : nrcText(nrc) };
    }

    /** The whole fault memory: of these units ('unit'), or of every unit ('all', as Fault Scanner's Clear all). */
    async _clearWhole(diag, units, mode) {
        const data = [0xFF, 0xFF, 0xFF];
        const accept = (u) => u[0] === 0x54 || (u[0] === 0x7F && u[1] === 0x14);
        let all = new Map();
        if (mode === 'all') {
            try { all = await diag.functional(0x14, data, { idleMs: 5000, maxMs: 25000 }); } catch (e) { this.log.warn('flapclean: clear all: ' + e); }
            this.log.info('flapclean: clear all: ' + Array.from(all.values()).filter((u) => u[0] === 0x54).length + ' units cleared');
        }
        let ok = true, why = '';
        for (const addr of units) {
            let r = all.get(addr);
            if (!(r && r[0] === 0x54)) {
                const ask = () => diag.physical(addr, 0x14, data, 8000, accept);
                r = await ask();
                if (!r) r = await ask();
                if (r && r[0] === 0x7F && RETRY_NRC.indexOf(r[2]) >= 0 && !this.engineRunning()) {
                    const first = r;
                    const ext = await this._session(diag, addr, 0x03);
                    if (ext) { r = (await ask()) || first; await this._session(diag, addr, 0x01); }
                }
            }
            if (!(r && r[0] === 0x54)) {
                ok = false;
                why = !r ? 'no answer to the whole clear' : r[0] === 0x7F ? (r[2] === 0x22 ? 'whole clear refused now (conditions not correct)' : 'whole clear: ' + nrcText(r[2])) : 'whole clear: reply ' + r.map((b) => hex(b)).join('');
            }
            this.log.info('flapclean: whole memory of ' + hex(addr) + ': ' + (r && r[0] === 0x54 ? 'cleared' : why));
        }
        return { ok, why };
    }

    async _session(diag, addr, n) {
        const r = await diag.physical(addr, 0x10, [n], 3000, (u) => (u[0] === 0x50 && u[1] === n) || (u[0] === 0x7F && u[1] === 0x10));
        return !!(r && r[0] === 0x50);
    }
}

module.exports = { Cleaner, CODES, TEXTS, DME, STORED, bytesOf };
