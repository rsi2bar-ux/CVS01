// History Exporter — NIFTY / SENSEX candles -> CSV, via Dhan (TOTP auto-login) or Angel One SmartAPI.
// Credentials live only in memory for the duration of one export job. Nothing is written to disk.
const http = require('http');
const fs = require('fs');
const crypto = require('crypto');
const { authenticator } = require('otplib');

const PORT = process.env.PORT || 3000;
const ACCESS_CODE = (process.env.ACCESS_CODE || '').trim();         // optional gate for the page
const DHAN_AUTH = process.env.DHAN_AUTH_BASE || 'https://auth.dhan.co';
const DHAN_API = process.env.DHAN_API_BASE || 'https://api.dhan.co/v2';
const ANGEL_BASE = process.env.ANGEL_API_BASE_URL || 'https://apiconnect.angelone.in';
const ANGEL_PUBLIC_IP = process.env.ANGEL_PUBLIC_IP || '106.193.147.98';
const ANGEL_LOCAL_IP = process.env.ANGEL_LOCAL_IP || '127.0.0.1';
const ANGEL_MAC = process.env.ANGEL_MAC_ADDRESS || '00:00:00:00:00:00';
const GAP_DHAN = +(process.env.GAP_DHAN_MS || 260);
const GAP_ANGEL = +(process.env.GAP_ANGEL_MS || 450);

const SYMS = {
  NIFTY:  { dhanId: '13', angelExch: 'NSE', angelTok: '99926000' },
  SENSEX: { dhanId: '51', angelExch: 'BSE', angelTok: '99919000' }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const clean = v => String(v == null ? '' : v).trim().replace(/^["']|["']$/g, '');
const istNow = () => new Date(Date.now() + 19800000);
const pad = n => String(n).padStart(2, '0');
const dstr = d => d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate());
const addDays = (d, n) => new Date(d.getTime() + n * 86400000);
const istStr = epoch => { const d = new Date(epoch * 1000 + 19800000); return dstr(d) + ' ' + pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()) + ':' + pad(d.getUTCSeconds()); };

// ---------------- jobs ----------------
const jobs = new Map();
function newJob() {
  const id = crypto.randomBytes(12).toString('hex');
  const j = { id, status: 'running', log: [], files: {}, progress: 0, created: Date.now() };
  jobs.set(id, j); return j;
}
const L = (j, m) => { j.log.push(new Date().toLocaleTimeString('en-IN') + '  ' + m); if (j.log.length > 400) j.log.shift(); };
setInterval(() => { for (const [k, j] of jobs) if (Date.now() - j.created > 2 * 3600 * 1000) jobs.delete(k); }, 600000);

function toCsv(rows) {
  const m = new Map(); rows.forEach(r => m.set(r.t, r));
  const a = [...m.values()].sort((x, y) => x.t - y.t);
  const out = ['datetime_ist,date,time,open,high,low,close,volume,epoch'];
  for (const r of a) { const s = istStr(r.t); out.push(s + ',' + s.slice(0, 10) + ',' + s.slice(11) + ',' + r.o + ',' + r.h + ',' + r.l + ',' + r.c + ',' + (r.v || 0) + ',' + r.t); }
  return { csv: out.join('\n') + '\n', n: a.length, first: a.length ? istStr(a[0].t) : null, last: a.length ? istStr(a[a.length - 1].t) : null };
}

// ---------------- Dhan ----------------
async function dhanToken(c, j) {
  if (c.token) { L(j, 'Dhan: pasted access token use ho raha hai'); return c.token; }
  if (!c.clientId || !c.pin || !c.totp) throw new Error('Dhan: Client ID + PIN + TOTP secret (ya access token) chahiye');
  const code = authenticator.generate(c.totp.replace(/\s+/g, ''));
  const r = await fetch(DHAN_AUTH + '/app/generateAccessToken?dhanClientId=' + encodeURIComponent(c.clientId) + '&pin=' + encodeURIComponent(c.pin) + '&totp=' + code, { method: 'POST' });
  const t = await r.text(); let x = {}; try { x = JSON.parse(t); } catch (e) {}
  const tok = x.accessToken || x.access_token || x.token || null;
  if (!tok) throw new Error('Dhan TOTP login fail: ' + t.slice(0, 160));
  L(j, 'Dhan: TOTP se access token mil gaya'); return tok;
}
async function dhanPost(tok, cid, path, body, j) {
  for (let a = 0; a < 4; a++) {
    const r = await fetch(DHAN_API + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'access-token': tok, 'client-id': cid }, body: JSON.stringify(body) });
    const t = await r.text(); let x = null; try { x = JSON.parse(t); } catch (e) {}
    if (r.status === 429 || r.status >= 500) { L(j, 'Dhan ' + r.status + ' — retry ' + (a + 1)); await sleep(2500 * (a + 1)); continue; }
    if (x && (x.errorCode || x.status === 'failure')) throw new Error('Dhan ' + (x.errorCode || '') + ' ' + (x.errorMessage || x.remarks || t.slice(0, 120)));
    if (!x) throw new Error('Dhan non-JSON response: ' + t.slice(0, 100));
    return x;
  }
  throw new Error('Dhan retries khatam');
}
function dhanRows(x) {
  const n = (x.timestamp || []).length, o = [];
  for (let i = 0; i < n; i++) o.push({ t: Math.round(x.timestamp[i]), o: x.open[i], h: x.high[i], l: x.low[i], c: x.close[i], v: x.volume ? x.volume[i] : 0 });
  return o;
}
async function dhanRun(c, o, j) {
  const tok = await dhanToken(c, j), cid = c.clientId || '';
  const today = istNow(); let step = 0; const total = o.symbols.length * (o.kind !== 'daily' ? 1 : 0) + o.symbols.length * (o.kind !== 'intraday' ? 1 : 0);
  for (const s of o.symbols) {
    const sec = SYMS[s].dhanId;
    if (o.kind !== 'daily') {
      const rows = []; let end = today; const stop = addDays(today, -Math.round(o.years * 365) + 3); let w = 0;
      while (end > stop) {
        let st = addDays(end, -84); if (st < stop) st = stop;
        const body = { securityId: sec, exchangeSegment: 'IDX_I', instrument: 'INDEX', interval: String(o.interval), oi: false, fromDate: dstr(st) + ' 09:15:00', toDate: dstr(end) + ' 15:30:00' };
        try { const x = await dhanPost(tok, cid, '/charts/intraday', body, j); const r = dhanRows(x); rows.push(...r); w++; if (w % 4 === 0) L(j, s + ' ' + o.interval + 'm: ' + dstr(st) + ' tak, ' + rows.length + ' candles'); }
        catch (e) { L(j, s + ' window ' + dstr(st) + '..' + dstr(end) + ' error: ' + e.message); if (/DH-90[0-9]|Authentication|token/i.test(e.message) && w === 0) throw e; }
        end = addDays(st, -1); await sleep(GAP_DHAN);
      }
      if (!rows.length) throw new Error(s + ': 0 candles mile — token / Data API plan / dates check karo (upar log me error dekho)');
      const f = toCsv(rows); j.files[s + '_' + o.interval + 'm_' + Math.round(o.years) + 'y.csv'] = f; L(j, s + ' ' + o.interval + 'm DONE: ' + f.n + ' candles (' + f.first + ' -> ' + f.last + ')'); j.progress = Math.round(++step / total * 100);
    }
    if (o.kind !== 'intraday') {
      const rows = []; let end = addDays(today, 1); const stop = addDays(today, -Math.round(o.dailyYears * 365));
      while (end > stop) {
        let st = addDays(end, -365); if (st < stop) st = stop;
        try { const x = await dhanPost(tok, cid, '/charts/historical', { securityId: sec, exchangeSegment: 'IDX_I', instrument: 'INDEX', expiryCode: 0, oi: false, fromDate: dstr(st), toDate: dstr(end) }, j); rows.push(...dhanRows(x)); }
        catch (e) { L(j, s + ' daily ' + dstr(st) + ' error: ' + e.message); }
        end = st; await sleep(GAP_DHAN);
      }
      if (!rows.length) throw new Error(s + ': 0 candles mile — token / Data API plan / dates check karo (upar log me error dekho)');
      const f = toCsv(rows); j.files[s + '_daily_' + Math.round(o.dailyYears) + 'y.csv'] = f; L(j, s + ' daily DONE: ' + f.n + ' candles (' + f.first + ' -> ' + f.last + ')'); j.progress = Math.round(++step / total * 100);
    }
  }
}

// ---------------- Angel One ----------------
function angelHeaders(key, jwt) {
  return { 'Content-Type': 'application/json', Accept: 'application/json', 'X-UserType': 'USER', 'X-SourceID': 'WEB', 'X-ClientLocalIP': ANGEL_LOCAL_IP, 'X-ClientPublicIP': ANGEL_PUBLIC_IP, 'X-MACAddress': ANGEL_MAC, 'X-PrivateKey': key, ...(jwt ? { Authorization: 'Bearer ' + jwt } : {}) };
}
async function angelLogin(c, j) {
  if (!c.apiKey || !c.clientCode || !c.pin || !c.totp) throw new Error('Angel: API key + Client code + PIN + TOTP secret chahiye');
  const totp = authenticator.generate(c.totp.replace(/\s+/g, ''));
  const r = await fetch(ANGEL_BASE + '/rest/auth/angelbroking/user/v1/loginByPassword', { method: 'POST', headers: angelHeaders(c.apiKey), body: JSON.stringify({ clientcode: c.clientCode, password: c.pin, totp }) });
  const t = await r.text(); let d = {}; try { d = JSON.parse(t); } catch (e) { throw new Error('Angel login non-JSON (rate-limit/IP block?): ' + t.slice(0, 100)); }
  if (!d.status || !d.data) throw new Error('Angel login fail: ' + (d.message || t.slice(0, 120)));
  L(j, 'Angel: login OK'); return d.data.jwtToken;
}
async function angelCandles(c, jwt, exch, tok, interval, from, to, j) {
  for (let a = 0; a < 5; a++) {
    const r = await fetch(ANGEL_BASE + '/rest/secure/angelbroking/historical/v1/getCandleData', { method: 'POST', headers: angelHeaders(c.apiKey, jwt), body: JSON.stringify({ exchange: exch, symboltoken: tok, interval, fromdate: from, todate: to }) });
    const t = await r.text(); let d = null; try { d = JSON.parse(t); } catch (e) {}
    if (!d) { L(j, 'Angel rate-limit/non-JSON — wait & retry ' + (a + 1)); await sleep(3500 * (a + 1)); continue; }
    if (d.errorcode === 'AB1021' || /access rate|too many/i.test(d.message || '')) { await sleep(3500 * (a + 1)); continue; }
    if (!d.status) { if (/no data|not available/i.test(d.message || '')) return []; throw new Error('Angel ' + (d.errorcode || '') + ' ' + (d.message || '')); }
    return (d.data || []).map(x => ({ t: Math.floor(new Date(x[0]).getTime() / 1000), o: x[1], h: x[2], l: x[3], c: x[4], v: x[5] }));
  }
  throw new Error('Angel retries khatam');
}
async function angelRun(c, o, j) {
  const jwt = await angelLogin(c, j); const today = istNow(); let step = 0;
  const total = o.symbols.length * (o.kind !== 'daily' ? 1 : 0) + o.symbols.length * (o.kind !== 'intraday' ? 1 : 0);
  const IV = { 1: 'ONE_MINUTE', 5: 'FIVE_MINUTE', 15: 'FIFTEEN_MINUTE' };
  for (const s of o.symbols) {
    const { angelExch, angelTok } = SYMS[s];
    if (o.kind !== 'daily') {
      const rows = []; let end = today, span = 90, empty = 0, got = false; const stop = addDays(today, -Math.round(o.years * 365) + 3); let w = 0;
      while (end > stop) {
        let st = addDays(end, -(span - 1)); if (st < stop) st = stop;
        let r = [];
        try { r = await angelCandles(c, jwt, angelExch, angelTok, IV[o.interval] || 'FIVE_MINUTE', dstr(st) + ' 09:15', dstr(end) + ' 15:30', j); }
        catch (e) { L(j, s + ' window ' + dstr(st) + ' error: ' + e.message); if (!got && w === 0) throw e; }
        if (r.length >= 495 && span > 6) { span = 6; L(j, 'Angel 500-record cap mila — ab 6-din ke chhote windows'); await sleep(GAP_ANGEL); continue; }
        rows.push(...r); w++; empty = r.length ? 0 : empty + 1; if (r.length) got = true;
        if (w % 6 === 0) L(j, s + ' ' + o.interval + 'm: ' + dstr(st) + ' tak, ' + rows.length + ' candles');
        if (got && empty >= (span > 6 ? 3 : 10)) { L(j, s + ': Angel ke paas isse purana intraday data nahi (' + dstr(st) + ')'); break; }
        end = addDays(st, -1); await sleep(GAP_ANGEL);
      }
      if (!rows.length) throw new Error(s + ': 0 candles mile — token / Data API plan / dates check karo (upar log me error dekho)');
      const f = toCsv(rows); j.files[s + '_' + o.interval + 'm_angel.csv'] = f; L(j, s + ' ' + o.interval + 'm DONE: ' + f.n + ' candles (' + f.first + ' -> ' + f.last + ')'); j.progress = Math.round(++step / total * 100);
    }
    if (o.kind !== 'intraday') {
      const rows = []; let end = today; const stop = addDays(today, -Math.round(o.dailyYears * 365));
      while (end > stop) {
        let st = addDays(end, -1500); if (st < stop) st = stop;
        try { rows.push(...await angelCandles(c, jwt, angelExch, angelTok, 'ONE_DAY', dstr(st) + ' 09:15', dstr(end) + ' 15:30', j)); } catch (e) { L(j, s + ' daily error: ' + e.message); }
        end = addDays(st, -1); await sleep(GAP_ANGEL);
      }
      if (!rows.length) throw new Error(s + ': 0 candles mile — token / Data API plan / dates check karo (upar log me error dekho)');
      const f = toCsv(rows); j.files[s + '_daily_angel.csv'] = f; L(j, s + ' daily DONE: ' + f.n + ' candles (' + f.first + ' -> ' + f.last + ')'); j.progress = Math.round(++step / total * 100);
    }
  }
}

// ---------------- HTTP (plain node http — no framework needed) ----------------
const send = (res, code, body, type) => { res.statusCode = code; res.setHeader('Content-Type', type || 'application/json; charset=utf-8'); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
const okCode = req => !ACCESS_CODE || (req.headers['x-access-code'] || '') === ACCESS_CODE;
function readBody(req) { return new Promise(r => { let b = ''; req.on('data', d => { b += d; if (b.length > 100000) req.destroy(); }); req.on('end', () => { try { r(b ? JSON.parse(b) : {}); } catch (e) { r({}); } }); }); }

function startExport(b) {
  const cr = b.creds || {}, broker = b.broker === 'angel' ? 'angel' : 'dhan';
  const symbols = (b.symbols || []).filter(s => SYMS[s]); if (!symbols.length) return { err: 'NIFTY / SENSEX chuno' };
  const o = { symbols, kind: ['intraday', 'daily', 'both'].includes(b.kind) ? b.kind : 'both', interval: [1, 5, 15].includes(+b.interval) ? +b.interval : 5, years: Math.min(5, Math.max(0.1, +b.years || 5)), dailyYears: Math.min(20, Math.max(1, +b.dailyYears || 10)) };
  const c = broker === 'dhan'
    ? { clientId: clean(cr.clientId) || clean(process.env.DHAN_CLIENT_ID), pin: clean(cr.pin) || clean(process.env.DHAN_PIN), totp: clean(cr.totp) || clean(process.env.DHAN_TOTP_SECRET), token: clean(cr.token) }
    : { apiKey: clean(cr.apiKey) || clean(process.env.ANGEL_API_KEY), clientCode: clean(cr.clientCode) || clean(process.env.ANGEL_CLIENT_CODE), pin: clean(cr.pin) || clean(process.env.ANGEL_PIN), totp: clean(cr.totp) || clean(process.env.ANGEL_TOTP_SECRET) };
  const j = newJob(); L(j, broker.toUpperCase() + ' export shuru: ' + symbols.join('+') + ' / ' + o.kind);
  (broker === 'dhan' ? dhanRun(c, o, j) : angelRun(c, o, j)).then(() => { j.status = 'done'; j.progress = 100; L(j, 'Complete ✓'); }).catch(e => { j.status = 'error'; L(j, 'ERROR: ' + e.message); });
  return { id: j.id };
}

http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://x'), p = u.pathname;
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) return send(res, 200, fs.readFileSync(__dirname + '/public/index.html', 'utf8'), 'text/html; charset=utf-8');
    if (p === '/health') return send(res, 200, { ok: true });
    if (p === '/api/config') return send(res, 200, { needCode: !!ACCESS_CODE, envDhan: !!(process.env.DHAN_CLIENT_ID && process.env.DHAN_PIN && process.env.DHAN_TOTP_SECRET), envAngel: !!(process.env.ANGEL_API_KEY && process.env.ANGEL_CLIENT_CODE && process.env.ANGEL_PIN && process.env.ANGEL_TOTP_SECRET) });
    if (req.method === 'POST' && p === '/api/export') {
      if (!okCode(req)) return send(res, 401, { ok: false, error: 'Access code galat / missing' });
      const r = startExport(await readBody(req)); return r.err ? send(res, 400, { ok: false, error: r.err }) : send(res, 200, { ok: true, id: r.id });
    }
    let m = p.match(/^\/api\/job\/([a-f0-9]+)$/);
    if (m) {
      if (!okCode(req)) return send(res, 401, { ok: false, error: 'Access code galat / missing' });
      const j = jobs.get(m[1]); if (!j) return send(res, 404, { ok: false, error: 'job nahi mila (server restart?)' });
      return send(res, 200, { ok: true, status: j.status, progress: j.progress, log: j.log.slice(-60), files: Object.keys(j.files).map(k => ({ name: k, rows: j.files[k].n, first: j.files[k].first, last: j.files[k].last, kb: Math.round(j.files[k].csv.length / 1024) })) });
    }
    m = p.match(/^\/api\/job\/([a-f0-9]+)\/file\/(.+)$/);
    if (m) {
      if (ACCESS_CODE && (u.searchParams.get('code') || '') !== ACCESS_CODE) return send(res, 401, 'access code', 'text/plain');
      const name = decodeURIComponent(m[2]), j = jobs.get(m[1]), f = j && j.files[name]; if (!f) return send(res, 404, 'not found', 'text/plain');
      res.setHeader('Content-Disposition', 'attachment; filename="' + name.replace(/[^A-Za-z0-9._-]/g, '_') + '"'); return send(res, 200, f.csv, 'text/csv; charset=utf-8');
    }
    send(res, 404, 'not found', 'text/plain');
  } catch (e) { send(res, 500, { ok: false, error: e.message }); }
}).listen(PORT, () => console.log('History Exporter on :' + PORT));
