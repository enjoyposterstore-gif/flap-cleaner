'use strict';
// Flap Cleaner without a car: cleaner.js against made-up control units that clear single codes, refuse them, refuse
// a clear addressed to them alone, keep a fault that is active, stay silent; and main.js's background part (when it
// checks: the engine started, switched off, every N minutes, the ignition off). Node 8 too:
//   node kit/tools/test_flapclean.js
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
const { Cleaner, CODES } = require(path.join(APP, 'cleaner.js'));

let checks = 0, fails = 0;
const ok = (c, m) => { checks++; if (!c) { fails++; console.log('FAIL ' + m); } };
const hex = (b) => b.map((x) => (x < 16 ? '0' : '') + x.toString(16).toUpperCase()).join(' ');
const codeOf = (d) => hex(d).replace(/ /g, '');

/**
 * A car: units { addr: { dtcs: { code: status }, single: 'yes' | 'no31' | 'no22' (single codes refused for the
 * conditions however sent: this G20's engine unit) | 'ignore', alone: 'ok' | 'refuse22' |
 * 'refuse22ext' (refused alone outside the extended session), silent, active: [codes back at once], quietAfter: n
 * (silent from the n-th read on) } }. Every request is kept in .sent.
 */
function car(units) {
    const sent = [];
    const hooks = { onSend: null };
    const reads = {};
    const session = {};
    const clear = (u, data) => {
        const code = codeOf(data);
        if (code === 'FFFFFF') { u.dtcs = {}; }
        else if (u.single === 'no31') return [0x7F, 0x14, 0x31];
        else if (u.single === 'ignore') return [0x54];
        else delete u.dtcs[code];
        (u.active || []).forEach((c) => { u.dtcs[c] = 0x2F; });
        return [0x54];
    };
    const reply = (addr, sid, data, functional) => {
        const u = units[addr];
        if (!u || u.silent) return null;
        if (sid === 0x19) {
            reads[addr] = (reads[addr] || 0) + 1;
            if (u.quietAfter && reads[addr] >= u.quietAfter) return null;
            const out = [0x59, 0x02, 0xFF];
            Object.keys(u.dtcs).forEach((c) => { out.push(parseInt(c.slice(0, 2), 16), parseInt(c.slice(2, 4), 16), parseInt(c.slice(4, 6), 16), u.dtcs[c]); });
            return out;
        }
        if (sid === 0x10) { session[addr] = data[0]; return [0x50, data[0]]; }
        if (sid === 0x14) {
            if (u.alone === 'refuse22all' || (!functional && (u.alone === 'refuse22' || (u.alone === 'refuse22ext' && session[addr] !== 3)))) return [0x7F, 0x14, 0x22];
            if (u.single === 'no22' && codeOf(data) !== 'FFFFFF') return [0x7F, 0x14, 0x22];
            return clear(u, data);
        }
        return [0x7F, sid, 0x11];
    };
    class FakeDiag {
        constructor() { this.p = {}; this.available = true; }
        async init() { return this; }
        async physical(addr, sid, data, timeout, accept) {
            sent.push('phys ' + addr.toString(16) + ' ' + sid.toString(16) + ' ' + hex(data));
            if (hooks.onSend) hooks.onSend(sent.length);
            const r = reply(addr, sid, data, false);
            return r && (!accept || accept(r)) ? r : null;
        }
        async functional(sid, data) {
            sent.push('func ' + sid.toString(16) + ' ' + hex(data));
            if (hooks.onSend) hooks.onSend(sent.length);
            const m = new Map();
            Object.keys(units).forEach((a) => {
                const u = units[a];
                if (u.silentFunctional) return;
                const r = reply(Number(a), sid, data, true);
                if (r) m.set(Number(a), r);
            });
            return m;
        }
    }
    return { units, sent, hooks, Diag: FakeDiag, diag: new FakeDiag() };
}

const quiet = { info() {}, warn() {}, error() {} };
const LOG = process.env.VERBOSE ? { info: console.log, warn: console.log, error: console.log } : quiet;
function cleaner(c, opts) {
    const o = opts || {};
    const set = Object.assign({ fallback: 'unit' }, o.settings || {});
    return new Cleaner({ getDiag: async () => c.diag, settings: { get: (k) => set[k] }, log: LOG,
        dataDir: o.dir || fs.mkdtempSync(path.join(os.tmpdir(), 'flapclean-')), sleep: async () => {}, now: o.now, canSend: o.canSend });
}
const fault = () => ({ '13822A': 0x2F, '138204': 0x2F, CD990E: 0x2F });

(async () => {
    // A. the engine unit clears single codes: only the two go, its other fault stays, no whole clear
    {
        const c = car({ 0x12: { dtcs: fault(), single: 'yes', alone: 'ok' }, 0x60: { dtcs: { E12C9E: 0x09 } } });
        const k = cleaner(c);
        const r = await k.run('test');
        ok(r.result === 'cleared' && r.codes['13822A'] === 'cleared' && r.codes['138204'] === 'cleared', 'A: both cleared (' + JSON.stringify(r) + ')');
        ok(r.how === 'code', 'A: by single codes');
        ok(c.units[0x12].dtcs.CD990E === 0x2F && c.units[0x60].dtcs.E12C9E === 0x09, 'A: the other faults stay');
        ok(!c.sent.some((s) => / 14 FF FF FF/.test(s)), 'A: no whole-memory clear sent');
        ok(c.sent.indexOf('phys 12 14 13 82 2A') >= 0 && c.sent.indexOf('phys 12 14 13 82 04') >= 0, 'A: 14 13 82 2A and 14 13 82 04 to the engine unit');
        ok(k.view().method === 'code' && k.view().today === 2 && k.view().total === 2, 'A: learned single codes work, 2 cleared today');
    }
    // B. it can't clear single codes (7F 14 31): its whole memory, then straight to it while that is remembered
    {
        const c = car({ 0x12: { dtcs: fault(), single: 'no31', alone: 'ok' }, 0x60: { dtcs: { E12C9E: 0x09 } } });
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flapclean-'));
        const k = cleaner(c, { dir });
        const r = await k.run('test');
        ok(r.result === 'cleared' && r.how === 'unit', 'B: cleared with the engine unit\'s memory (' + JSON.stringify(r) + ')');
        ok(r.wiped === 1, 'B: says one other engine fault went with it');
        ok(c.sent.indexOf('phys 12 14 FF FF FF') >= 0 && !c.sent.some((s) => /^func 14 FF FF FF/.test(s)), 'B: the engine unit only, never every unit');
        ok(c.units[0x60].dtcs.E12C9E === 0x09, 'B: the cluster keeps its fault');
        ok(k.view().method === 'unit', 'B: learned: the whole memory of the unit');
        c.units[0x12].dtcs = fault(); c.sent.length = 0;
        const k2 = cleaner(c, { dir });                     // a new start reads what was learned
        const r2 = await k2.run('test');
        ok(r2.result === 'cleared' && !c.sent.some((s) => / 14 13 82/.test(s)), 'B: next time no single-code request (' + c.sent.join(' | ') + ')');
    }
    // C. no single codes and the whole clear not allowed: left, and the page says what to change
    {
        const c = car({ 0x12: { dtcs: fault(), single: 'no31', alone: 'ok' } });
        const k = cleaner(c, { settings: { fallback: 'off' } });
        const r = await k.run('test');
        ok(r.result === 'kept' && r.codes['13822A'] === 'refused', 'C: kept (' + JSON.stringify(r) + ')');
        ok(/Settings/.test(r.note), 'C: the note points to Settings');
        ok(!c.sent.some((s) => / FF FF FF/.test(s)), 'C: no whole clear');
    }
    // D. 13822A active (back at once), 138204 not
    {
        const c = car({ 0x12: { dtcs: fault(), single: 'yes', alone: 'ok', active: ['13822A'] } });
        const k = cleaner(c);
        const r = await k.run('test');
        ok(r.result === 'partly' && r.codes['13822A'] === 'back' && r.codes['138204'] === 'cleared', 'D: one back at once, one cleared (' + JSON.stringify(r) + ')');
        ok(/Back at once/.test(r.note), 'D: the note says it is active');
        ok(!c.sent.some((s) => / FF FF FF/.test(s)) && c.units[0x12].dtcs.CD990E === 0x2F, 'D: no whole-memory clear for an active fault: the other engine faults stay (' + c.sent.join(' | ') + ')');
        ok(k.view().method === 'code', 'D: single codes still taken as working (the fault is active, not the clear ignored)');
    }
    // E. refused addressed alone (7F 14 22), also in the extended session: to every unit at once with the code
    {
        const c = car({ 0x12: { dtcs: fault(), single: 'yes', alone: 'refuse22' }, 0x60: { dtcs: { E12C9E: 0x09 } } });
        const k = cleaner(c);
        const r = await k.run('test');
        ok(r.result === 'cleared' && r.how === 'code', 'E: cleared by the functional single-code request (' + JSON.stringify(r) + ')');
        ok(c.sent.indexOf('phys 12 10 03') >= 0 && c.sent.indexOf('phys 12 10 01') >= 0, 'E: tried the extended session, then back to the default one');
        ok(c.sent.indexOf('func 14 13 82 2A') >= 0, 'E: 14 13 82 2A to every unit');
        ok(c.units[0x60].dtcs.E12C9E === 0x09 && c.units[0x12].dtcs.CD990E === 0x2F, 'E: nothing else cleared');
    }
    // E1. the engine running: no extended session, the code to every unit at once
    {
        const c = car({ 0x12: { dtcs: fault(), single: 'yes', alone: 'refuse22ext' } });
        const k = cleaner(c);
        k.engineRunning = () => true;
        const r = await k.run('test');
        ok(r.result === 'cleared' && !c.sent.some((s) => / 10 03/.test(s)) && c.sent.indexOf('func 14 13 82 2A') >= 0, 'E1: engine running: no 10 03, functional single-code clear (' + c.sent.join(' | ') + ')');
    }
    // E2. refused outside the extended session only
    {
        const c = car({ 0x12: { dtcs: fault(), single: 'yes', alone: 'refuse22ext' } });
        const r = await cleaner(c).run('test');
        ok(r.result === 'cleared' && !c.sent.some((s) => /^func 14/.test(s)), 'E2: cleared in the extended session, no functional clear');
    }
    // F. the codes in another unit: found by asking every unit once, then kept
    {
        const c = car({ 0x12: { dtcs: { CD990E: 0x2F }, single: 'yes' }, 0x13: { dtcs: { '13822A': 0x2F }, single: 'yes' } });
        const k = cleaner(c);
        const r = await k.run('test');
        ok(r.result === 'cleared' && r.codes['13822A'] === 'cleared', 'F: found at 0x13 and cleared (' + JSON.stringify(r) + ')');
        ok(k.view().units.join(',') === '18,19', 'F: units kept: 0x12, 0x13 (' + k.view().units + ')');
        c.sent.length = 0;
        await k.run('test');
        ok(!c.sent.some((s) => /^func 19/.test(s)), 'F: not every unit asked again this start');
    }
    // G. nobody answers
    {
        const c = car({ 0x12: { dtcs: fault(), silent: true } });
        const r = await cleaner(c).run('test');
        ok(r.result === 'noanswer' && /ignition/.test(r.note), 'G: no answer (' + JSON.stringify(r) + ')');
    }
    // H. clean checks in a row are one line of the history
    {
        const c = car({ 0x12: { dtcs: { CD990E: 0x2F } } });
        const k = cleaner(c);
        await k.run('a'); await k.run('b'); await k.run('c');
        const h = k.view().history;
        ok(h.length === 1 && h[0].n === 3 && h[0].reason === 'c', 'H: one history line for 3 clean checks (' + JSON.stringify(h) + ')');
        ok(k.view().checks === 3, 'H: 3 checks counted');
    }
    // I. a check asked for while one runs: queued once, run after it
    {
        const c = car({ 0x12: { dtcs: fault(), single: 'yes' } });
        const k = cleaner(c);
        const p1 = k.run('one');
        const p2 = k.run('two');
        k.run('three');
        ok(p1 === p2, 'I: the second ask shares the running check');
        await p1;
        await new Promise((r) => setTimeout(r, 30));
        const h = k.view().history;
        ok(h.length === 2 && h[0].reason === 'three' && h[1].reason === 'one', 'I: one queued check after it, the latest ask (' + h.map((x) => x.reason) + ')');
    }
    // J. Stop all: nothing sent
    {
        const c = car({ 0x12: { dtcs: fault(), single: 'yes' } });
        const k = cleaner(c);
        k.stopped = true;
        const r = await k.run('test');
        ok(r === null && c.sent.length === 0, 'J: Stop all: nothing sent');
    }
    // K. "all" allowed, the unit takes its whole clear addressed to it: only its memory, not every unit's
    {
        const c = car({ 0x12: { dtcs: fault(), single: 'no31' }, 0x60: { dtcs: { E12C9E: 0x09 } } });
        const r = await cleaner(c, { settings: { fallback: 'all' } }).run('test');
        ok(r.result === 'cleared' && r.how === 'unit' && !c.sent.some((x) => /^func 14 FF FF FF/.test(x)), 'K: the engine unit\'s memory only (' + JSON.stringify(r) + ')');
        ok(c.units[0x60].dtcs.E12C9E === 0x09, 'K: the cluster keeps its fault');
    }
    // R. this G20: single codes refused (7F 14 22) addressed alone and to every unit, the whole memory addressed
    //    alone too; only the clear to every unit at once (Fault Scanner's Clear all) is taken
    {
        const g20 = () => car({ 0x12: { dtcs: fault(), single: 'no22', alone: 'refuse22' }, 0x60: { dtcs: { E12C9E: 0x09 } } });
        const c = g20();
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flapclean-'));
        const k = cleaner(c, { dir, settings: { fallback: 'all' } });
        k.engineRunning = () => true;
        const r = await k.run('test');
        ok(r.result === 'cleared' && r.how === 'all' && r.codes['13822A'] === 'cleared' && r.codes['138204'] === 'cleared', 'R: cleared as Clear all (' + JSON.stringify(r) + ')');
        ok(['phys 12 14 13 82 2A', 'func 14 13 82 2A', 'phys 12 14 FF FF FF', 'func 14 FF FF FF'].every((x) => c.sent.indexOf(x) >= 0), 'R: the ladder in order (' + c.sent.join(' | ') + ')');
        ok(c.sent.indexOf('phys 12 14 13 82 2A') < c.sent.indexOf('func 14 13 82 2A') && c.sent.indexOf('func 14 13 82 2A') < c.sent.indexOf('phys 12 14 FF FF FF')
            && c.sent.indexOf('phys 12 14 FF FF FF') < c.sent.indexOf('func 14 FF FF FF'), 'R: gentlest first');
        ok(!c.sent.some((x) => / 10 03/.test(x)), 'R: engine running: no extended session');
        ok(!Object.keys(c.units[0x60].dtcs).length && k.view().method === 'all', 'R: every unit cleared, learned "all"');
        c.units[0x12].dtcs = fault(); c.sent.length = 0;
        const r2 = await cleaner(c, { dir, settings: { fallback: 'all' } }).run('test');
        ok(r2.result === 'cleared' && !c.sent.some((x) => /^(phys 12|func) 14 (13|FF FF FF)/.test(x) && x !== 'func 14 FF FF FF'), 'R: next start straight to Clear all (' + c.sent.join(' | ') + ')');
        // the setting missing (a car with no saved settings): the default is "all"
        const c3 = g20();
        const r3 = await cleaner(c3, { settings: { fallback: undefined } }).run('test');
        ok(r3.result === 'cleared' && r3.how === 'all', 'R: default setting reaches Clear all (' + JSON.stringify(r3) + ')');
        // only the engine unit's memory allowed: kept, the note says what to change
        const c4 = g20();
        const r4 = await cleaner(c4, { settings: { fallback: 'unit' } }).run('test');
        ok(r4.result === 'kept' && r4.codes['13822A'] === 'refused' && /Clear every unit/.test(r4.note) && /conditions not correct/.test(r4.note), 'R: "unit" only: kept, the note says (' + r4.note + ')');
        ok(!c4.sent.some((x) => /^func 14 FF FF FF/.test(x)), 'R: "unit" only: never every unit');
        // codes only: no whole clear at all
        const c5 = g20();
        const r5 = await cleaner(c5, { settings: { fallback: 'off' } }).run('test');
        ok(r5.result === 'kept' && !c5.sent.some((x) => / FF FF FF/.test(x)), 'R: "off": no whole clear');
    }
    // L. no answer to the read after the clear: sent, unchecked
    {
        const c = car({ 0x12: { dtcs: fault(), single: 'yes', quietAfter: 2 } });
        const r = await cleaner(c).run('test');
        ok(r.result === 'sent' && r.codes['13822A'] === 'unchecked', 'L: sent, unchecked (' + JSON.stringify(r) + ')');
        ok(!c.sent.some((s) => / FF FF FF/.test(s)), 'L: no whole clear for an unchecked one');
    }
    // M. history kept on disk, at most 40
    {
        const c = car({ 0x12: { dtcs: fault(), single: 'yes', active: ['13822A'] } });
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flapclean-'));
        const k = cleaner(c, { dir });
        for (let i = 0; i < 45; i++) await k.run('n' + i);
        const saved = JSON.parse(fs.readFileSync(path.join(dir, 'flapclean.json'), 'utf8'));
        ok(saved.history.length === 40 && saved.history[0].reason === 'n44', 'M: 40 kept, newest first');
    }
    // O. refused for its conditions everywhere (7F 14 22), every unit's clear too: not cleared, the note says why
    {
        const c = car({ 0x12: { dtcs: fault(), single: 'yes', alone: 'refuse22all' } });
        const r = await cleaner(c, { settings: { fallback: 'all' } }).run('test');
        ok(r.result === 'kept' && r.codes['13822A'] === 'refused' && r.codes['138204'] === 'refused', 'O: refused (' + JSON.stringify(r) + ')');
        ok(/conditions/.test(r.note) && !/Settings/.test(r.note), 'O: the note says why (' + r.note + ')');
        ok(c.units[0x12].dtcs.CD990E === 0x2F && r.how === null, 'O: nothing cleared');
    }
    // P. the ignition goes off during a check: it stops there, nothing more is sent
    {
        const c = car({ 0x12: { dtcs: fault(), single: 'yes' } });
        let can = true;
        const k = cleaner(c, { canSend: () => can });
        c.hooks.onSend = (n) => { if (n === 1) can = false; };
        const r = await k.run('test');
        ok(r.result === 'stopped' && c.sent.length === 1, 'P: stopped after the first request (' + JSON.stringify(r) + ' ' + c.sent.join(' | ') + ')');
        const r2 = await k.run('test');
        ok(r2 === null && c.sent.length === 1, 'P: not started with the ignition off');
    }
    // Q. Stop all pressed during a check: it stops there
    {
        const c = car({ 0x12: { dtcs: fault(), single: 'yes' } });
        const k = cleaner(c);
        c.hooks.onSend = (n) => { if (n === 2) k.stopped = true; };
        const r = await k.run('test');
        ok(r.result === 'stopped' && /Stop all/.test(r.note) && c.sent.length === 2, 'Q: Stop all ends the check (' + c.sent.join(' | ') + ')');
    }
    // N. a status of "not tested since the clear" alone (0x50) is no fault
    {
        const c = car({ 0x12: { dtcs: { '13822A': 0x50, '138204': 0x10 }, single: 'yes' } });
        const r = await cleaner(c).run('test');
        ok(r.result === 'clean' && !c.sent.some((s) => / 14 /.test(s)), 'N: 0x50 / 0x10 not stored: nothing cleared');
    }

    /* ---------- main.js: when it checks ---------- */
    const c = car({ 0x12: { dtcs: fault(), single: 'yes' } });
    FakeDiagClass = c.Diag;
    require(path.join(APP, 'main.js'));
    ok(impl && typeof impl.background === 'function' && typeof impl.start === 'function', 'main: background and start');
    const watches = {};
    const set = { auto: true, burst: true, interval: 0.005, whenOff: true, onOpen: true, fallback: 'all' };      // 0.005 min = 300 ms
    const bg = {
        settings: { get: (k) => set[k], onChange() {}, set(k, v) { set[k] = v; } }, log: LOG,
        dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'flapclean-')), onPanic: (fn) => { bg.panic = fn; },
        signals: { watch: async (iface, inst, handlers) => { watches[iface] = handlers; return { shutdown: async () => {} }; } },
        timing: { tick: 5, settle: 5, burstGap: 20, burstMax: 400 },
    };
    const u = c.units[0x12];
    u.alone = 'refuse22all';                     // at first the engine unit takes no clear at all
    const b = await impl.background(bg);
    const reasons = () => b.cleaner.view().history.map((h) => h.reason + (h.n > 1 ? ' x' + h.n : '')).reverse();
    const state = (n) => watches['de.bmw.infrastructure.VehicleCondition'].VehicleCondition({ statusConditionVehicle: n });
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    ok(!!watches['de.bmw.infrastructure.VehicleCondition'] && !!watches['de.bmw.infotainment.lifecycle.lifecycle.Lifecycle'], 'main: the car\'s state and the head unit\'s power watched');
    state(5);                                    // someone in the car, ignition off
    await wait(150);
    ok(!c.sent.length && b.burst.on, 'main: ignition off: nothing sent, the start\'s tries wait');
    state(8);                                    // the starter turning
    await wait(60);
    ok(!c.sent.length, 'main: nothing while the engine is being started');
    state(10);                                   // the engine runs
    await wait(15);
    ok(b.cleaner.view().checks >= 1 && reasons()[0] === 'engine started', 'main: at once when the engine runs (' + reasons() + ')');
    await wait(120);
    const tries = b.cleaner.view().checks;
    ok(tries >= 3 && b.burst.on && b.next().burst, 'main: tried again and again while refused (' + tries + ' checks, ' + reasons() + ')');
    ok(b.cleaner.view().history.length === 1 && b.cleaner.view().history[0].n === tries, 'main: the refused tries are one history line');
    u.alone = 'ok';                              // now Clear all is taken
    await wait(80);
    ok(!b.burst.on && b.cleaner.view().last.result === 'cleared' && b.cleaner.view().last.how === 'code', 'main: tries end once cleared (' + JSON.stringify(b.cleaner.view().last) + ')');
    const afterBurst = b.cleaner.view().checks;
    await wait(100);
    ok(b.cleaner.view().checks === afterBurst, 'main: then no tries every second');
    u.dtcs = fault();
    await wait(400);
    ok(reasons().some((r) => /^every 0.005 min/.test(r)) && u.dtcs['13822A'] === undefined, 'main: then every N minutes (' + reasons() + ')');
    // refused for good: the tries stop after burstMax with the ignition on
    u.alone = 'refuse22all'; u.dtcs = fault();
    state(5); await wait(20); state(10);
    await wait(30);
    ok(b.burst.on, 'main: armed again when the engine starts');
    await wait(500);
    ok(!b.burst.on, 'main: given up after burstMax, back to the timer');
    u.alone = 'ok';
    u.dtcs = fault();
    await wait(400);
    const before = b.cleaner.view().checks;
    u.dtcs = fault();
    state(12);                                   // switched off
    await wait(20);
    const last = b.cleaner.view().last;
    ok(b.cleaner.view().checks === before + 1 && last.reason === 'engine off' && last.result === 'cleared', 'main: cleared when the engine is switched off (' + JSON.stringify(last) + ')');
    state(5);
    const n0 = b.cleaner.view().checks;
    await wait(400);
    ok(b.cleaner.view().checks === n0, 'main: no checks with the ignition off');
    set.auto = false;
    state(10); await wait(150); state(5); await wait(30);
    ok(b.cleaner.view().checks === n0, 'main: automatic off: no checks at all');
    set.auto = true;
    bg.panic(true);
    state(10); await wait(150);
    ok(b.cleaner.view().checks === n0, 'main: Stop all: no checks');
    bg.panic(false);
    ok(b.next().at !== null, 'main: a next check is due with the engine running');
    state(5); await wait(30);
    const sent0 = c.sent.length;
    const r5 = await b.cleaner.run('app opened');
    ok(r5 === null && c.sent.length === sent0, 'main: opened with the ignition off: nothing sent');
    const rb = await b.cleaner.run('button');
    ok(rb && c.sent.length > sent0, 'main: the button sends with the ignition off too');
    // the tries switched off in Settings: none armed
    set.burst = false;
    const b2 = await impl.background(Object.assign({}, bg, { dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'flapclean-')) }));
    ok(!b2.burst.on, 'main: "every second until cleared" off: no tries');

    console.log(checks + ' checks, ' + fails + ' failed');
    process.exit(fails ? 1 : 0);
})().catch((e) => { console.log('FAIL ' + (e && e.stack || e)); process.exit(1); });
