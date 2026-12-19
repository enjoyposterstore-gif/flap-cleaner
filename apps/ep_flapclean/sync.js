'use strict';
/**
 * sync.js - the fuel book to the owner's CRM and back (crmka.ecom-course.online/tools/car-parts/trips/), where a
 * phone shows it and may delete a record, set a fill-up from its receipt or the fuel price.
 *
 * Apps on the MGU have no internet of their own: only uids the MGU Store's uplink lists go out. The YouTube service
 * (RideTube jap-ridetube-d 0.6.1 and up) has one, and relays this app's requests: /run/jap-ridetube-d/fuellog.sock,
 * this app's uid alone, JSON lines {id, body} -> {id, status, body} | {id, error}, only POST to the trips API.
 *
 * Each round (every SYNC_MS, soon after a trip, a fill-up, a route or a price; backing off while it fails):
 *   -> { a: 'sync', key, pair, app, cursor, state (now: Trip A, the route, tank...), price: { perL, local },
 *        clock: { known, skew } (known: every time in it is the true one, clock.js; else the CRM moves them itself),
 *        trips / routes / refuels written after `pushed` (at most BATCH) }
 *   <- { cursor, deleted: [{k, id}], edits: [{k, id, l, cost, perL}], price: { perL } | null, phones, page,
 *        now, zone (the true time and California's hours, for clock.js) }
 * Kept in sync.json: key (32 hex, made once: the car's only password), pair (the code the phone types, 8 letters
 * and digits), cursor (the phone's last change applied), pushed (the last record rev the server took), the status.
 */
const fs = require('fs');
const net = require('net');
const path = require('path');
const crypto = require('crypto');

const SOCK = '/run/jap-ridetube-d/fuellog.sock';
const PAGE = 'https://crmka.ecom-course.online/tools/car-parts/trips/';
const SYNC_MS = 2 * 60000;
const IDLE_MS = 10 * 60000;          // nothing new and the engine off: less often
const SOON_MS = 5000;
const BACKOFF = [30000, 60000, 120000, 300000];
const NO_RELAY_MS = 5 * 60000;
const TIMEOUT_MS = 40000;
const BATCH = 300;
const PAIR_ABC = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function newPair() {
    const b = crypto.randomBytes(8);
    let s = '';
    for (let i = 0; i < 8; i++) s += PAIR_ABC[b[i] % 32];
    return s;
}

class Sync {
    /** o = { ledger, dir, log, version, state() (the snapshot for the phone), onChange, onPrice (the phone set one), clock (clock.js), sock, now (the head unit's clock: the rounds' pace), connect } */
    constructor(o) {
        this.L = o.ledger;
        this.file = path.join(o.dir, 'sync.json');
        this.log = o.log || { info() {}, warn() {} };
        this.version = o.version || '';
        this.stateFn = o.state || (() => null);
        this.onChange = o.onChange || (() => {});
        this.onPrice = o.onPrice || null;
        this.sock = o.sock || SOCK;
        this.now = o.now || Date.now;
        this.clock = o.clock || null;
        this.connect = o.connect || ((p) => net.connect(p));
        let s = {};
        try { s = JSON.parse(fs.readFileSync(this.file, 'utf8')) || {}; } catch (e) { /* first run */ }
        this.s = {
            key: /^[0-9a-f]{32}$/.test(s.key) ? s.key : crypto.randomBytes(16).toString('hex'),
            pair: /^[A-Z2-9]{8}$/.test(s.pair) ? s.pair : newPair(),
            cursor: s.cursor > 0 ? s.cursor : 0,
            pushed: typeof s.pushed === 'number' ? s.pushed : -1,
            priceAck: typeof s.priceAck === 'number' ? s.priceAck : -1,
            lastOk: s.lastOk || 0, phones: s.phones || 0, page: typeof s.page === 'string' ? s.page : PAGE,
        };
        if (s.key !== this.s.key || s.pair !== this.s.pair) this._save();
        this.status = 'waiting';             // waiting | syncing | ok | offline | no-service | error
        this.err = '';
        this.fails = 0;
        this.nextAt = this.now() + SOON_MS;
        this.busy = false;
        this.rid = 0;
    }

    _save() {
        const tmp = this.file + '.' + process.pid + '.tmp';
        try { fs.writeFileSync(tmp, JSON.stringify(this.s)); fs.renameSync(tmp, this.file); } catch (e) { this.log.warn('sync: save: ' + e.message); }
    }

    get pair() { return this.s.pair; }
    get pairText() { return this.s.pair.slice(0, 4) + '-' + this.s.pair.slice(4); }
    get pageUrl() { return this.s.page || PAGE; }
    get lastOk() { return this.s.lastOk; }
    get phones() { return this.s.phones; }
    /** How many records wait to be sent (counted again only when something was written or sent). */
    pending() {
        const k = this.L.rev + ':' + this.s.pushed;
        if (!this._pc || this._pc.k !== k) this._pc = { k, n: this.L.pendingCount(this.s.pushed) };
        return this._pc.n;
    }

    /** A new code for the phone (phones already paired stay so). */
    newPair() { this.s.pair = newPair(); this._save(); this.kick(); this.onChange(); }

    /** Soon (something new to send, or the button). */
    kick(ms) { this.nextAt = Math.min(this.nextAt, this.now() + (ms === undefined ? SOON_MS : ms)); }

    /** Called every few seconds: a round when it is time. engineOn: often while driving, less when parked. */
    tick(engineOn) {
        // (the head unit's clock set back: not hours of waiting)
        if (this.nextAt - this.now() > IDLE_MS + SOON_MS) this.nextAt = this.now();
        if (this.busy || this.now() < this.nextAt) return null;
        return this.run(engineOn);
    }

    async run(engineOn) {
        if (this.busy) return null;
        this.busy = true;
        const was = this.status;
        this.status = 'syncing';
        if (was !== 'syncing') this.onChange();
        let more = false;
        try {
            const p = this.L.pending(this.s.pushed, BATCH), local = this.L.priceRev > this.s.priceAck, priceRev = this.L.priceRev;
            const body = {
                a: 'sync', v: 1, key: this.s.key, pair: this.s.pair, app: this.version, cursor: this.s.cursor,
                state: this.stateFn(), price: { perL: this.L.perL, local },
                trips: p.trips, routes: p.routes, refuels: p.refuels,
            };
            if (this.clock) body.clock = { known: this.clock.known, skew: this.clock.skew };
            const t0 = this.now(), res = await this.request(JSON.stringify(body)), t1 = this.now();
            if (res.status !== 200) throw Object.assign(new Error('server ' + res.status + ' ' + String(res.body || '').slice(0, 120)), { server: true });
            let r;
            try { r = JSON.parse(res.body); } catch (e) { throw Object.assign(new Error('server: not JSON'), { server: true }); }
            if (!r || r.ok !== true) throw Object.assign(new Error('server: ' + (r && r.error || 'no')), { server: true });
            this.s.pushed = p.top;
            if (local) this.s.priceAck = priceRev;
            this.apply(r, local);
            if (this.clock) this.clock.server(r.now, t0, t1, r.zone);
            this.s.lastOk = this.clock ? this.clock.now() : this.now();
            this.s.phones = r.phones | 0;
            if (typeof r.page === 'string' && /^https:\/\//.test(r.page)) this.s.page = r.page;
            this._save();
            this.status = 'ok'; this.err = ''; this.fails = 0;
            if (r.bad > 0) this.log.warn('sync: the server turned away ' + r.bad + ' record(s) as not valid');
            more = p.more;
            const sent = p.trips.length + p.routes.length + p.refuels.length;
            if (sent || (r.deleted || []).length || (r.edits || []).length || r.price) {
                this.log.info('sync: sent ' + sent + ' (trips ' + p.trips.length + ', routes ' + p.routes.length + ', fill-ups ' + p.refuels.length + ')' +
                    ', the phone: ' + (r.deleted || []).length + ' deleted, ' + (r.edits || []).length + ' set' + (r.price ? ', a price' : ''));
            }
        } catch (e) {
            this.fails++;
            this.err = String(e && e.message || e).slice(0, 160);
            this.status = e.noRelay ? 'no-service' : e.server ? 'error' : 'offline';
            if (this.fails === 1 || this.fails % 20 === 0) this.log.warn('sync (' + this.fails + 'x): ' + this.err);
        } finally {
            this.busy = false;
        }
        const t = this.now();
        if (this.status === 'ok') this.nextAt = t + (more ? 1000 : engineOn === false ? IDLE_MS : SYNC_MS);
        else if (this.status === 'no-service') this.nextAt = t + NO_RELAY_MS;
        else this.nextAt = t + BACKOFF[Math.min(this.fails, BACKOFF.length) - 1];
        this.onChange();
        return this.status;
    }

    /** The phone's changes: deleted records go, receipts set fill-ups, its price (unless the car set one: in this round or since). */
    apply(r, sentLocal) {
        (Array.isArray(r.deleted) ? r.deleted : []).forEach((d) => {
            if (d && typeof d.id === 'string' && ['trip', 'route', 'refuel'].indexOf(d.k) >= 0) this.L.deleteRecord(d.k, d.id);
        });
        (Array.isArray(r.edits) ? r.edits : []).forEach((e) => {
            if (e && e.k === 'refuel' && typeof e.id === 'string') {
                // (its new rev sends it back once: the server keeps the phone's receipt over it anyway)
                this.L.editRefuel(e.id, e);
            }
        });
        if (r.price && typeof r.price.perL === 'number' && r.price.perL > 0 && !sentLocal && !(this.L.priceRev > this.s.priceAck)) {
            this.L.setPrice(r.price.perL, { remote: true });
            if (this.onPrice) this.onPrice(r.price.perL);
        }
        if (typeof r.cursor === 'number' && r.cursor >= 0) this.s.cursor = r.cursor;
    }

    /** One request through the YouTube service's relay: { status, body }. */
    request(body) {
        return new Promise((resolve, reject) => {
            let c, buf = '', done = false;
            const id = ++this.rid;
            const end = (e, v) => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                try { c.destroy(); } catch (x) { /* gone */ }
                if (e) reject(e); else resolve(v);
            };
            const timer = setTimeout(() => end(new Error('no answer in ' + TIMEOUT_MS / 1000 + ' s')), TIMEOUT_MS);
            try { c = this.connect(this.sock); } catch (e) { return end(Object.assign(e, { noRelay: true })); }
            c.on('error', (e) => end(Object.assign(new Error(/ENOENT|ECONNREFUSED|EACCES/.test(e.code || e.message) ? 'no YouTube service relay (' + (e.code || e.message) + ')' : e.message),
                { noRelay: /ENOENT|ECONNREFUSED|EACCES/.test(e.code || e.message) })));
            c.on('connect', () => { c.write(JSON.stringify({ id, body }) + '\n'); });
            c.setEncoding && c.setEncoding('utf8');
            c.on('data', (d) => {
                buf += d;
                if (buf.length > 2 * 1024 * 1024) return end(new Error('answer too long'));
                let i;
                while ((i = buf.indexOf('\n')) >= 0) {
                    const line = buf.slice(0, i); buf = buf.slice(i + 1);
                    let m = null;
                    try { m = JSON.parse(line); } catch (e) { continue; }
                    if (!m || m.id !== id) continue;
                    if (m.error) return end(new Error(String(m.error)));
                    return end(null, { status: m.status, body: m.body });
                }
                return undefined;
            });
            c.on('close', () => end(new Error('the relay closed')));
            return undefined;
        });
    }
}

module.exports = { Sync, SOCK, PAGE, newPair, PAIR_ABC };
