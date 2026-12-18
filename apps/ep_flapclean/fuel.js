'use strict';
/**
 * fuel.js - the fuel the engine burns now, in l/h.
 *
 *   1. The engine unit (DME, 0x12), asked once a second while the engine runs (main.js), the first source that
 *      answers (kit/dids.js DidReader remembers it), as Redline's fuel.js (idrive7-apps, MIT):
 *        UDS 22 5656  VOLUM_STROM_KRAFTST_MLS_LOKAL, u16 x 0.00119209 ml/s
 *        OBD 01 5E    engine fuel rate, u16 x 0.05 l/h
 *        UDS 22 4521  fuel mass flow, u16 x 0.1 kg/h, over petrol's 0.745 kg/l
 *      Five misses in a row: asked again after BACKOFF_MS (a car whose unit answers none of them is left alone).
 *   2. The car's fuel injection signal (CDS2.statusInjectionVolume), taken as a counter of injected fuel: its rate
 *      x a factor learned from the engine unit's figures (Flow, from Live Data's signals.js, idrive7-apps, MIT).
 *      Used when the engine unit's figure is older than FRESH_MS (the link busy clearing faults, a miss).
 *   The engine off (start-stop at the lights): 0.
 *
 *   const f = new FuelSource({ getDiag, log, k, now });
 *   f.injection(raw, t);            // each injection signal
 *   await f.poll();                 // once a second while the engine runs
 *   f.lph(engineOn) -> { lph, src }   lph null: not known now; src 'engine unit' | 'fuel signal' | 'engine off'
 *                                   (no fuel signal yet: the engine unit's last figure holds HOLD_MS)
 *   f.k                             // the learned factor (kept by the caller), f.onK = (k) => ...
 */
const { DidReader } = require('./kit/dids');

const FRESH_MS = 3000;
const HOLD_MS = 20000;               // no newer figure (the link busy clearing faults) and no fuel signal: the last one holds
const MISSES = 5, BACKOFF_MS = 30000;
const CANDIDATES = [
    { ecu: 0x12, did: '5656', bytes: 2, at: 0, factor: 0.00119209 * 3.6, offset: 0, min: 0, max: 150, timeoutMs: 1500 },
    { ecu: 0x12, obd: '5E', bytes: 2, at: 0, factor: 0.05, offset: 0, min: 0, max: 150, timeoutMs: 1500 },
    { ecu: 0x12, did: '4521', bytes: 2, at: 0, factor: 0.1 / 0.745, offset: 0, min: 0, max: 150, timeoutMs: 1500 },
];

/**
 * Fuel flow from the fuel injection signal, taken as a counter of injected fuel (16 bit, it wraps): its rate in
 * counts a second, over at least one second; l/h = rate x k. k is learned from the engine unit's own consumption:
 * learn(l/h) while both are known, the middle of the last ratios once they agree. (Live Data, signals.js)
 */
class Flow {
    constructor(k) { this.k = k || null; this.last = null; this.acc = 0; this.accT = 0; this.rate = null; this.ratios = []; this.spread = null; }
    feed(raw, t) {
        if (typeof raw === 'string' && /^\d+$/.test(raw)) raw = Number(raw);
        if (typeof raw !== 'number' || !isFinite(raw)) return;
        if (this.last && t > this.last.t) {
            const d = (raw - this.last.raw + 65536) % 65536, dt = t - this.last.t;
            if (dt > 5000 || d > 40000) { this.acc = 0; this.accT = 0; }
            else {
                this.acc += d; this.accT += dt;
                if (this.accT >= 1000) { this.rate = this.acc / this.accT * 1000; this.rateT = t; this.acc = 0; this.accT = 0; }
            }
        }
        this.last = { raw, t };
    }
    rateAt(now) {
        if (!this.last) return null;
        if (now - this.last.t > 3000) return 0;
        return this.rate;
    }
    lph(now) { const r = this.rateAt(now); return r === null || !this.k ? null : r * this.k; }
    learn(lph, now) {
        const r = this.rateAt(now);
        if (!(r > 0) || !(lph > 0.5) || now - (this.rateT || 0) > 1500) return false;
        this.ratios.push(lph / r);
        if (this.ratios.length > 30) this.ratios.shift();
        if (this.ratios.length < 10) return false;
        const s = this.ratios.slice().sort((a, b) => a - b), q1 = s[Math.floor(s.length / 4)], q3 = s[Math.floor(s.length * 3 / 4)];
        this.spread = q3 / q1;
        if (this.spread > 1.3) return false;
        const k = s[Math.floor(s.length / 2)], old = this.k;
        this.k = k;
        return !old || Math.abs(k - old) / old > 0.02;
    }
}

class FuelSource {
    constructor(o) {
        this.getDiag = o.getDiag;
        this.log = o.log;
        this.now = o.now || Date.now;
        this.flow = new Flow(o.k);
        this.dme = null;                 // { lph, t }
        this.rd = null;
        this.busy = false;
        this.misses = 0;
        this.nextAt = 0;
        this.src = '';                   // which identifier answered
        this.onK = null;
    }
    get k() { return this.flow.k; }
    injection(raw, t) { this.flow.feed(raw, t); }

    async poll() {
        const now = this.now();
        if (this.busy || now < this.nextAt) return null;
        this.busy = true;
        try {
            const diag = await this.getDiag();
            if (!diag || !diag.p) { this.nextAt = now + BACKOFF_MS; return null; }
            if (!this.rd || this.rd.diag !== diag) this.rd = new DidReader(diag, { ecu: 0x12 });
            const v = await this.rd.value('fuel', CANDIDATES);
            if (v === null) {
                if (++this.misses >= MISSES) {
                    this.misses = 0;
                    this.nextAt = this.now() + BACKOFF_MS;
                    this.log.info('fuel: the engine unit gave no fuel figure 5 times (' + Object.keys(this.rd.raws).map((k) => k + ' ' + this.rd.raws[k].why).join(', ') + '): again in 30 s');
                }
                return null;
            }
            this.misses = 0;
            const t = this.now(), src = DidReader.label(CANDIDATES[this.rd.pick.fuel || 0]);
            if (src !== this.src) { this.src = src; this.log.info('fuel: the engine unit\'s figure from ' + src + ': ' + v.toFixed(2) + ' l/h'); }
            this.dme = { lph: v, t };
            if (this.flow.learn(v, t)) {
                this.log.info('fuel: the injection signal learned: ' + this.flow.k.toPrecision(4) + ' l/h per count/s');
                if (this.onK) this.onK(this.flow.k);
            }
            return v;
        } catch (e) {
            this.log.warn('fuel: ' + (e && e.message || e));
            return null;
        } finally {
            this.busy = false;
        }
    }

    /** The fuel now: { lph, src }; engineOn false: 0 (start-stop, switched off). */
    lph(engineOn) {
        const now = this.now();
        if (engineOn === false) return { lph: 0, src: 'engine off' };
        if (this.dme && now - this.dme.t <= FRESH_MS) return { lph: this.dme.lph, src: 'engine unit' };
        const f = this.flow.lph(now);
        if (f !== null) return { lph: f, src: 'fuel signal' };
        if (this.dme && now - this.dme.t <= HOLD_MS) return { lph: this.dme.lph, src: 'engine unit' };
        return { lph: null, src: '' };
    }
}

module.exports = { FuelSource, Flow, CANDIDATES };
