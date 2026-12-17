'use strict';
/**
 * Flap Cleaner - keeps the lower radiator blind faults (13822A, 138204: "Lower radiator blind: Control deviation
 * detected", engine unit) out of the fault memory. The reading and clearing are cleaner.js; this file decides when:
 *
 *   - right after the app starts, the engine starts or the ignition comes on: a check a second after the last one
 *     ended, until the codes are gone or a clear was taken (Settings: Right after the start: every second until
 *     cleared); at most 5 minutes of it with the ignition on, then the timer's pace;
 *   - then every N minutes (Settings: Check every, 1 by default) while the ignition is on: app.json "autostart" has
 *     the platform start the app with the car, and its background part (background()) runs with or without its screen;
 *   - when the engine is switched off (the car's state leaves "driving" / "starting": kit/runtime/condition.js);
 *   - when the app is opened (Settings: Also when the app is opened), and with "Check & clear now".
 * Nothing goes out while the engine is being started (the car's state 8: the starter turning).
 *
 * Nothing is sent while the ignition is off (someone in the car, the car locked: kit/runtime/diag.js keeps quiet
 * then too), nor while Stop all is on (kit/runtime/panic.js).
 *
 * Home-screen widget (app.json startWidget): the two codes' state, when it last cleared and the next check; the
 * small widget as text lines. A tap on it opens the app.
 */
const mgu = require('./kit/mgu');
const { withAlpha, ScaledCanvas } = require('./kit/canvas');
const G = require('./kit/gauges');
const { Diag } = require('./kit/diag');
const { watchCondition, watchPower } = require('./kit/condition');
const { Cleaner, CODES, TEXTS } = require('./cleaner');

const W = 1600, H = 520;
const GO = '#2fd27a';
const TICK = 250;
const BURST_GAP = 1000;              // the start's tries: a second after the last one ended
const BURST_MAX = 5 * 60000;         // that long at most with the ignition on, then the timer's pace
const OPEN_GAP_MS = 60000;           // opened again within a minute of a check: no new one
const OFF_WINDOW_MS = 60000;         // the engine switched off: its check may send this long (the kit's own grace)
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/* With or without the screen (autostart): the timer, the engine-off clear. */
async function background(bg) {
    const { settings, signals, log } = bg;
    // (bg.timing: the tests' shorter delays)
    const T = bg.timing || {};
    const TICK_MS = T.tick || TICK, GAP_MS = T.burstGap || BURST_GAP, BURST_MS = T.burstMax || BURST_MAX;
    let diagReady = null;
    const getDiag = () => diagReady || (diagReady = new Diag(signals, log).init());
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
        if (cleaner.busy || car.cond === 8) return;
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
    log.info('flapclean: running in the background, every ' + settings.get('interval') + ' min' + (burst.on ? ', every second until cleared first' : '') + (auto() ? '' : ' (automatic checks off)'));
    return { cleaner, car, ignition, next, burst };
}

/* ---------------- words ---------------- */
const pad = (n) => (n < 10 ? '0' : '') + n;
function clock(t) {
    const d = new Date(t), now = new Date();
    const hm = pad(d.getHours()) + ':' + pad(d.getMinutes());
    return d.toDateString() === now.toDateString() ? hm : MONTHS[d.getMonth()] + ' ' + d.getDate() + ' ' + hm;
}
const mmss = (ms) => { const s = Math.max(0, Math.ceil(ms / 1000)); return Math.floor(s / 60) + ':' + pad(s % 60); };
const HOW = { unit: ' (engine unit memory)', all: ' (every unit)' };
const RESULT = {
    clean: 'Not stored', cleared: 'Cleared', partly: 'Partly cleared', kept: 'Still stored', sent: 'Clear sent',
    noanswer: 'No answer', nolink: 'No diagnostic link', error: 'Error', stopped: 'Stopped',
};
function resultText(r) {
    if (!r) return '';
    let s = RESULT[r.result] || r.result;
    if (r.n > 1) s += ' (' + r.n + ' checks)';
    if (r.codes && (r.result === 'cleared' || r.result === 'partly' || r.result === 'sent')) {
        const done = CODES.filter((c) => r.codes[c] === 'cleared' || r.codes[c] === 'unchecked');
        s += ' ' + done.join(', ') + (HOW[r.how] || '');
    }
    if (r.codes && r.result === 'kept') s += ' ' + CODES.filter((c) => r.codes[c]).map((c) => c + ' ' + r.codes[c]).join(', ');
    return s;
}
/** The last check that says something about the codes (not one stopped, unanswered or failed), else the last. */
const KNOWN = ['clean', 'cleared', 'partly', 'kept', 'sent'];
const known = (v) => v.history.filter((r) => KNOWN.indexOf(r.result) >= 0)[0] || v.last;
/** A code's state from the last check: [label, colour key or colour]. */
function codeState(last, code) {
    if (!last) return ['Not checked', 'dim'];
    const st = last.codes && last.codes[code];
    if (st === 'cleared') return ['Cleared ' + clock(last.at), GO];
    if (st === 'unchecked') return ['Clear sent ' + clock(last.at), 'warn'];
    if (st === 'back') return ['Back at once', 'warn'];
    if (st === 'refused') return ['Not cleared', 'crit'];
    if (last.result === 'clean' || (last.codes && !st && last.result !== 'error')) return ['Not stored', GO];
    return ['Unknown', 'dim'];
}

mgu.run({
    background,
    async start(ctx) {
        const { ui, settings, log } = ctx;
        const bgd = ctx.background || await background(ctx);
        const cleaner = bgd.cleaner;
        let version = 0, loop = null;
        const changed = () => { version++; if (loop) loop.kick(); };
        cleaner.on('change', changed);
        // the HMI bar's button names the state (where the HMI draws the bar)
        const autoLabel = () => Promise.resolve(ui.text('BTN_AUTO', settings.get('auto') === false ? 'Automatic: off' : 'Automatic: on')).catch(() => {});
        settings.onChange(() => { autoLabel(); changed(); });
        autoLabel();

        const runNow = (why) => { cleaner.run(why); changed(); };
        const toggleAuto = () => { settings.set('auto', settings.get('auto') === false, 'app'); changed(); };
        ui.onClick('BTN_RUN', () => runNow('button'));
        ui.onClick('BTN_AUTO', toggleAuto);
        if (ctx.hideButton) { ctx.hideButton('BTN_RUN'); ctx.hideButton('BTN_AUTO'); }
        if (ctx.onLayout) ctx.onLayout(changed);

        /* ---------- the page ---------- */
        function codesPanel(cv, t, v) {
            const p = G.panel(cv, t, 24, 56, 900, 456, 'Radiator flap faults');
            const busy = v.busy;
            let bx = 42 + cv.textWidth('Radiator flap faults', 26, { font: 'bold' }) + 28;
            bx += G.button(cv, t, bx, 69, 0, 40, busy ? 'Working...' : 'Check & clear now', () => runNow('button'), { key: 'run', busy, primary: true }) + 12;
            G.button(cv, t, bx, 69, 0, 40, settings.get('auto') === false ? 'Automatic: off' : 'Automatic: on', toggleAuto, { key: 'auto' });
            const last = v.last;
            CODES.forEach((code, i) => {
                const y = 130 + i * 96;
                cv.fillRect(48, y, 852, 84, withAlpha('#ffffff', 0.04));
                cv.text(code, 68, y + 46, 40, t.text, { font: 'bold' });
                cv.text(TEXTS[code] + ' · DME', 68, y + 74, 20, t.dim);
                const st = codeState(known(v), code), c = t[st[1]] || st[1];
                const pw = Math.max(200, cv.textWidth(st[0], 22, { font: 'bold' }) + 40);
                G.pill(cv, t, 880 - pw, y + 22, pw, 40, st[0], { color: c, size: 22 });
            });
            // the status lines
            const n = bgd.next(), now = Date.now();
            let y = 360;
            const line = (s, c, size) => { if (!s) return; cv.text(fitW(cv, s, size || 24, 852), 48, y, size || 24, c || t.text); y += (size || 24) + 14; };
            if (busy) {
                const w = 852, f = ((now / 1200) % 1);
                cv.roundRect(48, y - 18, w, 8, 4, t.track);
                cv.roundRect(48 + f * (w - 120), y - 18, 120, 8, 4, t.accent);
                y += 6;
                line(v.phase || 'Working...', t.text);
            } else if (last) {
                line('Last check ' + clock(last.at) + ' (' + last.reason + '): ' + resultText(last), last.result === 'error' || last.result === 'nolink' ? t.crit : t.text);
            } else line('No check yet', t.dim);
            if (cleaner.stopped) line('Stop all is on: nothing is sent to the car', t.crit);
            else line(n.burst ? 'Start: trying every second until cleared, then every ' + settings.get('interval') + ' min'
                : n.at ? 'Next check in ' + mmss(n.at - now) + (settings.get('auto') !== false ? '  ·  every ' + settings.get('interval') + ' min' : '') : n.why, n.burst ? t.warn : t.dim);
            line('Cleared today ' + v.today + '  ·  in all ' + v.total + '  ·  checks ' + v.checks, t.dim);
            if (last && last.note && !busy) line(last.note, last.result === 'kept' || last.result === 'partly' ? t.warn : t.dim, 20);
        }
        const fitW = (cv, s, size, w) => {
            if (cv.textWidth(s, size) <= w) return s;
            let k = s.length;
            while (k > 1 && cv.textWidth(s.slice(0, k) + '…', size) > w) k--;
            return s.slice(0, k) + '…';
        };
        function historyPanel(cv, t, v) {
            const p = G.panel(cv, t, 948, 56, 628, 456, 'History');
            const rows = v.history.slice(0, Math.max(1, Math.floor((p.h - 92) / 40)));
            if (!rows.length) { cv.text('Nothing yet', 972, 170, 24, t.dim); return; }
            G.table(cv, t, 972, 108, 580, [
                { label: 'When', w: 150 }, { label: 'Why', w: 150 }, { label: 'Result', w: 280 },
            ], rows.map((r) => {
                const bad = r.result === 'kept' || r.result === 'error' || r.result === 'nolink' || r.result === 'noanswer';
                const good = r.result === 'cleared';
                return [{ text: clock(r.at), color: t.dim }, fitW(cv, r.reason, 20, 140),
                    { text: fitW(cv, resultText(r), 20, 276), color: bad ? t.warn : good ? GO : t.text }];
            }), { rowH: 40, size: 20 });
        }

        let drawn = -1, lastSec = -1;
        async function render(force) {
            const v = cleaner.view(), sec = Math.floor(Date.now() / 1000);
            // the countdown moves once a second; otherwise only changes are drawn
            if (!force && drawn === version && sec === lastSec && !v.busy) return;
            drawn = version; lastSec = sec;
            const t = ctx.theme();
            const cv = ctx.canvas(W, H).clear(t.bg);
            codesPanel(cv, t, v);
            historyPanel(cv, t, v);
            const auto = settings.get('auto') !== false;
            G.frame(cv, t, ['Flap Cleaner'], 0, [auto ? { text: 'Auto · ' + settings.get('interval') + ' min', color: GO } : { text: 'Auto off', color: 'warn' }]);
            await ui.image('MAIN_GFX', cv);
        }
        loop = ctx.loop('MAIN', 2, () => render(false));

        // opened: a check at once (unless one ran within the last minute)
        const shown = (on) => {
            if (!on) return;
            changed(); setTimeout(changed, 600);
            if (settings.get('onOpen') !== false && !cleaner.busy && Date.now() - cleaner.lastRunAt > OPEN_GAP_MS) setTimeout(() => cleaner.run('app opened'), 1500);
        };
        ui.onVisible((name, on) => { if (name === 'MAIN') shown(on); });
        if (ui.onFocus) ui.onFocus((name, on) => { if (name === 'MAIN' && on) changed(); });
        if (ui.isVisible('MAIN')) shown(true);

        /* ---------- the home-screen widget ---------- */
        const WIDGET_FIT = { large: [0, 0, 0, 0], medium: [0.06, 0.04, 0.06, 0.02], small: [0.11, 0.09, 0.11, 0.05] };
        const wcan = {}, wtext = {};
        function widgetCells(inst, v) {
            const small = !inst.big, n = bgd.next(), last = v.last;
            const short = (c) => { const s = codeState(known(v), c)[0]; return c + ' ' + (/^Cleared/.test(s) ? 'cleared' : /^Not stored/.test(s) ? 'ok' : s.toLowerCase()); };
            const cells = {
                Title: [small ? 'Flap Cleaner' : '', 'Text'],
                TextRecordings: [small ? short(CODES[0]) + '  ' + short(CODES[1]) : '', 'Text'],
                TextCam: [small ? (n.burst ? 'clearing every second' : v.busy ? 'checking...' : n.at ? 'next check ' + mmss(n.at - Date.now()) : n.why) : '', 'Text'],
                ProgressbarVisible: [false, 'Bool'],
                TimeElapsed: [small ? 'cleared today ' + v.today : '', 'Text'],
                TimeRemaining: [small && last ? 'last ' + clock(last.at) : '', 'Text'],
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
            const v = cleaner.view();
            if (inst) widgetCells(inst, v);
            const sw0 = ctx.spec.startWidget || {};
            const [w, h] = sw0.size || [384, 256], key = w + 'x' + h;
            const cv = (wcan[key] = wcan[key] || new ScaledCanvas(w, h, sw0.scale || 1)).clear([0, 0, 0, 0]);
            const t = ctx.theme();
            const safe = sw0.safe || [0.09, 0.1], sf = safe.length === 4 ? safe : [safe[0], safe[1], safe[0], safe[1]];
            const f = WIDGET_FIT[settings.get('widgetFit')] || WIDGET_FIT.medium;
            const x0 = Math.round(w * (sf[0] + f[0])), x1 = w - Math.round(w * (sf[2] + f[2]));
            const y0 = Math.round(h * (sf[1] + f[1])), y1 = h - Math.round(h * (sf[3] + f[3])), iw = x1 - x0;
            // the layout (314 x 168 at full size), scaled into the room and centred
            const s = Math.min(1, iw / 314, (y1 - y0) / 168), top = y0 + Math.round((y1 - y0 - 168 * s) / 2);
            const Y = (q) => top + q * s, F = (q) => q * s;
            const last = v.last;
            const bad = CODES.some((c) => /Back|Not cleared/.test(codeState(known(v), c)[0]));
            cv.text('Radiator flaps', x0, Y(18), F(18), t.text, { font: 'bold', spacing: F(0.3) });
            cv.text(v.busy ? 'CHECKING' : bad ? 'ACTIVE' : last ? 'OK' : '', x1, Y(18), F(15), v.busy ? t.accent2 || t.text : bad ? t.warn : GO, { font: 'bold', spacing: F(0.3), align: 'right' });
            CODES.forEach((code, i) => {
                const y = Y(38 + i * 44), st = codeState(known(v), code), c = t[st[1]] || st[1];
                cv.roundRect(x0, y, iw, F(38), F(6), withAlpha('#ffffff', 0.06));
                cv.text(code, x0 + F(10), y + F(27), F(22), t.text, { font: 'bold' });
                cv.text(st[0], x1 - F(10), y + F(26), F(16), c, { font: 'bold', align: 'right' });
            });
            const n = bgd.next(), yb = Y(160);
            cv.text(n.burst ? 'Clearing every second' : v.busy ? (v.phase || 'Checking...') : n.at ? 'Next check ' + mmss(n.at - Date.now()) : n.why, x0, yb, F(15), n.burst ? t.warn : t.dim, { font: 'bold' });
            cv.text('Today ' + v.today, x1, yb, F(15), t.dim, { font: 'bold', align: 'right' });
            return cv.canvas;
        }
        if (ctx.widget) {
            ctx.widget.loop(1, renderWidget);
            ctx.widget.onChange((why) => { if (why === 'resized' || why === 'placed') Object.keys(wtext).forEach((k) => delete wtext[k]); });
        }

        render(true).then(() => log.info('first frame done')).catch((e) => log.warn('first render: ' + e));
    },
});
