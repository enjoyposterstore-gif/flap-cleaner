'use strict';
/**
 * refuel.js - fill-ups, from the tank's level the cluster sends (KombiIF statusRangeTankStatus.fluidLevelFuelTank,
 * whole litres, polled every 10 s).
 *
 * The level sloshes and the cluster smooths it, so each reading goes into a window of the last WINDOW_MS; the level
 * is that window's middle value (median), once it holds 3 readings over 20 s. Against it, the level before
 * (ledger.tankBase, kept across the car switched off): it follows the level down as fuel is used; a level RISE_MIN
 * or more above it, seen again CONFIRM_MS later, is a fill-up:
 *   { id 'f' + time, at, before, after, l (= after - before), perL (the price then), cost (l x perL),
 *     odo, kmSince / usedL (distance and measured fuel since the fill-up before: ledger.fill), prevAt, prevOdo }
 * For OPEN_MS after it (the cluster still catching up, a second nozzle click) a higher level raises the same one.
 * The money is an estimate (litres from the gauge x the price in the app); the phone can set it from the receipt.
 *
 *   const w = new RefuelWatch({ ledger, log, onRefuel });
 *   w.feed(now, litres, odoKm)      each reading
 */
const WINDOW_MS = 60000;
const MIN_SPAN_MS = 20000;
const RISE_MIN = 5;                 // litres (1.3 gal): less is the level sloshing on a slope
const CONFIRM_MS = 30000;
const OPEN_MS = 10 * 60000;

const isNum = (x) => typeof x === 'number' && isFinite(x);
const r2 = (x) => Math.round(x * 100) / 100;

class RefuelWatch {
    constructor(o) {
        this.ledger = o.ledger;
        this.log = o.log || { info() {} };
        this.onRefuel = o.onRefuel || null;
        this.win = [];
        this.cand = null;               // { level, since }: a rise waiting for its confirmation
    }

    /** The clock moved (clock.js): the readings so far no longer fit the next ones. */
    restart() { this.win = []; this.cand = null; }

    /** the level now (the window's median), or null while the window is too short */
    level() {
        const w = this.win;
        if (w.length < 3 || w[w.length - 1].t - w[0].t < MIN_SPAN_MS) return null;
        const v = w.map((x) => x.v).sort((a, b) => a - b);
        return v[Math.floor(v.length / 2)];
    }

    feed(now, litres, odo) {
        if (!isNum(litres) || litres < 1 || litres >= 255) return null;   // 0: the cluster not ready yet
        this.win.push({ t: now, v: litres });
        while (this.win.length && now - this.win[0].t > WINDOW_MS) this.win.shift();
        const lv = this.level();
        if (lv === null) return null;
        const L = this.ledger, base = L.tankBase;
        if (!base) { L.tankBase = { level: lv, at: now, odo: isNum(odo) ? odo : null }; L.dirty = true; return null; }
        // a fill-up still open: a higher level raises it
        const open = L.refuelOpen;
        if (open && now <= open.until) {
            const rec = L.refuels.find((r) => r.id === open.id);
            if (rec && lv > rec.after) {
                const l = lv - rec.before, ch = { after: lv, l };
                if (!rec.paid) ch.cost = r2(l * rec.perL);
                L.updateRefuel(rec.id, ch);
                open.until = Math.max(open.until, now + 3 * 60000);
                L.tankBase = { level: lv, at: now, odo: isNum(odo) ? odo : base.odo };
                this.log.info('fuel log: the fill-up grew to ' + l + ' l (' + rec.before + ' -> ' + lv + ' l)');
                if (this.onRefuel) this.onRefuel(rec, false);
            }
            if (lv < L.tankBase.level) L.tankBase = { level: lv, at: now, odo: isNum(odo) ? odo : base.odo };
            return null;
        }
        if (open) { L.refuelOpen = null; L.dirty = true; }
        if (lv >= base.level + RISE_MIN) {
            if (!this.cand) { this.cand = { level: lv, since: now }; return null; }
            if (now - this.cand.since < CONFIRM_MS) return null;
            this.cand = null;
            const prev = L.refuels[L.refuels.length - 1] || null, l = lv - base.level;
            const rec = {
                id: 'f' + Math.round(now), at: now, before: base.level, after: lv, l, perL: L.perL, cost: r2(l * L.perL),
                odo: isNum(odo) ? odo : null, kmSince: Math.round(L.fill.km * 10) / 10, usedL: Math.round(L.fill.l * 100) / 100,
                prevAt: prev ? prev.at : null, prevOdo: prev ? prev.odo : null,
            };
            L.tankBase = { level: lv, at: now, odo: rec.odo };
            L.refuelOpen = { id: rec.id, until: now + OPEN_MS };
            L.addRefuel(rec);
            this.log.info('fuel log: a fill-up: ' + base.level + ' -> ' + lv + ' l (' + l + ' l, ~$' + rec.cost.toFixed(2) + ')');
            if (this.onRefuel) this.onRefuel(rec, true);
            return rec;
        }
        this.cand = null;
        // fuel used (or a slosh down): the level before follows
        if (lv < base.level) { L.tankBase = { level: lv, at: now, odo: isNum(odo) ? odo : base.odo }; L.dirty = true; }
        return null;
    }
}

module.exports = { RefuelWatch, RISE_MIN, WINDOW_MS, CONFIRM_MS, OPEN_MS };
