'use strict';
/**
 * pages.js - the app's pages (1600 x 520, the kit's G20-style panels): Dashboard, Trips, Calendar, Stats, Fill-ups,
 * Routes, Phone (the CRM sync: sync.js), Flaps. Each draws from the fuel book (ledger.js), the live values and the fault cleaner; the page's buttons and
 * the calendar's days are touch / controller targets where the kit runs the screen (cv.own).
 *
 *   const P = pages(env);  P.draw(cv, t)   (env: see main.js)
 */
const { withAlpha } = require('./kit/canvas');
const G = require('./kit/gauges');
const { dayKey, keyTime, keyPlus } = require('./ledger');
const { parts, midnight } = require('./clock');
const { dur, clock3, hm, dayName, shortDate, DAYS, MONTHS, MONTHS_LONG } = require('./units');
const { CODES, TEXTS } = require('./cleaner');
const qr = require('./kit/qr');

const W = 1600;
const TABS = ['Dashboard', 'Trips', 'Calendar', 'Stats', 'Fill-ups', 'Routes', 'Phone', 'Flaps'];
const TANK_L = 59;                   // a G20's tank (330i / M340i), raised by any fill-up seen above it
const GO = '#2fd27a';
const M_BLUE = '#2b7de9';
const LBL = { font: 'bold', spacing: 1.2 };

function pages(env) {
    const { ledger, live, cleaner, settings, act, st, sync } = env;
    const U = env.U;
    // the true time (clock.js); sys: the head unit's own, for the fault cleaner's countdowns
    const now_ = () => (env.clock ? env.clock.now() : Date.now());
    const fromSys = (ts) => (env.clock ? env.clock.fromSys(ts) : ts);
    const h24 = () => settings.get('clock') === '24';
    const time = (t) => hm(t, h24());
    const red = (t) => t.sel || t.crit;

    /* ---------------- drawing helpers ---------------- */
    const fit = (cv, s, size, w, opt) => {
        s = String(s);
        if (cv.textWidth(s, size, opt) <= w) return s;
        while (s.length > 1 && cv.textWidth(s + '…', size, opt) > w) s = s.slice(0, -1);
        return s + '…';
    };
    function label(cv, t, s, x, y, o) {
        o = o || {};
        cv.text(String(s).toUpperCase(), x, y, o.size || 15, o.color || t.dim, Object.assign({ align: o.align || 'left' }, LBL));
    }
    /** a number and its unit on one baseline; align left / right / center; returns the width */
    function num(cv, t, s, x, y, size, o) {
        o = o || {};
        const us = o.unit ? ' ' + o.unit : '', uz = o.unitSize || Math.max(16, Math.round(size * 0.34));
        // the number font's big sizes hold no '$': a smaller one in front, raised as on a price tag
        const cash = size * (cv.textScale || 1) > 40 && /^-?\$/.test(s), neg = cash && s[0] === '-', body = cash ? s.slice(neg ? 2 : 1) : s;
        const dz = Math.round(size * 0.5), dw = cash ? cv.textWidth((neg ? '-' : '') + '$', dz, { font: 'bold' }) + 2 : 0;
        const nw = cv.textWidth(body, size, { font: o.font || 'num' }), uw = us ? cv.textWidth(us, uz, { font: 'bold' }) : 0, w = dw + nw + uw;
        const x0 = o.align === 'right' ? x - w : o.align === 'center' ? x - w / 2 : x;
        if (cash) cv.text((neg ? '-' : '') + '$', x0, y - size * 0.3, dz, o.color || t.text, { font: 'bold' });
        cv.text(body, x0 + dw, y, size, o.color || t.text, { font: o.font || 'num' });
        if (us) cv.text(us, x0 + dw + nw, y, uz, o.unitColor || t.dim, { font: 'bold' });
        return w;
    }
    /** label over a number: a column of a metric row */
    function metric(cv, t, x, y, name, value, unit, o) {
        label(cv, t, name, x, y, { size: 14, align: (o && o.align) || 'left' });
        num(cv, t, value, x, y + 44, (o && o.size) || 38, Object.assign({ unit }, o || {}));
    }
    /** a thin rule */
    const rule = (cv, x, y, w, a) => cv.fillRect(x, y, w, 1, withAlpha('#ffffff', a || 0.1));
    /** the M stripes, small (a tab, a header line) */
    function mark(cv, t, x, y, w) {
        const s = t.stripes || [t.accent], g = 2, sw = (w - g * (s.length - 1)) / s.length;
        s.forEach((c, i) => cv.fillRect(x + i * (sw + g), y, sw, 4, c));
    }
    const pillTxt = (cv, t, x, y, text, color, o) => {
        const size = (o && o.size) || 16, lead = (o && o.lead) || 0, w = cv.textWidth(text.toUpperCase(), size, LBL) + 26 + lead, h = size + 14;
        const x0 = o && o.align === 'right' ? x - w : x;
        cv.roundRect(x0, y, w, h, h / 2, withAlpha(color, 0.2));
        cv.strokeRoundRect(x0, y, w, h, h / 2, 1, withAlpha(color, 0.6));
        cv.text(text.toUpperCase(), x0 + lead + (w - lead) / 2, y + h / 2 + size * 0.36, size, color, Object.assign({ align: 'center' }, LBL));
        return w;
    };
    /** 'x mi · y gal · z MPG' */
    const sub = (a) => U.dist(a.km) + ' ' + U.distU + '  ·  ' + U.vol(a.l) + ' ' + U.volU + '  ·  ' + U.econ(a.km, a.l) + ' ' + U.econU;

    /* scrolled lists: st.scroll[key] = { y, max } */
    let gliding = false;
    function scrolled(cv, t, key, x, top, w, bottom, contentH, draw) {
        const s = st.scroll[key] || (st.scroll[key] = { y: 0, max: 0 });
        s.max = Math.max(0, contentH - (bottom - top));
        s.y = G.clamp(s.y, 0, s.max);
        const sy = cv.own ? G.smooth('fuelScroll:' + key, s.y, 22) : 0;
        if (Math.abs(sy - s.y) > 0.5) gliding = true;
        cv.clip(x, top, w, bottom - top);
        draw(sy);
        cv.noclip();
        if (!s.max || !cv.own) return;
        const vis = bottom - top, bh = Math.max(40, vis * vis / (vis + s.max));
        const bar = { x: x + w - 8, y: top + (vis - bh) * sy / s.max, w: 6, h: bh };
        cv.roundRect(bar.x, bar.y, bar.w, bar.h, 3, withAlpha(t.text, 0.3));
        cv.scroll = { y: top, bar };
        st.scrollKey = key;
    }

    /* ---------------- Dashboard ---------------- */
    function dashboard(cv, t) {
        const now = now_(), bottom = G.pageBottom(cv);
        // Trip A
        {
            const p = G.panel(cv, t, 24, 50, 492, 462, 'Trip A'), a = ledger.tripA, y = p.y, x = p.x;
            cv.text('since ' + shortDate(a.since) + ', ' + parts(a.since).y, x + p.w - 20, y + 40, 18, t.dim, { align: 'right' });
            num(cv, t, U.dist(a.km), x + 22, y + 150, 92, { unit: U.distU, unitSize: 30 });
            const cw = (p.w - 44) / 3;
            metric(cv, t, x + 22, y + 196, 'Fuel', U.vol(a.l), U.volU);
            metric(cv, t, x + 22 + cw, y + 196, 'Cost', U.money(a.cost), '');
            metric(cv, t, x + 22 + 2 * cw, y + 196, U.econU === 'MPG' ? 'Economy' : 'Average', U.econ(a.km, a.l), U.econU === 'MPG' ? 'MPG' : '');
            rule(cv, x + 22, y + 270, p.w - 44);
            cv.text('Driving ' + dur(a.driveMs) + '   ·   idle ' + dur(a.idleMs) + '   ·   ' + U.perDist(a.cost, a.km), x + 22, y + 304, 20, t.dim);
            const by = p.y + p.h - 76;
            const rw = G.button(cv, t, x + 22, by, 170, 54, 'Reset', () => act.resetA(), { key: 'resetA', confirm: true });
            const prev = a.prev;
            if (prev && now - (prev.until || 0) < 86400000) G.button(cv, t, x + 22 + rw + 14, by, 190, 54, 'Undo reset', () => act.undoA(), { key: 'undoA' });
            else if (cv.own) cv.text('Counts every mile until you reset it', x + 22 + rw + 18, by + 34, 18, t.dim);
            if (!cv.own) cv.text('Reset: on the screen with touch', x + 22, by + 34, 18, t.dim);
        }
        // Route
        {
            const p = G.panel(cv, t, 532, 50, 492, 462, 'Route'), r = ledger.route, x = p.x, y = p.y, on = r.on;
            const shown = on ? r : r.last;
            if (on) {
                const blink = Math.floor(now / 600) % 2 === 0;
                const w = pillTxt(cv, t, x + p.w - 20, y + 14, 'REC  ' + clock3(now - r.start), red(t), { align: 'right', size: 17, lead: 12 });
                cv.circle(x + p.w - 20 - w + 18, y + 30, 5, blink ? red(t) : withAlpha(red(t), 0.3));
            } else pillTxt(cv, t, x + p.w - 20, y + 14, shown ? 'Last route' : 'Ready', t.dim, { align: 'right', size: 16 });
            const z = shown || { km: 0, l: 0, cost: 0, driveMs: 0, idleMs: 0 }, c = on ? t.text : withAlpha(t.text, shown ? 0.62 : 0.35);
            num(cv, t, U.dist(z.km), x + 22, y + 150, 92, { unit: U.distU, unitSize: 30, color: c });
            const cw = (p.w - 44) / 3;
            metric(cv, t, x + 22, y + 196, 'Fuel', U.vol(z.l), U.volU, { color: c });
            metric(cv, t, x + 22 + cw, y + 196, 'Cost', U.money(z.cost), '', { color: c });
            metric(cv, t, x + 22 + 2 * cw, y + 196, U.econU === 'MPG' ? 'Economy' : 'Average', U.econ(z.km, z.l), U.econU === 'MPG' ? 'MPG' : '', { color: c });
            rule(cv, x + 22, y + 270, p.w - 44);
            const line = on ? 'Started ' + time(r.start) + (dayKey(r.start) !== dayKey(now) ? ', ' + shortDate(r.start) : '') + '   ·   driving ' + dur(r.driveMs) + '   ·   ' + U.perDist(r.cost, r.km)
                : shown ? shortDate(shown.start) + ', ' + time(shown.start) + ' – ' + time(shown.end) + '   ·   ' + dur(shown.end - shown.start)
                    : 'Start a route to count a shift or an errand';
            cv.text(fit(cv, line, 20, p.w - 44), x + 22, y + 304, 20, t.dim);
            const by = p.y + p.h - 76;
            if (cv.own) {
                G.button(cv, t, x + 22, by, p.w - 44, 54, on ? 'Stop route' : 'Start route', () => act.route(), { key: 'route', primary: true, color: on ? t.crit : M_BLUE });
            } else cv.text('Start / Stop: the Route button below', x + 22, by + 34, 18, t.dim);
        }
        // Spending + now + price
        {
            const p = G.panel(cv, t, 1040, 50, 536, 462, 'Spending'), x = p.x, y = p.y, w = p.w;
            const today = ledger.day(dayKey(now)), ws = settings.get('weekStart') === 'mon' ? 1 : 0;
            const wk = ledger.period('week', 0, ws), mo = ledger.period('month', 0);
            const rows = [['Today', today], ['This week', ledger.sum(wk.from, wk.to)], ['This month', ledger.sum(mo.from, mo.to)]];
            rows.forEach((rw, i) => {
                const ry = y + 62 + i * 70;
                cv.text(rw[0], x + 20, ry + 28, 22, t.text, { font: 'bold' });
                cv.text(fit(cv, U.dist(rw[1].km) + ' ' + U.distU + '  ·  ' + U.vol(rw[1].l) + ' ' + U.volU, 17, w - 220), x + 20, ry + 54, 17, t.dim);
                num(cv, t, U.money(rw[1].cost), x + w - 20, ry + 46, 40, { align: 'right', color: rw[1].cost > 0 ? t.text : t.dim });
                if (i < 2) rule(cv, x + 20, ry + 68, w - 40, 0.07);
            });
            // now: the economy while moving, the burn while standing
            const ny = y + 284;
            rule(cv, x + 20, ny - 10, w - 40, 0.14);
            label(cv, t, 'Now', x + 20, ny + 18);
            const v = live.speed, l = live.lph, on = live.on;
            let big = '--', unit = '', frac = 0, note = '';
            if (on === false && !(v > 2)) { big = 'Off'; note = 'engine off'; }
            else if (l === null || l === undefined) { big = '--'; note = 'waiting for the engine unit'; }
            else if (v > 3) {
                const e = live.econ;
                big = e === null || e === undefined ? '--' : U.econU === 'MPG' ? (e > 99 ? '99+' : e.toFixed(1)) : e.toFixed(1);
                unit = U.econU; frac = U.econU === 'MPG' ? Math.min(1, (e || 0) / 50) : Math.max(0, 1 - (e || 0) / 20);
                note = U.speed(v) + ' ' + U.speedU;
            } else { big = U.vol(l * 1, 2); unit = U.volU + '/h'; note = 'standing'; }
            num(cv, t, big, x + 90, ny + 22, 34, { unit });
            cv.text(note + (live.src && live.src !== 'engine off' ? '  ·  ' + live.src : ''), x + w - 20, ny + 18, 16, t.dim, { align: 'right' });
            // the economy bar
            const bx = x + 20, bw = w - 40, byy = ny + 34;
            cv.roundRect(bx, byy, bw, 8, 4, t.track);
            if (frac > 0) cv.rampRect(bx, byy, Math.max(8, bw * frac), 8, 4, [withAlpha(red(t), 0.9), withAlpha(t.accent2 || M_BLUE, 0.95)], bx, bw);
            // tank and range
            const tank = ledger.tank, range = ledger.range;
            cv.text('Tank ' + (tank !== null ? U.vol(tank, 1) + ' ' + U.volU : '--') + '   ·   range ' + (range !== null ? U.dist(range, 0) + ' ' + U.distU : '--')
                + (ledger.odo !== null ? '   ·   ' + U.dist(ledger.odo, 0) + ' ' + U.distU : ''), x + 20, ny + 74, 18, t.dim);
            // the price, - / + in cents and dimes
            const py = p.y + p.h - 70;
            rule(cv, x + 20, py - 12, w - 40, 0.14);
            label(cv, t, 'Fuel price', x + 20, py + 16);
            num(cv, t, U.price(ledger.perL), x + 20, py + 50, 30, { unit: U.priceU, unitSize: 17 });
            if (cv.own) {
                let bx2 = x + w - 20;
                [['+0.10', 0.10], ['+0.01', 0.01], ['-0.01', -0.01], ['-0.10', -0.10]].forEach((b) => {
                    bx2 -= 70;
                    G.button(cv, t, bx2, py + 4, 64, 46, b[0], () => act.price(b[1]), { key: 'price' + b[0] });
                    bx2 -= 6;
                });
            }
        }
        void bottom;
    }

    /* ---------------- Trips ---------------- */
    function tripRow(cv, t, x, y, w, tr, o) {
        const live = tr.live, c = live ? t.text : t.text;
        const span = time(tr.start) + ' – ' + (live ? 'now' : time(tr.end));
        cv.text(span, x + 20, y + 30, 22, c, { font: 'bold' });
        if (tr.carry) pillTxt(cv, t, x + 330, y + 12, live ? 'Live · after midnight' : 'After midnight', live ? red(t) : t.accent2 || M_BLUE, { size: 14 });
        cv.text((tr.carry ? 'trip since ' + time(tr.from) + '  ·  ' : '') + dur(tr.end - tr.start) + (tr.idleMs > 60000 ? '  ·  idle ' + dur(tr.idleMs) : '') + (o && o.date ? '  ·  ' + dayName(tr.start) : ''), x + 20, y + 54, 16, t.dim);
        if (tr.carry) { /* its own word above */ } else if (live) pillTxt(cv, t, x + 330, y + 12, o && o.tag ? o.tag : 'Live', red(t), { size: 14 });
        else if (o && o.tag) pillTxt(cv, t, x + 330, y + 12, o.tag, t.accent2 || M_BLUE, { size: 14 });
        const cols = [[x + w * 0.50, U.dist(tr.km), U.distU], [x + w * 0.64, U.vol(tr.l), U.volU], [x + w * 0.79, U.econ(tr.km, tr.l), U.econU === 'MPG' ? 'MPG' : '']];
        cols.forEach((cc) => num(cv, t, cc[1], cc[0], y + 40, 26, { align: 'right', unit: cc[2], unitSize: 16 }));
        num(cv, t, U.money(tr.cost), x + w - 24, y + 40, 28, { align: 'right', color: live ? red(t) : t.text });
    }
    function trips(cv, t) {
        const p = G.panel(cv, t, 24, 50, 1552, 462, 'Trips');
        const m30 = ledger.sum(keyPlus(dayKey(now_()), -29), dayKey(now_()));
        cv.text('Last 30 days:  ' + m30.n + ' trips  ·  ' + U.dist(m30.km) + ' ' + U.distU + '  ·  ' + U.vol(m30.l) + ' ' + U.volU + '  ·  ' + U.money(m30.cost),
            p.x + p.w - 20, p.y + 40, 20, t.dim, { align: 'right' });
        const list = ledger.recent(300);
        const top = p.y + 92, bottom = p.y + p.h - 8, x = p.x, w = p.w;
        // column heads
        const heads = [['Time', x + 20, 'left'], ['Distance', x + w * 0.50, 'right'], ['Fuel', x + w * 0.64, 'right'], ['Economy', x + w * 0.79, 'right'], ['Cost', x + w - 24, 'right']];
        heads.forEach((hd) => label(cv, t, hd[0], hd[1], p.y + 78, { size: 13, align: hd[2] }));
        if (!list.length) { cv.text('No trips yet: they are counted by themselves from the next engine start', x + 20, top + 60, 24, t.dim); return; }
        // rows: a day's heading, then its trips
        const rows = [];
        let day = null;
        list.forEach((tr) => {
            const k = dayKey(tr.start);
            if (k !== day) { day = k; rows.push({ head: k, h: 46 }); }
            rows.push({ tr, h: 66 });
        });
        const H = rows.reduce((a, r) => a + r.h, 0);
        scrolled(cv, t, 'trips', x, top, w, bottom, H, (sy) => {
            let y = top - sy;
            rows.forEach((r) => {
                if (y + r.h >= top && y <= bottom) {
                    if (r.head) {
                        const d = ledger.day(r.head);
                        cv.fillRect(x + 8, y + 6, w - 16, r.h - 8, withAlpha('#ffffff', 0.05));
                        cv.fillRect(x + 8, y + 6, 4, r.h - 8, red(t));
                        cv.text(dayName(keyTime(r.head)).toUpperCase(), x + 24, y + 33, 18, t.text, LBL);
                        cv.text(d.n + (d.n === 1 ? ' trip' : ' trips') + '  ·  ' + U.dist(d.km) + ' ' + U.distU + '  ·  ' + U.vol(d.l) + ' ' + U.volU + '  ·  ' + U.money(d.cost),
                            x + w - 24, y + 33, 18, t.dim, { align: 'right' });
                    } else {
                        tripRow(cv, t, x, y, w, r.tr);
                        rule(cv, x + 20, y + r.h - 1, w - 40, 0.06);
                    }
                }
                y += r.h;
            });
        });
    }

    /* ---------------- Calendar ---------------- */
    function calendar(cv, t) {
        const now = now_(), cm = st.calMonth, ws = settings.get('weekStart') === 'mon' ? 1 : 0;
        const firstWd = parts(midnight(cm.y, cm.m, 1)).wd, ndays = new Date(Date.UTC(cm.y, cm.m + 1, 0)).getUTCDate();
        const p = G.panel(cv, t, 24, 50, 900, 462, MONTHS_LONG[cm.m] + ' ' + cm.y), x = p.x, y = p.y;
        const mk = cm.y + '-' + (cm.m < 9 ? '0' : '') + (cm.m + 1);
        const tot = ledger.sum(mk + '-01', mk + '-31');
        // month nav
        if (cv.own) {
            G.button(cv, t, x + p.w - 20 - 56, y + 10, 56, 42, '>', () => act.month(1), { key: 'calNext' });
            G.button(cv, t, x + p.w - 20 - 56 - 64, y + 10, 56, 42, '<', () => act.month(-1), { key: 'calPrev' });
            G.button(cv, t, x + p.w - 20 - 56 - 64 - 108, y + 10, 100, 42, 'Today', () => act.today(), { key: 'calToday' });
        }
        cv.text(U.money(tot.cost) + '  ·  ' + U.dist(tot.km, 0) + ' ' + U.distU, x + 300, y + 40, 22, tot.cost > 0 ? t.text : t.dim, { font: 'bold' });
        // the grid
        const gx = x + 18, gw = p.w - 36, cw = gw / 7, gy = y + 92, rowsN = Math.ceil(((firstWd - ws + 7) % 7 + ndays) / 7);
        const ch = Math.min(64, (p.y + p.h - 12 - gy) / rowsN);
        for (let i = 0; i < 7; i++) label(cv, t, DAYS[(i + ws) % 7], gx + i * cw + cw / 2, y + 80, { size: 14, align: 'center', color: (i + ws) % 7 === 0 || (i + ws) % 7 === 6 ? withAlpha(t.dim, 0.7) : t.dim });
        let max = 0;
        for (let d = 1; d <= ndays; d++) max = Math.max(max, ledger.day(mk + '-' + (d < 10 ? '0' : '') + d).cost);
        const todayK = dayKey(now), off = (firstWd - ws + 7) % 7;
        for (let d = 1; d <= ndays; d++) {
            const k = mk + '-' + (d < 10 ? '0' : '') + d, di = off + d - 1, cx = gx + (di % 7) * cw, cy = gy + Math.floor(di / 7) * ch;
            const tot1 = ledger.day(k), r = max > 0 ? tot1.cost / max : 0, future = k > todayK, sel = k === st.calDay;
            const top1 = max > 0 && tot1.cost === max;
            const fill = tot1.cost > 0 || tot1.km > 0.05 ? (top1 ? withAlpha(red(t), 0.85) : withAlpha(M_BLUE, 0.16 + 0.6 * r)) : withAlpha('#ffffff', future ? 0.015 : 0.04);
            cv.roundRect(cx + 3, cy + 3, cw - 6, ch - 6, 8, fill);
            if (sel) cv.strokeRoundRect(cx + 2, cy + 2, cw - 4, ch - 4, 9, 2.5, t.text);
            else if (k === todayK) cv.strokeRoundRect(cx + 3, cy + 3, cw - 6, ch - 6, 8, 1.5, withAlpha(t.accent2 || M_BLUE, 0.9));
            cv.text(String(d), cx + 14, cy + 26, 18, future ? withAlpha(t.dim, 0.5) : k === todayK ? (t.accent2 || M_BLUE) : t.text, { font: 'bold' });
            if (tot1.cost > 0) cv.text(U.money(tot1.cost, tot1.cost >= 100 ? 0 : 2), cx + cw - 12, cy + ch - 14, 18, '#ffffff', { align: 'right', font: 'bold' });
            if (cv.own) cv.target(cx + 3, cy + 3, cw - 6, ch - 6, () => act.pickDay(k), 'cal' + k, 8);
        }
        // the day picked
        const dk = st.calDay || todayK, dt = keyTime(dk), dd = ledger.day(dk);
        const q = G.panel(cv, t, 940, 50, 636, 462, dayName(dt)), qx = q.x, qy = q.y, qw = q.w;
        const tiles = [['Cost', U.money(dd.cost), ''], ['Distance', U.dist(dd.km), U.distU], ['Fuel', U.vol(dd.l), U.volU], [U.econU === 'MPG' ? 'Economy' : 'Average', U.econ(dd.km, dd.l), U.econU === 'MPG' ? 'MPG' : '']];
        const tw = (qw - 40) / 4;
        tiles.forEach((tl, i) => {
            const tx = qx + 20 + i * tw;
            cv.roundRect(tx, qy + 60, tw - 10, 84, 10, withAlpha('#ffffff', 0.05));
            label(cv, t, tl[0], tx + 14, qy + 84, { size: 13 });
            num(cv, t, tl[1], tx + 14, qy + 126, 30, { unit: tl[2], unitSize: 15, color: i === 0 && dd.cost > 0 ? t.text : t.text });
        });
        const list = ledger.tripsOf(dk).map((tr) => ({ tr })).concat(ledger.routesOf(dk).map((r) => ({ tr: r, route: true })));
        list.sort((a, b) => b.tr.start - a.tr.start);
        const top = qy + 158, bottom = qy + q.h - 8;
        if (!list.length) { cv.text(dk > todayK ? 'Not yet' : 'No driving this day', qx + 20, top + 44, 22, t.dim); return; }
        const H = list.length * 62;
        scrolled(cv, t, 'day', qx, top, qw, bottom, H, (sy) => {
            list.forEach((it, i) => {
                const y = top - sy + i * 62, tr = it.tr;
                if (y + 62 < top || y > bottom) return;
                const span = time(tr.start) + ' – ' + (tr.live ? 'now' : time(tr.end));
                cv.text(span, qx + 20, y + 28, 20, t.text, { font: 'bold' });
                cv.text(dur(tr.end - tr.start) + '  ·  ' + U.dist(tr.km) + ' ' + U.distU + '  ·  ' + U.vol(tr.l) + ' ' + U.volU, qx + 20, y + 52, 16, t.dim);
                if (it.route) pillTxt(cv, t, qx + 290, y + 8, tr.live ? 'Route · rec' : 'Route', t.accent2 || M_BLUE, { size: 13 });
                else if (tr.carry) pillTxt(cv, t, qx + 290, y + 8, tr.live ? 'Live · since ' + time(tr.from) : 'Trip since ' + time(tr.from), tr.live ? red(t) : t.accent2 || M_BLUE, { size: 13 });
                else if (tr.live) pillTxt(cv, t, qx + 290, y + 8, 'Live', red(t), { size: 13 });
                num(cv, t, U.money(tr.cost), qx + qw - 24, y + 38, 26, { align: 'right' });
                rule(cv, qx + 20, y + 61, qw - 40, 0.06);
            });
        });
    }

    /* ---------------- Stats ---------------- */
    function stats(cv, t) {
        const kind = st.statsKind, back = st.statsBack, ws = settings.get('weekStart') === 'mon' ? 1 : 0;
        const per = ledger.period(kind, back, ws), prev = ledger.period(kind, back + 1, ws);
        const title = kind === 'week' ? shortDate(per.a) + ' – ' + shortDate(per.b) : kind === 'month' ? MONTHS_LONG[parts(per.a).m] + ' ' + parts(per.a).y : String(parts(per.a).y);
        const p = G.panel(cv, t, 24, 50, 1040, 462, title), x = p.x, y = p.y;
        if (cv.own) {
            G.segment(cv, t, x + p.w - 20 - 330 - 136, y + 10, 330, 42, [
                { label: 'Week', on: kind === 'week', run: () => act.stats('week'), key: 'stWeek' },
                { label: 'Month', on: kind === 'month', run: () => act.stats('month'), key: 'stMonth' },
                { label: 'Year', on: kind === 'year', run: () => act.stats('year'), key: 'stYear' },
            ]);
            G.button(cv, t, x + p.w - 20 - 56, y + 10, 56, 42, '>', () => act.statsBack(-1), { key: 'stNext', busy: back === 0 });
            G.button(cv, t, x + p.w - 20 - 56 - 64, y + 10, 56, 42, '<', () => act.statsBack(1), { key: 'stPrev' });
        }
        // bars: a day each (week, month), a month each (year)
        const todayK = dayKey(now_());
        let bars;
        if (kind === 'year') {
            const yy = parts(per.a).y;
            bars = MONTHS.map((mn, i) => {
                const mk = yy + '-' + (i < 9 ? '0' : '') + (i + 1), s = ledger.sum(mk + '-01', mk + '-31');
                return { label: mn, v: s.cost, now: todayK.slice(0, 7) === mk, future: mk > todayK.slice(0, 7) };
            });
        } else {
            bars = per.days.map((k, i) => ({ label: kind === 'week' ? DAYS[parts(keyTime(k)).wd] : (i % 5 === 0 || i === per.days.length - 1 ? String(i + 1) : ''),
                v: ledger.day(k).cost, now: k === todayK, future: k > todayK }));
        }
        const cx = x + 70, cw = p.w - 100, cy = y + 96, chh = p.y + p.h - 50 - cy;
        const max = Math.max(1, bars.reduce((a, b) => Math.max(a, b.v), 0));
        const step = G.niceStep(max, 4), top = Math.ceil(max / step) * step;
        for (let v = 0; v <= top + 1e-9; v += step) {
            const yy = cy + chh - v / top * chh;
            cv.fillRect(cx, Math.round(yy), cw, 1, withAlpha(t.tick, v === 0 ? 0.6 : 0.22));
            cv.text('$' + (step < 1 ? v.toFixed(2) : v.toFixed(0)), cx - 10, yy + 6, 15, t.dim, { align: 'right' });
        }
        const bw = cw / bars.length, few = bars.length <= 12;
        bars.forEach((b, i) => {
            const bh = b.v / top * chh, bx = cx + i * bw + bw * 0.18, w2 = bw * 0.64;
            if (b.v > 0) {
                cv.roundRect(bx, cy + chh - bh, w2, bh, Math.min(6, w2 / 2), b.now ? red(t) : withAlpha(t.accent2 || M_BLUE, 0.85));
                if (few) cv.text(U.money(b.v, b.v >= 100 ? 0 : 2), bx + w2 / 2, cy + chh - bh - 8, 15, t.text, { align: 'center', font: 'bold' });
            } else if (!b.future) cv.roundRect(bx, cy + chh - 3, w2, 3, 1.5, withAlpha('#ffffff', 0.12));
            if (b.label) cv.text(b.label, bx + w2 / 2, cy + chh + 24, 15, b.now ? t.text : t.dim, { align: 'center', font: b.now ? 'bold' : 'label' });
        });
        // the average a day (days so far in the period)
        const s = ledger.sum(per.from, per.to);
        const elapsed = per.days.filter((k) => k <= todayK).length || 1, partial = elapsed < per.days.length;
        // the period going on: against the same number of days of the one before (a whole week against 3 days says nothing)
        const sp = ledger.sum(prev.from, partial ? prev.days[Math.min(elapsed, prev.days.length) - 1] : prev.to);
        if (kind !== 'year' && s.cost > 0) {
            const avg = s.cost / elapsed, ay = cy + chh - avg / top * chh;
            for (let xx = cx; xx < cx + cw; xx += 14) cv.fillRect(xx, ay, 7, 1.5, withAlpha(t.text, 0.55));
            cv.text('avg ' + U.money(avg) + '/day', cx + cw, ay - 6, 14, t.text, { align: 'right', font: 'bold' });
        }
        // the totals
        const q = G.panel(cv, t, 1080, 50, 496, 462, 'Totals'), qx = q.x, qy = q.y, qw = q.w;
        num(cv, t, U.money(s.cost), qx + 20, qy + 118, 64);
        if (sp.cost > 0) {
            const d = (s.cost - sp.cost) / sp.cost * 100, up = d >= 0;
            const before = kind === 'week' ? 'last week' : kind === 'month' ? 'last month' : 'last year';
            cv.text(Math.abs(d) < 0.5 ? 'Same as ' + (partial ? 'these days ' + before : before) : (up ? '+' : '-') + Math.abs(d).toFixed(0) + '% vs ' + (partial ? 'same days ' + before : before),
                qx + qw - 20, qy + 40, 17, up ? t.warn : GO, { align: 'right', font: 'bold' });
        }
        const lines = [
            ['Distance', U.dist(s.km) + ' ' + U.distU],
            ['Fuel', U.vol(s.l) + ' ' + U.volU],
            [U.econU === 'MPG' ? 'Economy' : 'Average', U.econ(s.km, s.l) + ' ' + U.econU],
            ['Cost per ' + U.distU, U.perDist(s.cost, s.km)],
            [kind === 'year' ? 'Per month' : 'Per day', kind === 'year' ? U.money(s.cost / Math.max(1, parts(Math.min(now_(), per.b)).m + 1)) : U.money(s.cost / elapsed)],
            ['Trips  ·  driving', s.n + '  ·  ' + dur(s.driveMs)],
        ];
        lines.forEach((ln, i) => {
            const ly = qy + 160 + i * 47;
            cv.text(ln[0], qx + 20, ly + 26, 20, t.dim);
            cv.text(ln[1], qx + qw - 20, ly + 26, 22, t.text, { align: 'right', font: 'bold' });
            if (i < lines.length - 1) rule(cv, qx + 20, ly + 40, qw - 40, 0.06);
        });
    }

    /* ---------------- Routes ---------------- */
    function routes(cv, t) {
        const p = G.panel(cv, t, 24, 50, 1552, 462, 'Routes'), x = p.x, w = p.w, on = ledger.route.on;
        const mo = ledger.period('month', 0), inMonth = ledger.routeList().filter((r) => dayKey(r.start) >= mo.from);
        const ms = inMonth.reduce((a, r) => { a.km += r.km; a.cost += r.cost; return a; }, { km: 0, cost: 0 });
        cv.text('This month:  ' + inMonth.length + (inMonth.length === 1 ? ' route' : ' routes') + '  ·  ' + U.dist(ms.km) + ' ' + U.distU + '  ·  ' + U.money(ms.cost),
            x + 300, p.y + 40, 20, t.dim);
        if (cv.own) G.button(cv, t, x + w - 20 - 220, p.y + 10, 220, 44, on ? 'Stop route' : 'Start route', () => act.route(), { key: 'route2', primary: true, color: on ? t.crit : M_BLUE });
        const heads = [['Route', x + 20, 'left'], ['Distance', x + w * 0.50, 'right'], ['Fuel', x + w * 0.64, 'right'], ['Economy', x + w * 0.79, 'right'], ['Cost', x + w - 24, 'right']];
        heads.forEach((hd) => label(cv, t, hd[0], hd[1], p.y + 78, { size: 13, align: hd[2] }));
        const list = ledger.routeList(500), top = p.y + 92, bottom = p.y + p.h - 8;
        if (!list.length) { cv.text('No routes yet. Start one before a shift or an errand: it counts until you stop it, the car switched off in between too.', x + 20, top + 60, 22, t.dim); return; }
        scrolled(cv, t, 'routes', x, top, w, bottom, list.length * 70, (sy) => {
            list.forEach((r, i) => {
                const y = top - sy + i * 70;
                if (y + 70 < top || y > bottom) return;
                if (r.live) cv.fillRect(x + 8, y + 4, w - 16, 62, withAlpha(red(t), 0.08));
                cv.text('#' + (r.n || '') + '   ' + dayName(r.start), x + 20, y + 30, 22, t.text, { font: 'bold' });
                cv.text(time(r.start) + ' – ' + (r.live ? 'now' : time(r.end) + (dayKey(r.end) !== dayKey(r.start) ? ' ' + shortDate(r.end) : '')) + '  ·  ' + (r.live ? clock3(now_() - r.start) : dur(r.end - r.start))
                    + '  ·  driving ' + dur(r.driveMs), x + 20, y + 56, 16, t.dim);
                if (r.live) pillTxt(cv, t, x + 420, y + 12, 'Rec', red(t), { size: 14 });
                const cols = [[x + w * 0.50, U.dist(r.km), U.distU], [x + w * 0.64, U.vol(r.l), U.volU], [x + w * 0.79, U.econ(r.km, r.l), U.econU === 'MPG' ? 'MPG' : '']];
                cols.forEach((cc) => num(cv, t, cc[1], cc[0], y + 42, 26, { align: 'right', unit: cc[2], unitSize: 16 }));
                num(cv, t, U.money(r.cost), x + w - 24, y + 42, 28, { align: 'right', color: r.live ? red(t) : t.text });
                rule(cv, x + 20, y + 69, w - 40, 0.06);
            });
        });
    }

    /* ---------------- Fill-ups (refuel.js) ---------------- */
    /** distance from the fill-up before: the odometer's, else the app's own count */
    const fillKm = (f) => (f.odo !== null && f.odo !== undefined && f.prevOdo !== null && f.prevOdo !== undefined && f.odo > f.prevOdo ? f.odo - f.prevOdo : f.kmSince || 0);
    function fillups(cv, t) {
        const tankCap = Math.max(TANK_L, ...ledger.refuels.map((f) => f.after || 0));
        // the tank now
        {
            const p = G.panel(cv, t, 24, 50, 492, 462, 'Tank'), x = p.x, y = p.y, lv = ledger.tank, rg = ledger.range;
            num(cv, t, lv !== null ? U.vol(lv, 1) : '--', x + 22, y + 140, 84, { unit: U.volU, unitSize: 28 });
            cv.text('of ~' + U.vol(tankCap, 1) + ' ' + U.volU, x + p.w - 22, y + 40, 18, t.dim, { align: 'right' });
            const bx = x + 22, bw = p.w - 44, by = y + 166, f = lv !== null ? Math.max(0, Math.min(1, lv / tankCap)) : 0;
            cv.roundRect(bx, by, bw, 16, 8, t.track);
            if (f > 0) cv.roundRect(bx, by, Math.max(16, bw * f), 16, 8, f < 0.15 ? red(t) : (t.accent2 || M_BLUE));
            [0.25, 0.5, 0.75].forEach((q) => cv.fillRect(bx + bw * q, by + 3, 2, 10, withAlpha(t.bg, 0.6)));
            cv.text('Range ' + (rg !== null ? U.dist(rg, 0) + ' ' + U.distU : '--') + (ledger.odo !== null ? '   ·   odometer ' + U.dist(ledger.odo, 0) + ' ' + U.distU : ''), x + 22, y + 214, 19, t.dim);
            rule(cv, x + 22, y + 236, p.w - 44);
            label(cv, t, 'Since the last fill-up', x + 22, y + 266);
            const fl = ledger.fill, cw = (p.w - 44) / 3;
            metric(cv, t, x + 22, y + 290, 'Distance', U.dist(fl.km), U.distU, { size: 32 });
            metric(cv, t, x + 22 + cw, y + 290, 'Fuel', U.vol(fl.l), U.volU, { size: 32 });
            metric(cv, t, x + 22 + 2 * cw, y + 290, U.econU === 'MPG' ? 'Economy' : 'Average', U.econ(fl.km, fl.l), U.econU === 'MPG' ? 'MPG' : '', { size: 32 });
            const last = ledger.refuels[ledger.refuels.length - 1];
            cv.text(fit(cv, last ? 'Last fill-up ' + dayName(last.at) + ', ' + time(last.at) + '  ·  +' + U.vol(last.l, 1) + ' ' + U.volU + '  ·  ' + (last.paid ? '' : '~') + U.money(last.cost)
                : 'The fill-ups show here by themselves: a tank level ' + U.vol(5, 1) + ' ' + U.volU + ' or more above the one before', 17, p.w - 44), x + 22, p.y + p.h - 22, 17, t.dim);
        }
        // the list
        const p = G.panel(cv, t, 540, 50, 1036, 462, 'Fill-ups'), x = p.x, w = p.w;
        const mo = ledger.period('month', 0), inMonth = ledger.refuels.filter((f) => dayKey(f.at) >= mo.from);
        const ms = inMonth.reduce((a, f) => { a.l += f.l; a.cost += f.cost || 0; return a; }, { l: 0, cost: 0 });
        cv.text('This month:  ' + inMonth.length + (inMonth.length === 1 ? ' fill-up' : ' fill-ups') + '  ·  ' + U.vol(ms.l) + ' ' + U.volU + '  ·  ' + U.money(ms.cost),
            x + w - 20, p.y + 40, 20, t.dim, { align: 'right' });
        const heads = [['Fill-up', x + 20, 'left'], ['Added', x + w * 0.50, 'right'], ['Price', x + w * 0.64, 'right'], ['Economy', x + w * 0.80, 'right'], ['Cost', x + w - 24, 'right']];
        heads.forEach((hd) => label(cv, t, hd[0], hd[1], p.y + 78, { size: 13, align: hd[2] }));
        const list = ledger.refuels.slice().reverse(), top = p.y + 92, bottom = p.y + p.h - 8;
        if (!list.length) {
            cv.text('No fill-up seen yet.', x + 20, top + 50, 24, t.text);
            cv.text('Fill up as always: when the car is on again the app sees the tank higher than before and writes', x + 20, top + 92, 19, t.dim);
            cv.text('the date, how much went in, the money (by the price set here) and the economy since the fill-up before.', x + 20, top + 120, 19, t.dim);
            cv.text('On the phone (the Phone page) the amount from the receipt can be set.', x + 20, top + 148, 19, t.dim);
            return;
        }
        scrolled(cv, t, 'fills', x, top, w, bottom, list.length * 70, (sy) => {
            list.forEach((f, i) => {
                const y = top - sy + i * 70;
                if (y + 70 < top || y > bottom) return;
                cv.text(dayName(f.at), x + 20, y + 30, 22, t.text, { font: 'bold' });
                cv.text(time(f.at) + '  ·  ' + U.vol(f.before, 1) + ' to ' + U.vol(f.after, 1) + ' ' + U.volU + (f.odo !== null && f.odo !== undefined ? '  ·  ' + U.dist(f.odo, 0) + ' ' + U.distU : ''), x + 20, y + 56, 16, t.dim);
                if (f.paid) pillTxt(cv, t, x + 300, y + 10, 'Receipt', GO, { size: 13 });
                num(cv, t, '+' + U.vol(f.l, 1), x + w * 0.50, y + 42, 26, { align: 'right', unit: U.volU, unitSize: 16 });
                num(cv, t, U.price(f.perL), x + w * 0.64, y + 42, 22, { align: 'right', unit: U.priceU, unitSize: 14 });
                const km = fillKm(f), first = !f.prevAt;
                num(cv, t, first || !(km > 0) ? '--' : U.econ(km, f.l), x + w * 0.80, y + 42, 26, { align: 'right', unit: U.econU === 'MPG' ? 'MPG' : '', unitSize: 16, color: first ? t.dim : t.text });
                num(cv, t, (f.paid ? '' : '~') + U.money(f.cost), x + w - 24, y + 42, 28, { align: 'right' });
                rule(cv, x + 20, y + 69, w - 40, 0.06);
            });
        });
    }

    /* ---------------- Phone (sync.js) ---------------- */
    const SYNC_WORD = {
        waiting: ['Starting', 'dim'], syncing: ['Syncing', 'accent2'], ok: ['Synced', GO], offline: ['No internet', 'warn'],
        'no-service': ['Needs the YouTube service', 'crit'], error: ['Server error', 'crit'],
    };
    const ago = (ts) => {
        if (!ts) return 'never';
        const s = Math.max(0, Math.round((now_() - ts) / 1000));
        if (s < 60) return 'just now';
        if (s < 3600) return Math.round(s / 60) + ' min ago';
        if (dayKey(ts) === dayKey(now_())) return 'today ' + time(ts);
        return dayName(ts) + ', ' + time(ts);
    };
    let qrMemo = null;
    function drawQr(cv, text, x, y, size) {
        if (!qrMemo || qrMemo.text !== text) qrMemo = { text, q: qr.encode(Buffer.from(text, 'utf8'), { ecl: 'M' }) };
        const q = qrMemo.q, n = q.size + 8, m = Math.floor(size / n), w = m * n, x0 = x + Math.floor((size - w) / 2), y0 = y + Math.floor((size - w) / 2);
        cv.fillRect(x0, y0, w, w, '#ffffff');
        for (let r = 0; r < q.size; r++) {
            let c = 0;
            while (c < q.size) {
                if (!q.get(c, r)) { c++; continue; }
                let e = c;
                while (e < q.size && q.get(e, r)) e++;
                cv.fillRect(x0 + (c + 4) * m, y0 + (r + 4) * m, (e - c) * m, m, '#000000');
                c = e;
            }
        }
    }
    function phone(cv, t) {
        const url = sync.pageUrl, host = url.replace(/^https:\/\//, '').replace(/\/$/, '');
        {
            const p = G.panel(cv, t, 24, 50, 1000, 462, 'Your phone'), x = p.x + 22, y = p.y, qs = 300;
            label(cv, t, '1   Open on the phone', x, y + 76);
            cv.text(fit(cv, host, 26, p.w - qs - 80, { font: 'bold' }), x, y + 112, 26, t.text, { font: 'bold' });
            label(cv, t, '2   Type the code (or scan the code on the right)', x, y + 168);
            cv.text(sync.pairText, x, y + 240, 64, t.text, { font: 'bold', spacing: 6 });
            const ph = sync.phones;
            cv.text(ph ? (ph === 1 ? 'One phone sees this car' : ph + ' phones see this car') : 'No phone yet', x, y + 290, 20, ph ? GO : t.dim);
            cv.text('There: trips, fill-ups, routes and the totals; delete a record, set a fill-up', x, y + 330, 18, t.dim);
            cv.text('from its receipt, the fuel price. It all comes back here by itself.', x, y + 356, 18, t.dim);
            if (cv.own) G.button(cv, t, x, p.y + p.h - 70, 200, 50, 'New code', () => act.newPair(), { key: 'newPair', confirm: true });
            drawQr(cv, url + '?pair=' + sync.pair, p.x + p.w - qs - 24, y + 64, qs);
            cv.text('the page with the code', p.x + p.w - 24 - qs / 2, y + 64 + qs + 28, 15, t.dim, { align: 'center' });
        }
        const p = G.panel(cv, t, 1048, 50, 528, 462, 'Sync'), x = p.x + 22, y = p.y, w = p.w - 44;
        const sw = SYNC_WORD[sync.status] || [sync.status, 'dim'], c = t[sw[1]] || (sw[1] === 'accent2' ? M_BLUE : sw[1]);
        pillTxt(cv, t, x, y + 64, sw[0], c, { size: 20 });
        cv.text('Last sync  ' + ago(sync.lastOk), x, y + 140, 22, t.text);
        const n = sync.pending();
        cv.text(n ? n + (n === 1 ? ' record' : ' records') + ' waiting to go' : 'Nothing waiting', x, y + 174, 20, n ? t.warn : t.dim);
        const why = {
            ok: 'Every 2 minutes while driving, at once after a trip, a fill-up or a route.',
            syncing: 'Sending...', waiting: 'The first round in a few seconds.',
            offline: 'The car has no internet now: it tries again by itself; nothing is lost.',
            'no-service': 'The car\'s internet is the YouTube app\'s service (MGU Store, 0.6.1 or newer). Install it: this syncs by itself then.',
            error: sync.err,
        }[sync.status] || sync.err;
        wrap(cv, why || '', x, y + 222, w, 18, 26, t.dim, 4);
        if (sync.err && sync.status !== 'ok' && sync.status !== 'error') wrap(cv, sync.err, x, y + 340, w, 15, 21, withAlpha(t.dim, 0.8), 2);
        if (cv.own) G.button(cv, t, x, p.y + p.h - 70, 200, 50, sync.busy ? 'Syncing...' : 'Sync now', () => act.syncNow(), { key: 'syncNow', primary: true, busy: sync.busy });
    }
    /** text over lines of width w (at most max lines) */
    function wrap(cv, s, x, y, w, size, lh, color, max) {
        const words = String(s).split(/\s+/);
        let line = '', n = 0;
        const out = (l) => { if (n < max) cv.text(n === max - 1 && words.length ? fit(cv, l, size, w) : l, x, y + n * lh, size, color); n++; };
        while (words.length) {
            const wd = words.shift(), tr = line ? line + ' ' + wd : wd;
            if (cv.textWidth(tr, size) > w && line) { out(line); line = wd; } else line = tr;
        }
        if (line) out(line);
    }

    /* ---------------- Flaps (the fault cleaner, as 1.1.0) ---------------- */
    const RESULT = {
        clean: 'Not stored', cleared: 'Cleared', partly: 'Partly cleared', kept: 'Still stored', sent: 'Clear sent',
        noanswer: 'No answer', nolink: 'No diagnostic link', error: 'Error', stopped: 'Stopped',
    };
    const HOW = { unit: ' (engine unit memory)', all: ' (every unit)' };
    function clockOf(sysTs) { const ts = fromSys(sysTs); return dayKey(ts) === dayKey(now_()) ? time(ts) : shortDate(ts) + ' ' + time(ts); }
    function resultText(r) {
        if (!r) return '';
        let s = RESULT[r.result] || r.result;
        if (r.codes && (r.result === 'cleared' || r.result === 'partly' || r.result === 'sent')) {
            const done = CODES.filter((c) => r.codes[c] === 'cleared' || r.codes[c] === 'unchecked');
            s += ' ' + done.join(', ') + (HOW[r.how] || '');
        }
        if (r.codes && r.result === 'kept') s += ' ' + CODES.filter((c) => r.codes[c]).map((c) => c + ' ' + r.codes[c]).join(', ');
        if (r.n > 1) s += ' (' + r.n + ' checks)';
        return s;
    }
    const KNOWN = ['clean', 'cleared', 'partly', 'kept', 'sent'];
    const known = (v) => v.history.filter((r) => KNOWN.indexOf(r.result) >= 0)[0] || v.last;
    function codeState(last, code) {
        if (!last) return ['Not checked', 'dim'];
        const s = last.codes && last.codes[code];
        if (s === 'cleared') return ['Cleared ' + clockOf(last.at), GO];
        if (s === 'unchecked') return ['Clear sent ' + clockOf(last.at), 'warn'];
        if (s === 'back') return ['Back at once', 'warn'];
        if (s === 'refused') return ['Not cleared', 'crit'];
        if (last.result === 'clean' || (last.codes && !s && last.result !== 'error')) return ['Not stored', GO];
        return ['Unknown', 'dim'];
    }
    function flaps(cv, t) {
        const v = cleaner.view(), busy = v.busy, last = v.last;
        const p = G.panel(cv, t, 24, 50, 900, 462, 'Radiator flap faults');
        let bx = 42 + cv.textWidth('Radiator flap faults', 26, { font: 'bold' }) + 28;
        bx += G.button(cv, t, bx, 62, 0, 40, busy ? 'Working...' : 'Check & clear now', () => act.flapsNow(), { key: 'run', busy, primary: true }) + 12;
        G.button(cv, t, bx, 62, 0, 40, settings.get('auto') === false ? 'Automatic: off' : 'Automatic: on', () => act.flapsAuto(), { key: 'auto' });
        CODES.forEach((code, i) => {
            const y = 120 + i * 92;
            cv.fillRect(48, y, 852, 80, withAlpha('#ffffff', 0.04));
            cv.text(code, 68, y + 44, 38, t.text, { font: 'bold' });
            cv.text(TEXTS[code] + ' · DME', 68, y + 70, 19, t.dim);
            const s = codeState(known(v), code), c = t[s[1]] || s[1];
            const pw = Math.max(200, cv.textWidth(s[0], 22, { font: 'bold' }) + 40);
            G.pill(cv, t, 880 - pw, y + 20, pw, 40, s[0], { color: c, size: 22 });
        });
        const n = env.next(), now = Date.now();
        let y = 340;
        const line = (s, c, size) => { if (!s) return; cv.text(fit(cv, s, size || 22, 852), 48, y, size || 22, c || t.text); y += (size || 22) + 13; };
        if (busy) {
            const w = 852, f = ((now / 1200) % 1);
            cv.roundRect(48, y - 18, w, 8, 4, t.track);
            cv.roundRect(48 + f * (w - 120), y - 18, 120, 8, 4, t.accent2 || t.accent);
            y += 6;
            line(v.phase || 'Working...', t.text);
        } else if (last) line('Last check ' + clockOf(last.at) + ' (' + last.reason + '): ' + resultText(last), last.result === 'error' || last.result === 'nolink' ? t.crit : t.text);
        else line('No check yet', t.dim);
        if (cleaner.stopped) line('Stop all is on: nothing is sent to the car', t.crit);
        else line(n.burst ? 'Start: trying every second until cleared, then every ' + settings.get('interval') + ' min'
            : n.at ? 'Next check in ' + clock3(n.at - now).replace(/^0:/, '') + (settings.get('auto') !== false ? '  ·  every ' + settings.get('interval') + ' min' : '') : n.why, n.burst ? t.warn : t.dim);
        line('Cleared today ' + v.today + '  ·  in all ' + v.total + '  ·  checks ' + v.checks, t.dim);
        if (last && last.note && !busy) line(last.note, last.result === 'kept' || last.result === 'partly' ? t.warn : t.dim, 19);
        // history
        const q = G.panel(cv, t, 940, 50, 636, 462, 'History');
        const rows = v.history.slice(0, Math.max(1, Math.floor((q.h - 92) / 40)));
        if (!rows.length) { cv.text('Nothing yet', 964, 160, 24, t.dim); return; }
        G.table(cv, t, 964, 100, 588, [{ label: 'When', w: 150 }, { label: 'Why', w: 158 }, { label: 'Result', w: 280 }], rows.map((r) => {
            const bad = r.result === 'kept' || r.result === 'error' || r.result === 'nolink' || r.result === 'noanswer';
            return [{ text: clockOf(r.at), color: t.dim }, fit(cv, r.reason, 20, 148), { text: fit(cv, resultText(r), 20, 276), color: bad ? t.warn : r.result === 'cleared' ? GO : t.text }];
        }), { rowH: 40, size: 20 });
    }
    /** the flaps in a word, for the tab bar and the widget: [text, colour key] */
    function flapsWord() {
        const v = cleaner.view(), k = known(v);
        if (cleaner.stopped) return ['Flaps: stopped', 'crit'];
        if (v.busy) return ['Flaps: clearing', 'warn'];
        const s = CODES.map((c) => codeState(k, c)[0]);
        if (s.some((x) => /Not cleared|Back/.test(x))) return ['Flaps: active', 'warn'];
        if (s.every((x) => /^Not checked/.test(x))) return ['Flaps: waiting', 'dim'];
        return ['Flaps OK', 'ok'];
    }

    /* ---------------- the page ---------------- */
    const DRAW = [dashboard, trips, calendar, stats, fillups, routes, phone, flaps];
    function draw(cv, t) {
        gliding = false;
        st.scrollKey = null;
        DRAW[st.tab](cv, t);
        const fw = flapsWord(), r = ledger.route;
        G.frame(cv, t, TABS, st.tab, [
            r.on ? { text: 'Route ' + clock3(now_() - r.start), color: t.crit } : null,
            { text: fw[0], color: fw[1] === 'ok' ? GO : fw[1] },
        ]);
        return gliding;
    }
    return { draw, TABS, codeState, known, flapsWord, resultText, sub };
}

module.exports = { pages, TABS, M_BLUE, GO };
