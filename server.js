// Catur Rank server: akun, sinkron progres, papan peringkat, chat room, sinyal voice (WebRTC)
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
let WSS = null;
try { WSS = require('ws').WebSocketServer; } catch (e) { console.warn('Modul "ws" belum terpasang, chat room dan voice nonaktif. Jalankan: npm install'); }

const PORT = process.env.PORT || 3000;
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
const PUB = path.join(__dirname, 'public');
const VERSION = process.env.GAME_VERSION || '1.3.0';
const TTL = 30 * 864e5;
fs.mkdirSync(DATA, { recursive: true });
const DBF = path.join(DATA, 'db.json');
let db = { users: {}, sessions: {} };
try { db = JSON.parse(fs.readFileSync(DBF, 'utf8')); } catch (e) {}
if (!db.events || typeof db.events !== 'object') db.events = {};
if (!db.inbox || typeof db.inbox !== 'object') db.inbox = {};
if (!db.cs || typeof db.cs !== 'object') db.cs = {};
let dirty = false;
const save = () => { dirty = true; };
function flush() { if (!dirty) return; dirty = false; const t = DBF + '.tmp'; fs.writeFileSync(t, JSON.stringify(db)); fs.renameSync(t, DBF); }
setInterval(flush, 2000);
setInterval(() => { const n = Date.now(); for (const k in db.sessions) if (db.sessions[k].exp < n) delete db.sessions[k]; save(); }, 36e5);
['SIGINT', 'SIGTERM'].forEach(s => process.on(s, () => { dirty = true; flush(); process.exit(0); }));

const hashPw = (p, salt) => crypto.scryptSync(p, salt, 32).toString('hex');
const ip = req => req.headers['cf-connecting-ip'] || req.socket.remoteAddress || '?';
const tries = new Map();
function limited(req) {
  const k = ip(req), n = Date.now(), t = tries.get(k) || { c: 0, ts: n };
  if (n - t.ts > 6e5) { t.c = 0; t.ts = n; }
  t.c++; tries.set(k, t); return t.c > 15;
}
function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function body(req) {
  return new Promise((ok, no) => {
    let b = '', n = 0;
    req.on('data', c => { n += c.length; if (n > 200000) { no(new Error('big')); req.destroy(); } else b += c; });
    req.on('end', () => { try { ok(JSON.parse(b || '{}')); } catch (e) { no(e); } });
    req.on('error', no);
  });
}
function auth(req) {
  const m = /^Bearer (\w{64})$/.exec(req.headers.authorization || '');
  const s = m && db.sessions[m[1]];
  return s && s.exp > Date.now() && db.users[s.id] ? { id: s.id, u: db.users[s.id], tk: m[1] } : null;
}
function newSession(id) {
  const tk = crypto.randomBytes(32).toString('hex');
  db.sessions[tk] = { id, exp: Date.now() + TTL }; save(); return tk;
}


// ===== Event & admin =====
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const badAdmin = new Map();
const sha = x => crypto.createHash('sha256').update(String(x)).digest();
function adminGate(req, res) {
  if (ADMIN_KEY.length < 8) { send(res, 503, { error: 'ADMIN_KEY belum diatur di server (minimal 8 karakter)' }); return false; }
  const k = ip(req), n = Date.now(), t = badAdmin.get(k) || { c: 0, ts: n };
  if (n - t.ts > 6e5) { t.c = 0; t.ts = n; }
  if (t.c >= 10) { send(res, 429, { error: 'Terlalu banyak salah, coba lagi 10 menit lagi' }); return false; }
  if (!crypto.timingSafeEqual(sha(req.headers['x-admin-key'] || ''), sha(ADMIN_KEY))) { t.c++; badAdmin.set(k, t); send(res, 401, { error: 'Kunci admin salah' }); return false; }
  return true;
}
const COL = /^#[0-9a-fA-F]{6}$/;
function cleanEvent(b, old) {
  const name = String(b.name || '').trim().slice(0, 40);
  if (!name) return { err: 'Nama event wajib diisi' };
  const start = Number(b.start), end = Number(b.end);
  if (!isFinite(start) || !isFinite(end) || end <= start) return { err: 'Waktu selesai harus setelah waktu mulai' };
  const coins = Math.max(0, Math.min(100000, b.coins | 0)), prot = Math.max(0, Math.min(50, b.prot | 0));
  const items = [];
  for (const it of (Array.isArray(b.items) ? b.items : []).slice(0, 5)) {
    if (!it || !/^ev_[a-z0-9_]{2,20}$/.test(String(it.id)) || !COL.test(it.c1) || !COL.test(it.c2)) return { err: 'Data border tidak valid' };
    items.push({ id: it.id, t: 'f', n: String(it.n || '').trim().slice(0, 24) || 'Border Event', c1: it.c1, c2: it.c2, e: String(it.e || '').slice(0, 4) });
  }
  if (!coins && !prot && !items.length) return { err: 'Isi minimal satu hadiah (koin, proteksi, atau border)' };
  return { ev: { id: old ? old.id : 'e' + Date.now().toString(36) + crypto.randomBytes(2).toString('hex'), name, msg: String(b.msg || '').trim().slice(0, 200), col: COL.test(b.col) ? b.col : '#4f7cff', start, end, coins, prot, items, created: old ? old.created : Date.now(), updated: Date.now() } };
}
const activeEvents = () => { const n = Date.now(); return Object.values(db.events).filter(e => e.start <= n && n < e.end).sort((x, y) => x.end - y.end); };
const pubEvent = e => ({ id: e.id, name: e.name, msg: e.msg, col: e.col, start: e.start, end: e.end, coins: e.coins, prot: e.prot, items: e.items });
const claimCount = id => Object.values(db.users).filter(u => u.claims && u.claims[id]).length;

// ===== Inbox (hadiah dan pengumuman) =====
const MAIL_TTL = 90 * 864e5;
setInterval(() => { const n = Date.now(); for (const k in db.inbox) if (n - db.inbox[k].created > MAIL_TTL) delete db.inbox[k]; save(); }, 36e5);
function cleanMail(b) {
  const title = String(b.title || '').trim().slice(0, 60);
  if (!title) return { err: 'Judul wajib diisi' };
  const msg = String(b.msg || '').trim().slice(0, 500);
  const to = String(b.to || '').trim();
  let target = '*', toName = 'Semua pemain';
  if (to && to !== '*') {
    const u = db.users[to.toLowerCase()];
    if (!u) return { err: 'Pemain "' + to.slice(0, 20) + '" tidak ditemukan' };
    target = to.toLowerCase(); toName = u.name;
  }
  const coins = Math.max(0, Math.min(100000, b.coins | 0)), prot = Math.max(0, Math.min(50, b.prot | 0));
  const items = [];
  for (const it of (Array.isArray(b.items) ? b.items : []).slice(0, 3)) {
    if (!it || !/^ev_[a-z0-9_]{2,20}$/.test(String(it.id)) || !COL.test(it.c1) || !COL.test(it.c2)) return { err: 'Data border tidak valid' };
    items.push({ id: it.id, t: 'f', n: String(it.n || '').trim().slice(0, 24) || 'Border Hadiah', c1: it.c1, c2: it.c2, e: String(it.e || '').slice(0, 4) });
  }
  return { mail: { id: 'm' + Date.now().toString(36) + crypto.randomBytes(2).toString('hex'), to: target, toName, title, msg, coins, prot, items, created: Date.now() } };
}
// Pengumuman global hanya terlihat oleh akun yang dibuat sebelum pengumuman dikirim (mencegah akun baru panen hadiah lama)
const mailVisible = (m, id, u) => m.to === id || (m.to === '*' && m.created >= (u.created || 0));
const hasReward = m => !!(m.coins || m.prot || (m.items && m.items.length));
function inboxOf(id, u) {
  const rd = u.mailRead || {}, cl = u.mailClaimed || {};
  return Object.values(db.inbox).filter(m => mailVisible(m, id, u)).sort((x, y) => y.created - x.created).slice(0, 50).map(m => ({
    id: m.id, kind: hasReward(m) ? 'gift' : 'announce', global: m.to === '*', title: m.title, msg: m.msg, coins: m.coins, prot: m.prot, items: m.items,
    created: m.created, read: !!(rd[m.id] || cl[m.id]), claimed: !!cl[m.id]
  }));
}

// ===== CS 24 jam =====
const csThread = (id, name) => db.cs[id] || (db.cs[id] = { id, name, msgs: [], upd: Date.now(), ua: 0, uu: 0 });
function csPush(t, f, text) {
  t.msgs.push({ f, t: text, ts: Date.now() }); if (t.msgs.length > 200) t.msgs.splice(0, t.msgs.length - 200); t.upd = Date.now();
}

async function adminMore(req, res, url) {
  if (req.method === 'GET' && url === '/api/admin/inbox') {
    const us = Object.values(db.users);
    return send(res, 200, { now: Date.now(), list: Object.values(db.inbox).sort((x, y) => y.created - x.created).slice(0, 100).map(m => Object.assign({}, m, {
      reads: us.filter(u => (u.mailRead && u.mailRead[m.id]) || (u.mailClaimed && u.mailClaimed[m.id])).length,
      claims: us.filter(u => u.mailClaimed && u.mailClaimed[m.id]).length
    })) });
  }
  if (req.method === 'GET' && url === '/api/admin/cs') {
    const th = Object.values(db.cs).sort((x, y) => (y.ua > 0) - (x.ua > 0) || y.upd - x.upd).slice(0, 100)
      .map(t => ({ u: t.id, name: t.name, ua: t.ua, upd: t.upd, count: t.msgs.length, last: t.msgs[t.msgs.length - 1] || null }));
    return send(res, 200, { now: Date.now(), unread: Object.values(db.cs).reduce((a, t) => a + (t.ua > 0 ? 1 : 0), 0), threads: th });
  }
  if (req.method !== 'POST') return send(res, 404, { error: 'Tidak ditemukan' });
  let b; try { b = await body(req); } catch (e) { return send(res, 400, { error: 'Data tidak valid' }); }
  if (url === '/api/admin/inbox/send') {
    const r = cleanMail(b); if (r.err) return send(res, 400, { error: r.err });
    if (!r.mail.msg && !hasReward(r.mail)) return send(res, 400, { error: 'Isi pesan atau hadiah' });
    if (Object.keys(db.inbox).length >= 500) return send(res, 400, { error: 'Inbox server penuh, hapus pesan lama dulu' });
    db.inbox[r.mail.id] = r.mail; save(); return send(res, 200, { ok: true, mail: r.mail });
  }
  if (url === '/api/admin/inbox/delete') {
    if (!db.inbox[b.id]) return send(res, 404, { error: 'Pesan tidak ada' });
    delete db.inbox[b.id]; save(); return send(res, 200, { ok: true });
  }
  if (url === '/api/admin/cs/thread') {
    const t = db.cs[String(b.u || '')]; if (!t) return send(res, 404, { error: 'Percakapan tidak ada' });
    if (t.ua) { t.ua = 0; save(); }
    return send(res, 200, { u: t.id, name: t.name, msgs: t.msgs });
  }
  if (url === '/api/admin/cs/reply') {
    const t = db.cs[String(b.u || '')]; if (!t) return send(res, 404, { error: 'Percakapan tidak ada' });
    const text = String(b.text || '').trim().slice(0, 500); if (!text) return send(res, 400, { error: 'Balasan kosong' });
    csPush(t, 'a', text); t.ua = 0; t.uu++; save(); return send(res, 200, { ok: true, msgs: t.msgs });
  }
  if (url === '/api/admin/cs/delete') {
    if (!db.cs[String(b.u || '')]) return send(res, 404, { error: 'Percakapan tidak ada' });
    delete db.cs[b.u]; save(); return send(res, 200, { ok: true });
  }
  return send(res, 404, { error: 'Tidak ditemukan' });
}

async function adminApi(req, res, url) {
  if (!adminGate(req, res)) return;
  if (req.method === 'GET' && url === '/api/admin/events') {
    return send(res, 200, { now: Date.now(), users: Object.keys(db.users).length, events: Object.values(db.events).sort((x, y) => y.start - x.start).map(e => Object.assign({}, e, { claims: claimCount(e.id) })) });
  }
  if (req.method === 'POST' && (url === '/api/admin/events' || url === '/api/admin/events/delete')) {
    let b; try { b = await body(req); } catch (e) { return send(res, 400, { error: 'Data tidak valid' }); }
    if (url.endsWith('/delete')) { if (!db.events[b.id]) return send(res, 404, { error: 'Event tidak ada' }); delete db.events[b.id]; save(); return send(res, 200, { ok: true }); }
    const old = b.id ? db.events[b.id] : null;
    if (b.id && !old) return send(res, 404, { error: 'Event tidak ada' });
    const r = cleanEvent(b, old); if (r.err) return send(res, 400, { error: r.err });
    if (!old && Object.keys(db.events).length >= 100) return send(res, 400, { error: 'Terlalu banyak event, hapus yang lama dulu' });
    db.events[r.ev.id] = r.ev; save(); return send(res, 200, { ok: true, event: r.ev });
  }
  return adminMore(req, res, url);
}

async function api(req, res, url) {
  if (req.method === 'GET' && url === '/api/health') return send(res, 200, { ok: true });
  if (req.method === 'GET' && url === '/api/version') return send(res, 200, { version: VERSION });
  if (url.startsWith('/api/admin/')) return adminApi(req, res, url);
  if (req.method === 'GET' && url === '/api/events') return send(res, 200, { now: Date.now(), events: activeEvents().map(pubEvent) });
  if (req.method === 'GET' && url === '/api/leaderboard') {
    const a = Object.values(db.users).map(u => ({ n: u.name, stars: u.stars | 0, level: u.level | 1 }))
      .sort((x, y) => y.stars - x.stars || y.level - x.level).slice(0, 20);
    return send(res, 200, { top: a });
  }
  if (req.method === 'POST' && (url === '/api/register' || url === '/api/login')) {
    if (limited(req)) return send(res, 429, { error: 'Terlalu banyak percobaan, coba lagi nanti' });
    let b; try { b = await body(req); } catch (e) { return send(res, 400, { error: 'Data tidak valid' }); }
    const name = String(b.u || '').trim(), pw = String(b.p || ''), id = name.toLowerCase();
    if (!/^[A-Za-z0-9_]{3,16}$/.test(name)) return send(res, 400, { error: 'Nama 3-16 karakter: huruf, angka, atau _' });
    if (pw.length < 6 || pw.length > 64) return send(res, 400, { error: 'Kata sandi 6-64 karakter' });
    if (url === '/api/register') {
      if (db.users[id]) return send(res, 409, { error: 'Nama sudah dipakai' });
      const salt = crypto.randomBytes(16).toString('hex');
      db.users[id] = { name, salt, hash: hashPw(pw, salt), data: {}, stars: 0, level: 1, created: Date.now() };
      save();
      return send(res, 200, { token: newSession(id), name, data: {} });
    }
    const u = db.users[id];
    const ok = u && crypto.timingSafeEqual(Buffer.from(hashPw(pw, u.salt), 'hex'), Buffer.from(u.hash, 'hex'));
    if (!ok) return send(res, 401, { error: 'Nama atau kata sandi salah' });
    return send(res, 200, { token: newSession(id), name: u.name, data: u.data });
  }
  const a = auth(req);
  if (!a) return send(res, 401, { error: 'Belum masuk' });
  if (req.method === 'GET' && url === '/api/ice') {
    // Server ICE untuk voice chat. TURN opsional (env TURN_URL, TURN_USER, TURN_PASS) supaya voice tembus jaringan seluler yang ketat.
    const ice = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
    if (process.env.TURN_URL) ice.push({ urls: process.env.TURN_URL.split(',').map(x => x.trim()).filter(Boolean), username: process.env.TURN_USER || '', credential: process.env.TURN_PASS || '' });
    return send(res, 200, { iceServers: ice });
  }
  if (req.method === 'POST' && url === '/api/events/claim') {
    let b; try { b = await body(req); } catch (e) { return send(res, 400, { error: 'Data tidak valid' }); }
    const ev = db.events[String(b.id || '')], n = Date.now();
    if (!ev || ev.start > n || n >= ev.end) return send(res, 404, { error: 'Event tidak aktif' });
    a.u.claims = a.u.claims || {};
    if (a.u.claims[ev.id]) return send(res, 409, { error: 'Hadiah sudah diklaim' });
    a.u.claims[ev.id] = n; save();
    return send(res, 200, { ok: true, id: ev.id, name: ev.name, coins: ev.coins, prot: ev.prot, items: ev.items });
  }
  if (req.method === 'GET' && url === '/api/inbox') {
    const list = inboxOf(a.id, a.u), t = db.cs[a.id];
    return send(res, 200, { now: Date.now(), unread: list.filter(m => !m.read).length, cs: t ? t.uu : 0, list });
  }
  if (req.method === 'POST' && (url === '/api/inbox/read' || url === '/api/inbox/claim')) {
    let b; try { b = await body(req); } catch (e) { return send(res, 400, { error: 'Data tidak valid' }); }
    const m = db.inbox[String(b.id || '')];
    if (!m || !mailVisible(m, a.id, a.u)) return send(res, 404, { error: 'Pesan tidak ditemukan' });
    a.u.mailRead = a.u.mailRead || {}; a.u.mailClaimed = a.u.mailClaimed || {};
    if (url === '/api/inbox/read') { a.u.mailRead[m.id] = Date.now(); save(); return send(res, 200, { ok: true }); }
    if (!hasReward(m)) return send(res, 400, { error: 'Pesan ini tidak berisi hadiah' });
    if (a.u.mailClaimed[m.id]) return send(res, 409, { error: 'Hadiah sudah diklaim' });
    a.u.mailClaimed[m.id] = Date.now(); a.u.mailRead[m.id] = a.u.mailClaimed[m.id]; save();
    return send(res, 200, { ok: true, id: m.id, name: m.title, coins: m.coins, prot: m.prot, items: m.items });
  }
  if (req.method === 'GET' && url === '/api/cs') {
    const t = db.cs[a.id]; if (t && t.uu) { t.uu = 0; save(); }
    return send(res, 200, { msgs: t ? t.msgs : [] });
  }
  if (req.method === 'POST' && url === '/api/cs/send') {
    let b; try { b = await body(req); } catch (e) { return send(res, 400, { error: 'Data tidak valid' }); }
    const text = String(b.text || '').trim().slice(0, 500); if (!text) return send(res, 400, { error: 'Pesan kosong' });
    const t = csThread(a.id, a.u.name), last = t.msgs[t.msgs.length - 1], n = Date.now();
    if (last && last.f === 'u' && n - last.ts < 1500) return send(res, 429, { error: 'Terlalu cepat, tunggu sebentar' });
    let tail = 0; for (let i = t.msgs.length - 1; i >= 0 && t.msgs[i].f === 'u'; i--) tail++;
    if (tail >= 15) return send(res, 429, { error: 'Tunggu balasan admin dulu ya' });
    const first = !t.msgs.length;
    csPush(t, 'u', text); t.name = a.u.name; t.ua++;
    if (first) csPush(t, 's', 'Pesanmu sudah masuk. Admin akan membalas di sini, cek lagi sebentar lagi.');
    save(); return send(res, 200, { ok: true, msgs: t.msgs });
  }
  if (req.method === 'POST' && url === '/api/logout') { delete db.sessions[a.tk]; save(); return send(res, 200, { ok: true }); }
  if (req.method === 'GET' && url === '/api/progress') return send(res, 200, { data: a.u.data, name: a.u.name });
  if (req.method === 'PUT' && url === '/api/progress') {
    let b; try { b = await body(req); } catch (e) { return send(res, 400, { error: 'Data tidak valid' }); }
    const d = b.data;
    if (!d || typeof d !== 'object' || Array.isArray(d)) return send(res, 400, { error: 'Data tidak valid' });
    const clean = {}; let size = 0;
    for (const k of Object.keys(d)) {
      if (!/^catur_[\w-]{1,40}$/.test(k) || typeof d[k] !== 'string') continue;
      size += d[k].length; if (size > 100000) return send(res, 413, { error: 'Data terlalu besar' });
      clean[k] = d[k];
    }
    a.u.data = clean;
    a.u.stars = Math.max(0, Math.min(99999, b.stars | 0));
    a.u.level = Math.max(1, Math.min(100, b.level | 0));
    save(); return send(res, 200, { ok: true });
  }
  return send(res, 404, { error: 'Tidak ditemukan' });
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };
function serve(req, res, url) {
  let p = decodeURIComponent(url.split('?')[0]); if (p === '/') p = '/index.html';
  const f = path.normalize(path.join(PUB, p));
  if (!f.startsWith(PUB + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(f, (e, buf) => {
    if (e) { res.writeHead(404); return res.end('Tidak ditemukan'); }
    const ext = path.extname(f);
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600', 'X-Content-Type-Options': 'nosniff' });
    res.end(buf);
  });
}

const server = http.createServer((req, res) => {
  const url = req.url || '/';
  if (url.startsWith('/api/')) return api(req, res, url.split('?')[0]).catch(() => send(res, 500, { error: 'Kesalahan server' }));
  if (req.method !== 'GET') { res.writeHead(405); return res.end(); }
  serve(req, res, url);
});

// Chat room + sinyal voice. Pesan: join, leave, chat, relay (data bebas untuk langkah/WebRTC)
if (WSS) {
  const rooms = new Map();
  const docs = db.docs || (db.docs = {}), clients = new Set();
  const PATHRE = /^[\w-]{1,40}(\/[\w-]{1,40}){0,3}$/;
  const colList = p => { const n = p.split('/').length + 1; return Object.keys(docs).filter(k => k.startsWith(p + '/') && k.split('/').length === n).map(k => docs[k]); };
  const snapOf = (ws, id, s) => s.k === 'doc' ? out(ws, { t: 'd.snap', id, exists: !!docs[s.p], data: docs[s.p] || null }) : out(ws, { t: 'd.snap', id, docs: colList(s.p) });
  const notify = path => { const par = path.split('/').slice(0, -1).join('/'); clients.forEach(c => c.subs.forEach((s, id) => { if ((s.k === 'doc' && s.p === path) || (s.k === 'col' && s.p === par)) snapOf(c, id, s); })); };
  function dstore(ws, m) {
    const res = o => m.id && out(ws, Object.assign({ t: 'd.res', id: m.id }, o));
    if (m.t === 'd.unsub') { ws.subs.delete(m.id); return; }
    const p = String(m.p || '');
    if (!PATHRE.test(p)) return res({ ok: false, err: 'path' });
    if (m.t === 'd.sub') { if (ws.subs.size >= 40) return; const s = { k: m.k === 'col' ? 'col' : 'doc', p }; ws.subs.set(m.id, s); return snapOf(ws, m.id, s); }
    if (m.t === 'd.get') return res({ ok: true, exists: !!docs[p], data: docs[p] || null });
    if (m.t === 'd.set' || m.t === 'd.upd') {
      const d = m.data; if (!d || typeof d !== 'object' || Array.isArray(d) || JSON.stringify(d).length > 4000) return res({ ok: false, err: 'data' });
      docs[p] = m.t === 'd.set' ? d : Object.assign({}, docs[p] || {}, d); save(); res({ ok: true }); return notify(p);
    }
    if (m.t === 'd.del') { delete docs[p]; save(); res({ ok: true }); return notify(p); }
  }
  setInterval(() => { const n = Date.now(); for (const k in docs) { const ts = docs[k] && docs[k].ts, short = /^(rooms|pf|inv)\//.test(k); if (ts && n - ts > (short ? 216e5 : 346e7)) { delete docs[k]; } } save(); }, 6e5);
  const wss = new WSS({ server, path: '/ws', maxPayload: 16 * 1024 });
  const out = (ws, o) => { if (ws.readyState === 1) ws.send(JSON.stringify(o)); };
  const leave = ws => {
    if (!ws.room) return;
    const set = rooms.get(ws.room);
    if (set) { set.delete(ws); set.forEach(p => out(p, { t: 'peer', u: ws.name, on: false })); if (!set.size) rooms.delete(ws.room); }
    ws.room = null;
  };
  wss.on('connection', (ws, req) => {
    const tk = new URL(req.url, 'http://x').searchParams.get('token') || '';
    const s = db.sessions[tk];
    if (!s || s.exp < Date.now() || !db.users[s.id]) return ws.close(4001, 'Belum masuk');
    ws.name = db.users[s.id].name; ws.subs = new Map(); clients.add(ws); ws.room = null; ws.alive = true; ws.q = { c: 0, ts: Date.now() };
    ws.on('pong', () => { ws.alive = true; });
    ws.on('message', raw => {
      const n = Date.now(); if (n - ws.q.ts > 1e4) { ws.q.c = 0; ws.q.ts = n; }
      if (++ws.q.c > 200) return;
      let m; try { m = JSON.parse(raw); } catch (e) { return; }
      if (typeof m.t === 'string' && m.t.indexOf('d.') === 0) return dstore(ws, m);
      if (m.t === 'join') {
        const code = String(m.room || '').toUpperCase();
        if (!/^[A-Z0-9]{3,8}$/.test(code)) return out(ws, { t: 'error', msg: 'Kode room tidak valid' });
        leave(ws);
        const set = rooms.get(code) || new Set();
        if (set.size >= 8) return out(ws, { t: 'error', msg: 'Room penuh' });
        set.forEach(p => out(p, { t: 'peer', u: ws.name, on: true }));
        set.add(ws); rooms.set(code, set); ws.room = code;
        out(ws, { t: 'joined', room: code, peers: [...set].filter(p => p !== ws).map(p => p.name) });
      } else if (m.t === 'leave') leave(ws);
      else if (m.t === 'chat' && ws.room) {
        const text = String(m.text || '').slice(0, 200).trim(); if (!text) return;
        rooms.get(ws.room).forEach(p => out(p, { t: 'chat', u: ws.name, text, ts: n }));
      } else if (m.t === 'relay' && ws.room) {
        if (JSON.stringify(m.data || '').length > 12000) return;
        rooms.get(ws.room).forEach(p => { if (p !== ws) out(p, { t: 'relay', u: ws.name, data: m.data }); });
      }
    });
    ws.on('close', () => { clients.delete(ws); leave(ws); });
  });
  setInterval(() => wss.clients.forEach(ws => { if (!ws.alive) return ws.terminate(); ws.alive = false; ws.ping(); }), 3e4);
}

server.listen(PORT, () => console.log('Catur server jalan di port ' + PORT + ' (versi game ' + VERSION + ')'));
