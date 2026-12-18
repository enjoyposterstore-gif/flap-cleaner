'use strict';
/**
 * units.js - what the page shows: kept in km and litres, shown in the units of Settings
 *   dist  'mi' (default) | 'km'
 *   vol   'gal' (US gallons, default) | 'l'
 * Economy: MPG with miles and gallons, else l/100 km. Money in dollars.
 *
 *   const U = units(settings.get);
 *   U.dist(km) -> '128.4'   U.distU -> 'mi'   U.vol(l) -> '4.12'   U.volU -> 'gal'
 *   U.econ(km, l) -> '31.2' (or '--')   U.econU -> 'MPG'   U.money(x) -> '$16.03'
 *   U.price(perL) -> '$4.49'   U.priceU -> '/gal'   U.perUnit(perL) -> 4.49   U.fromUnit(4.49) -> per litre
 */
const KM_PER_MI = 1.609344, L_PER_GAL = 3.785411784;

const fix = (x, d) => (typeof x === 'number' && isFinite(x) ? x.toFixed(d) : '--');
/** 1234.5 -> '1,234.50' (d decimals, thousands with commas) */
function grouped(x, d) {
    const s = Math.abs(x).toFixed(d), i = s.indexOf('.'), int = i < 0 ? s : s.slice(0, i), frac = i < 0 ? '' : s.slice(i);
    return (x < 0 ? '-' : '') + int.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + frac;
}

function units(get) {
    const mi = () => get('distUnit') !== 'km', gal = () => get('volUnit') !== 'l';
    const U = {
        get distU() { return mi() ? 'mi' : 'km'; },
        get volU() { return gal() ? 'gal' : 'l'; },
        get econU() { return mi() && gal() ? 'MPG' : 'l/100 km'; },
        get priceU() { return gal() ? '/gal' : '/l'; },
        get speedU() { return mi() ? 'mph' : 'km/h'; },
        /** km in the distance unit, as a number */
        d(km) { return mi() ? km / KM_PER_MI : km; },
        v(l) { return gal() ? l / L_PER_GAL : l; },
        dist(km, dp) { const x = U.d(km); return fix(x, dp != null ? dp : x >= 1000 ? 0 : 1); },
        vol(l, dp) { const x = U.v(l); return fix(x, dp != null ? dp : x >= 100 ? 1 : 2); },
        /** the economy number: MPG (miles over gallons) or l/100 km; '--' without enough of either */
        econN(km, l) {
            if (!(km > 0.05) || !(l > 0.002)) return null;
            if (mi() && gal()) return (km / KM_PER_MI) / (l / L_PER_GAL);
            return l / km * 100;
        },
        econ(km, l) { const n = U.econN(km, l); return n === null ? '--' : fix(Math.min(n, 999), 1); },
        money(x, dp) {
            if (typeof x !== 'number' || !isFinite(x)) return '--';
            return '$' + grouped(x, dp != null ? dp : Math.abs(x) >= 10000 ? 0 : 2);
        },
        /** the price per litre in the volume unit */
        perUnit(perL) { return gal() ? perL * L_PER_GAL : perL; },
        fromUnit(p) { return gal() ? p / L_PER_GAL : p; },
        price(perL) { return '$' + fix(U.perUnit(perL), gal() ? 2 : 3); },
        /** cost per distance unit: '$0.14/mi' */
        perDist(cost, km) { return km > 0.05 ? '$' + fix(cost / U.d(km), 2) + '/' + U.distU : '--'; },
        speed(kmh) { return fix(mi() ? kmh / KM_PER_MI : kmh, 0); },
    };
    return U;
}

const pad = (n) => (n < 10 ? '0' : '') + n;
/** 3725000 -> '1:02 h', 2520000 -> '42 min', 45000 -> '45 s' */
function dur(ms) {
    const s = Math.max(0, Math.round((ms || 0) / 1000));
    if (s < 60) return s + ' s';
    const m = Math.floor(s / 60);
    if (m < 60) return m + ' min';
    return Math.floor(m / 60) + ':' + pad(m % 60) + ' h';
}
/** a running clock: 0:42:13 */
function clock3(ms) {
    const s = Math.max(0, Math.floor((ms || 0) / 1000));
    return Math.floor(s / 3600) + ':' + pad(Math.floor(s / 60) % 60) + ':' + pad(s % 60);
}
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** 12-hour time as the US cluster shows it: '6:02 PM'; h24: '18:02' */
function hm(t, h24) {
    const d = new Date(t), h = d.getHours(), m = pad(d.getMinutes());
    if (h24) return pad(h) + ':' + m;
    return ((h + 11) % 12 + 1) + ':' + m + (h < 12 ? ' AM' : ' PM');
}
/** 'Wed, Dec 17' */
function dayName(t) { const d = new Date(t); return DAYS[d.getDay()] + ', ' + MONTHS[d.getMonth()] + ' ' + d.getDate(); }
/** 'Dec 17' */
function shortDate(t) { const d = new Date(t); return MONTHS[d.getMonth()] + ' ' + d.getDate(); }

module.exports = { units, dur, clock3, hm, dayName, shortDate, grouped, DAYS, MONTHS, MONTHS_LONG, KM_PER_MI, L_PER_GAL };
