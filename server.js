'use strict';
/* LuduLord server: zero dependencies. Run: node server.js */
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
fs.mkdirSync(DATA_DIR, { recursive: true });

/* ---------- database (JSON file) ---------- */
const DEF = { startCoins: 100, refBonus: 50, refNeed: 5, entryFee: 100, prizeMult: 3.5, dailyBonus: 200, seats: 4, botDelay: 700, regOpen: true, maint: false, notice: '', bkash: '', nagad: '', acctType: 'Personal', packages: [{ coins: 50, price: 50 }, { coins: 100, price: 100 }, { coins: 200, price: 200 }, { coins: 500, price: 500 }, { coins: 1000, price: 1000 }], withdrawMin: 1000, withdrawRate: 100 };
let db;
try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch (e) { db = { users: [], orders: [], logs: [], settings: {}, admin: null, sessions: {} }; }
db.settings = Object.assign({}, DEF, db.settings);
db.withdrawals = Array.isArray(db.withdrawals) ? db.withdrawals : [];
let timer = null;
function save() { if (timer) return; timer = setTimeout(() => { timer = null; const t = DB_FILE + '.tmp'; fs.writeFileSync(t, JSON.stringify(db)); fs.renameSync(t, DB_FILE); }, 150); }
function flush() { try { fs.writeFileSync(DB_FILE + '.tmp', JSON.stringify(db)); fs.renameSync(DB_FILE + '.tmp', DB_FILE); } catch (e) {} }
process.on('SIGINT', () => { flush(); process.exit(0); });
process.on('SIGTERM', () => { flush(); process.exit(0); });
const S = () => db.settings;
function log(type, text) { db.logs.unshift({ t: Date.now(), type, text }); if (db.logs.length > 300) db.logs.length = 300; }

/* ---------- passwords & sessions ---------- */
const hashPw = (pw, salt) => crypto.scryptSync(pw, salt, 32).toString('hex');
function mkPw(pw) { const salt = crypto.randomBytes(16).toString('hex'); return { salt, hash: hashPw(pw, salt) }; }
function chkPw(pw, rec) { const a = Buffer.from(hashPw(pw, rec.salt), 'hex'), b = Buffer.from(rec.hash, 'hex'); return a.length === b.length && crypto.timingSafeEqual(a, b); }
if (!db.admin) { const env = process.env.ADMIN_PASSWORD; db.admin = Object.assign(mkPw(env || 'admin123'), { def: !env }); save(); }
const DAY = 864e5;
function newSession(role, uid) { const sid = crypto.randomBytes(24).toString('hex'); db.sessions[sid] = { role, uid: uid || null, exp: Date.now() + 30 * DAY }; save(); return sid; }
function dropSessionsOf(uid) { for (const k in db.sessions) if (db.sessions[k].uid === uid) delete db.sessions[k]; }

/* ---------- helpers ---------- */
class E extends Error { constructor(c, m) { super(m); this.c = c; } }
const fail = (c, m) => { throw new E(c, m); };
const rint = (a, b) => crypto.randomInt(a, b);
const fmt = n => Math.round(n).toLocaleString('en-US');
const hits = {};
function limit(key, max, ms) { const n = Date.now(); const a = (hits[key] = (hits[key] || []).filter(t => n - t < ms)); if (a.length >= max) fail(429, 'Too many attempts. Try again later.'); a.push(n); }
const pub = u => ({ uid: u.uid, name: u.name, coins: u.coins, games: u.games, wins: u.wins, bonusAt: u.bonusAt, refDep: u.refDep || 0, invited: db.users.filter(x => x.refBy === u.uid).length });
const cfg = () => { const s = S(); return { startCoins: s.startCoins, refBonus: s.refBonus, refNeed: s.refNeed, entryFee: s.entryFee, prizeMult: s.prizeMult, dailyBonus: s.dailyBonus, seats: s.seats, botDelay: s.botDelay, regOpen: s.regOpen, maint: s.maint, notice: s.notice }; };
function newUid() { let u; do { u = String(rint(10000000, 100000000)); } while (db.users.some(x => x.uid === u)); return u; }

/* ---------- ludo engine (server-authoritative) ---------- */
const START = [0, 13, 26, 39], SAFE = new Set([0, 8, 13, 21, 26, 34, 39, 47]);
const games = new Map();
const legal = (p, r) => p === -1 ? r === 6 : p + r <= 56;
function botPick(G, s, roll, mv) {
  let best = -1, bi = mv[0];
  for (const i of mv) {
    const p = G.tok[s][i], np = p === -1 ? 0 : p + roll; let sc = np + rint(0, 3000) / 1000;
    if (np === 56) sc += 90;
    if (np <= 50) { const cell = (START[s] + np) % 52; if (SAFE.has(cell)) sc += 12; else if (G.seats.some(o => o !== s && G.tok[o].some(q => q >= 0 && q <= 50 && (START[o] + q) % 52 === cell))) sc += 100; }
    if (p === -1) sc += 40;
    if (sc > best) { best = sc; bi = i; }
  }
  return bi;
}
function finish(G, w, ev) {
  G.over = true; G.winner = w; G.phase = ''; G.movable = [];
  const u = db.users.find(x => x.uid === G.uid);
  if (u) { if (w === 0) { u.coins += G.prize; u.wins++; } log('match', `${u.name} ${w === 0 ? 'won +' + G.prize : 'lost -' + G.fee} (winner seat ${w})`); }
  ev.push({ t: 'end', winner: w }); save();
}
function doMove(G, s, i, roll, ev) {
  const from = G.tok[s][i], to = from === -1 ? 0 : from + roll; G.tok[s][i] = to;
  ev.push({ t: 'move', s, i, from, to });
  let cap = false;
  if (to >= 0 && to <= 50) {
    const cell = (START[s] + to) % 52;
    if (!SAFE.has(cell)) { const hit = []; G.seats.forEach(o => { if (o === s) return; G.tok[o].forEach((q, j) => { if (q >= 0 && q <= 50 && (START[o] + q) % 52 === cell) { G.tok[o][j] = -1; hit.push([o, j]); } }); }); if (hit.length) { cap = true; ev.push({ t: 'cap', s, hit }); } }
  }
  if (G.tok[s].every(p => p === 56)) { finish(G, s, ev); return; }
  if (!(roll === 6 || cap || to === 56)) { G.sixes = 0; G.ti = (G.ti + 1) % G.seats.length; }
}
function applyRoll(G, s, roll, ev) {
  ev.push({ t: 'roll', s, v: roll });
  G.sixes = roll === 6 ? G.sixes + 1 : 0;
  if (G.sixes >= 3) { G.sixes = 0; ev.push({ t: 'pass', s, why: 'sixes' }); G.ti = (G.ti + 1) % G.seats.length; return null; }
  const mv = [0, 1, 2, 3].filter(i => legal(G.tok[s][i], roll));
  if (!mv.length) { G.sixes = 0; ev.push({ t: 'pass', s, why: 'nomove' }); G.ti = (G.ti + 1) % G.seats.length; return null; }
  if (mv.length > 1 && s === 0) { G.phase = 'pick'; G.roll = roll; G.movable = mv; return 'pick'; }
  doMove(G, s, mv.length === 1 ? mv[0] : botPick(G, s, roll, mv), roll, ev);
  return null;
}
function advance(G, ev) {
  G.phase = 'roll'; G.movable = [];
  let guard = 0;
  while (!G.over && guard++ < 2000) { const s = G.seats[G.ti]; if (s === 0) return; applyRoll(G, s, rint(1, 7), ev); }
}
const gv = G => ({ seats: G.seats, tok: G.tok, ti: G.ti, phase: G.phase, movable: G.movable, fee: G.fee, prize: G.prize, over: G.over, winner: G.winner });

/* ---------- validation ---------- */
function validateSettings(b) {
  const num = k => Number(b[k]);
  for (const k of ['startCoins', 'entryFee', 'dailyBonus', 'refBonus', 'withdrawMin', 'withdrawRate']) if (!(Number.isFinite(num(k)) && num(k) >= 0 && num(k) <= 1e7)) fail(400, 'Coin values must be 0 or more');
  if (num('withdrawMin') < 1 || num('withdrawRate') < 1) fail(400, 'Withdrawal minimum and conversion rate must be at least 1');
  if (!(num('refNeed') >= 1 && num('refNeed') <= 50)) fail(400, 'Referrals needed: 1-50');
  if (!(num('prizeMult') >= 1 && num('prizeMult') <= 10)) fail(400, 'Multiplier must be between 1 and 10');
  if (!(num('botDelay') >= 200 && num('botDelay') <= 3000)) fail(400, 'Bot speed must be 200-3000 ms');
  if (![2, 4].includes(num('seats'))) fail(400, 'Players per match must be 2 or 4');
  for (const k of ['bkash', 'nagad']) { const v = String(b[k] || '').trim(); if (v && !/^01\d{9}$/.test(v)) fail(400, 'Numbers must be 11 digits starting with 01'); }
  if (!['Personal', 'Merchant'].includes(b.acctType)) fail(400, 'Bad account type');
  if (!Array.isArray(b.packages) || b.packages.length > 20 || b.packages.some(p => !(Number.isInteger(p.coins) && p.coins > 0 && p.coins <= 1e7 && Number(p.price) > 0 && Number(p.price) <= 1e6))) fail(400, 'Packages: each needs coins and price');
  return { withdrawMin: Math.floor(num('withdrawMin')), withdrawRate: Math.floor(num('withdrawRate')), startCoins: Math.floor(num('startCoins')), entryFee: Math.floor(num('entryFee')), dailyBonus: Math.floor(num('dailyBonus')), refBonus: Math.floor(num('refBonus')), refNeed: Math.floor(num('refNeed')), prizeMult: num('prizeMult'), botDelay: Math.floor(num('botDelay')), seats: num('seats'), regOpen: !!b.regOpen, maint: !!b.maint, notice: String(b.notice || '').trim().slice(0, 140), bkash: String(b.bkash || '').trim(), nagad: String(b.nagad || '').trim(), acctType: b.acctType, packages: b.packages.map(p => ({ coins: p.coins, price: Number(p.price) })) };
}

/* ---------- API ---------- */
const H = {}; // 'METHOD path' -> {auth, fn}
const R = (m, p, auth, fn) => { H[m + ' ' + p] = { auth, fn }; };
const needUser = c => { if (c.role !== 'user') fail(401, 'Please login'); return c.user; };

R('GET', '/api/me', null, c => ({ role: c.role, user: c.user ? pub(c.user) : null, cfg: cfg() }));
R('POST', '/api/register', null, c => {
  limit('reg:' + c.ip, 10, 36e5);
  const { name, pass, ref } = c.body, n = String(name || '').trim(), p = String(pass || '');
  if (!S().regOpen) fail(403, 'Registration is closed right now.');
  if (!/^[A-Za-z0-9_]{3,16}$/.test(n)) fail(400, 'Username: 3-16 letters, numbers or _');
  if (n.toLowerCase() === 'admin' || db.users.some(x => x.name.toLowerCase() === n.toLowerCase())) fail(400, 'That username is taken');
  if (p.length < 6 || p.length > 100) fail(400, 'Password must be at least 6 characters');
  const rf = String(ref || '').trim();
  if (rf && !db.users.some(x => x.uid === rf && !x.banned)) fail(400, 'Referral UID not found');
  const uid = newUid();
  db.users.push(Object.assign({ uid, name: n, coins: S().startCoins, joined: Date.now(), last: Date.now(), games: 0, wins: 0, banned: false, bonusAt: 0, refBy: rf, refCounted: false, refDep: 0 }, mkPw(uid + ':' + p)));
  log('join', `${n} registered (UID ${uid})`); save();
  c.setSid(newSession('user', uid));
  return { ok: true };
});
R('POST', '/api/login', null, c => {
  limit('login:' + c.ip, 15, 6e5);
  const n = String(c.body.name || '').trim(), p = String(c.body.pass || '');
  if (n.toLowerCase() === 'admin') {
    if (!chkPw(p, db.admin)) fail(401, 'Wrong admin password');
    log('admin', 'Admin logged in'); c.setSid(newSession('admin')); return { role: 'admin' };
  }
  const u = db.users.find(x => x.name.toLowerCase() === n.toLowerCase());
  if (!u || !chkPw(u.uid + ':' + p, u)) fail(401, 'Wrong username or password');
  if (u.banned) fail(403, 'This account is banned. Contact the admin.');
  u.last = Date.now(); save(); c.setSid(newSession('user', u.uid)); return { role: 'user' };
});
R('POST', '/api/logout', null, c => { if (c.sid) { delete db.sessions[c.sid]; save(); } c.setSid(''); return { ok: true }; });
R('GET', '/api/lobby', 'user', c => {
  const u = needUser(c);
  const lb = db.users.filter(x => !x.banned).sort((a, b) => b.wins - a.wins || b.coins - a.coins).slice(0, 10).map(x => ({ uid: x.uid, name: x.name, wins: x.wins }));
  return { user: pub(u), cfg: cfg(), lb, active: games.has(u.uid) && !games.get(u.uid).over };
});
R('POST', '/api/bonus', 'user', c => {
  const u = needUser(c);
  if (S().dailyBonus <= 0 || Date.now() - u.bonusAt < DAY) fail(400, 'Bonus not available yet');
  u.bonusAt = Date.now(); u.coins += S().dailyBonus; log('bonus', `${u.name} claimed daily bonus`); save(); return { user: pub(u) };
});
R('GET', '/api/shop', 'user', c => {
  const u = needUser(c), s = S();
  return { packages: s.packages, bkash: s.bkash, nagad: s.nagad, acctType: s.acctType, orders: db.orders.filter(o => o.uid === u.uid).map(o => ({ t: o.t, coins: o.coins, price: o.price, method: o.method, trx: o.trx, status: o.status, note: o.note })), user: pub(u) };
});
R('GET', '/api/withdraw', 'user', c => {
  const u = needUser(c), s = S();
  return { user: pub(u), min: s.withdrawMin, rate: s.withdrawRate,
    methods: { bkash: !!s.bkash, nagad: !!s.nagad },
    withdrawals: db.withdrawals.filter(w => w.uid === u.uid).map(w => ({ id: w.id, t: w.t, coins: w.coins, amount: w.amount, method: w.method, account: w.account, status: w.status, note: w.note })) };
});
R('POST', '/api/withdraw', 'user', c => {
  const u = needUser(c), b = c.body, s = S();
  const coins = Number(b.coins), method = String(b.method || ''), account = String(b.account || '').trim();
  if (!Number.isSafeInteger(coins) || coins < s.withdrawMin || coins > 1e8) fail(400, `Minimum withdrawal is ${fmt(s.withdrawMin)} coins`);
  if (!['bkash', 'nagad'].includes(method) || !s[method]) fail(400, 'Choose a configured bKash or Nagad method');
  if (!/^01\d{9}$/.test(account)) fail(400, 'Enter a valid 11-digit account number');
  if (u.coins < coins) fail(400, 'Not enough coins');
  if (db.withdrawals.filter(w => w.uid === u.uid && w.status === 'pending').length >= 3) fail(400, 'You already have 3 pending withdrawal requests');
  const amount = Math.floor((coins / s.withdrawRate) * 100) / 100;
  if (!(amount > 0)) fail(400, 'Withdrawal amount is too small');
  u.coins -= coins;
  db.withdrawals.unshift({ id: crypto.randomBytes(6).toString('hex'), uid: u.uid, name: u.name, coins, amount, method, account, t: Date.now(), status: 'pending', note: '' });
  log('withdraw', `${u.name} requested withdrawal of ${fmt(coins)} coins (৳${amount}) via ${method}`);
  save(); return { ok: true, user: pub(u) };
});
R('POST', '/api/order', 'user', c => {
  const u = needUser(c), s = S(), b = c.body;
  const p = s.packages[b.pkg]; if (!p) fail(400, 'Choose a package');
  if (!['bkash', 'nagad'].includes(b.method)) fail(400, 'Choose bKash or Nagad');
  if (!s[b.method]) fail(400, 'Payments are not set up yet');
  const sender = String(b.sender || '').trim(), trx = String(b.trx || '').trim().toUpperCase();
  if (!/^01\d{9}$/.test(sender)) fail(400, 'Enter a valid 11-digit number starting with 01');
  if (!/^[A-Z0-9]{6,14}$/.test(trx)) fail(400, 'TrxID should be 6-14 letters/numbers');
  if (db.orders.some(o => o.trx === trx)) fail(400, 'This TrxID was already submitted');
  if (db.orders.filter(o => o.uid === u.uid && o.status === 'pending').length >= 5) fail(400, 'Too many pending payments. Wait for approval.');
  db.orders.unshift({ id: crypto.randomBytes(6).toString('hex'), uid: u.uid, name: u.name, coins: p.coins, price: p.price, method: b.method, sender, trx, t: Date.now(), status: 'pending', note: '' });
  log('pay', `${u.name} submitted ${b.method} payment ৳${p.price} (${trx})`); save(); return { ok: true };
});
R('POST', '/api/game/start', 'user', c => {
  const u = needUser(c), s = S();
  if (s.maint) fail(400, 'Game is under maintenance');
  const old = games.get(u.uid); if (old && !old.over) fail(400, 'You have a game in progress. Resume or leave it first.');
  if (u.coins < s.entryFee) fail(400, 'Not enough coins. Buy more in the shop.');
  u.coins -= s.entryFee; u.games++;
  const G = { uid: u.uid, seats: s.seats === 2 ? [0, 2] : [0, 1, 2, 3], tok: [0, 1, 2, 3].map(() => [-1, -1, -1, -1]), ti: 0, sixes: 0, phase: 'roll', movable: [], roll: 0, fee: s.entryFee, prize: Math.round(s.entryFee * s.prizeMult), over: false, winner: null };
  games.set(u.uid, G); save(); return { game: gv(G), coins: u.coins };
});
R('GET', '/api/game/state', 'user', c => { const u = needUser(c), G = games.get(u.uid); return { game: G && !G.over ? gv(G) : null, coins: u.coins }; });
function liveGame(c) { const u = needUser(c), G = games.get(u.uid); if (!G || G.over) fail(400, 'No active game'); return [u, G]; }
const out = (u, G, ev) => Object.assign({ events: ev, coins: u.coins }, gv(G));
R('POST', '/api/game/roll', 'user', c => {
  const [u, G] = liveGame(c); if (G.phase !== 'roll' || G.seats[G.ti] !== 0) fail(400, 'Not your turn');
  const ev = [], r = applyRoll(G, 0, rint(1, 7), ev);
  if (r !== 'pick' && !G.over) advance(G, ev);
  return out(u, G, ev);
});
R('POST', '/api/game/move', 'user', c => {
  const [u, G] = liveGame(c); const i = c.body.i;
  if (G.phase !== 'pick' || !G.movable.includes(i)) fail(400, 'Invalid move');
  const ev = []; doMove(G, 0, i, G.roll, ev); if (!G.over) advance(G, ev);
  return out(u, G, ev);
});
R('POST', '/api/game/quit', 'user', c => { const u = needUser(c), G = games.get(u.uid); if (G && !G.over) { G.over = true; log('match', `${u.name} left a game (-${G.fee})`); save(); } return { ok: true }; });

/* admin */
const adm = c => { if (c.role !== 'admin') fail(403, 'Admin only'); };
const userRow = u => ({ uid: u.uid, name: u.name, coins: u.coins, games: u.games, wins: u.wins, banned: u.banned, joined: u.joined });
R('GET', '/api/admin/summary', 'admin', c => {
  const day = Date.now() - DAY;
  return { users: db.users.length, banned: db.users.filter(u => u.banned).length, new24: db.users.filter(u => u.joined > day).length, matches: db.logs.filter(l => l.type === 'match').length, coins: db.users.reduce((a, u) => a + u.coins, 0), pending: db.orders.filter(o => o.status === 'pending').length, pendingWithdrawals: db.withdrawals.filter(w => w.status === 'pending').length, revenue: db.orders.filter(o => o.status === 'approved').reduce((a, o) => a + o.price, 0), def: !!db.admin.def, recent: db.logs.slice(0, 10) };
});
R('GET', '/api/admin/users', 'admin', () => ({ users: db.users.map(userRow) }));
R('GET', '/api/admin/orders', 'admin', () => ({ orders: db.orders.slice(0, 300) }));
R('GET', '/api/admin/withdrawals', 'admin', () => ({ withdrawals: db.withdrawals.slice(0, 500) }));
R('GET', '/api/admin/logs', 'admin', () => ({ logs: db.logs.slice(0, 100) }));
R('GET', '/api/admin/settings', 'admin', () => ({ settings: S() }));
R('POST', '/api/admin/settings', 'admin', c => { db.settings = validateSettings(c.body); log('admin', 'Settings updated'); save(); return { settings: S() }; });
R('POST', '/api/admin/gift', 'admin', c => { const a = Math.floor(Number(c.body.amount)); if (!(a > 0 && a <= 1e6)) fail(400, 'Bad amount'); db.users.forEach(u => u.coins += a); log('admin', `Gifted ${fmt(a)} coins to ${db.users.length} players`); save(); return { n: db.users.length }; });
R('POST', '/api/admin/password', 'admin', c => {
  limit('ap:' + c.ip, 10, 6e5);
  if (!chkPw(String(c.body.old || ''), db.admin)) fail(400, 'Current password is wrong');
  const n = String(c.body.new || ''); if (n.length < 6) fail(400, 'New password must be at least 6 characters');
  db.admin = Object.assign(mkPw(n), { def: false }); log('admin', 'Admin password changed'); save(); return { ok: true };
});
R('POST', '/api/admin/reset', 'admin', () => { db.users = []; db.orders = []; db.withdrawals = []; db.logs = []; games.clear(); for (const k in db.sessions) if (db.sessions[k].role !== 'admin') delete db.sessions[k]; save(); return { ok: true }; });

function dynamic(c, m, p) {
  let x;
  if (m === 'POST' && (x = p.match(/^\/api\/admin\/user\/(\d{8})\/(coins|ban|pw|delete)$/))) {
    adm(c); const u = db.users.find(q => q.uid === x[1]); if (!u) fail(404, 'Player not found');
    if (x[2] === 'coins') {
      const a = Math.floor(Number(c.body.amount)), mode = c.body.mode; if (!(a >= 0 && a <= 1e8) || !['add', 'sub', 'set'].includes(mode)) fail(400, 'Bad amount');
      const old = u.coins; u.coins = mode === 'add' ? old + a : mode === 'sub' ? Math.max(0, old - a) : a; log('admin', `Coins ${u.name}: ${fmt(old)} → ${fmt(u.coins)}`); save(); return { user: userRow(u) };
    }
    if (x[2] === 'ban') { u.banned = !u.banned; if (u.banned) { dropSessionsOf(u.uid); const g = games.get(u.uid); if (g) g.over = true; } log('admin', `${u.banned ? 'Banned' : 'Unbanned'} ${u.name}`); save(); return { user: userRow(u) }; }
    if (x[2] === 'pw') { const ch = 'abcdefghjkmnpqrstuvwxyz23456789'; let t = ''; for (let i = 0; i < 8; i++) t += ch[rint(0, ch.length)]; Object.assign(u, mkPw(u.uid + ':' + t)); dropSessionsOf(u.uid); log('admin', `Reset password of ${u.name}`); save(); return { password: t }; }
    if (x[2] === 'delete') { db.users = db.users.filter(q => q !== u); dropSessionsOf(u.uid); games.delete(u.uid); log('admin', `Deleted ${u.name}`); save(); return { ok: true }; }
  }
  if (m === 'POST' && (x = p.match(/^\/api\/admin\/withdrawal\/([0-9a-f]{12})\/(approve|reject)$/))) {
    adm(c); const w = db.withdrawals.find(q => q.id === x[1]); if (!w) fail(404, 'Withdrawal not found');
    if (w.status !== 'pending') fail(400, 'Already handled');
    if (x[2] === 'approve') {
      w.status = 'paid'; w.paidAt = Date.now();
      log('withdraw', `Paid ৳${w.amount} withdrawal to ${w.name} (${w.method})`);
    } else {
      const u = db.users.find(q => q.uid === w.uid); if (u) u.coins += w.coins;
      w.status = 'rejected'; w.note = String(c.body.note || '').trim().slice(0, 100);
      log('withdraw', `Rejected withdrawal of ${w.name}; ${fmt(w.coins)} coins refunded`);
    }
    save(); return { ok: true };
  }
  if (m === 'POST' && (x = p.match(/^\/api\/admin\/order\/([0-9a-f]{12})\/(approve|reject)$/))) {
    adm(c); const o = db.orders.find(q => q.id === x[1]); if (!o) fail(404, 'Order not found'); if (o.status !== 'pending') fail(400, 'Already handled');
    if (x[2] === 'approve') {
      const u = db.users.find(q => q.uid === o.uid); if (!u) fail(400, 'Player no longer exists');
      u.coins += o.coins; o.status = 'approved';
      const rf = u.refBy && !u.refCounted ? db.users.find(q => q.uid === u.refBy) : null;
      if (rf) { u.refCounted = true; rf.refDep = (rf.refDep || 0) + 1; if (rf.refDep % S().refNeed === 0) { rf.coins += S().refBonus; log('ref', `Referral reward: +${fmt(S().refBonus)} to ${rf.name}`); } }
      log('pay', `Approved ${o.trx}: +${fmt(o.coins)} to ${u.name} (৳${o.price})`);
    } else { o.status = 'rejected'; o.note = String(c.body.note || '').trim().slice(0, 60); log('pay', `Rejected ${o.trx} (${o.name})`); }
    save(); return { ok: true };
  }
  return undefined;
}

/* ---------- HTTP ---------- */
const INDEX = fs.existsSync(path.join(__dirname, 'public', 'index.html')) ? path.join(__dirname, 'public', 'index.html') : path.join(__dirname, 'index.html');
const SEC = { 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin', 'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'" };
function readBody(req) { return new Promise((ok, no) => { let b = ''; req.on('data', d => { b += d; if (b.length > 50000) { no(new E(413, 'Too large')); req.destroy(); } }); req.on('end', () => { try { ok(b ? JSON.parse(b) : {}); } catch (e) { no(new E(400, 'Bad JSON')); } }); req.on('error', no); }); }
http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x'), p = url.pathname, m = req.method;
  const send = (code, obj, extra) => { res.writeHead(code, Object.assign({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, SEC, extra)); res.end(JSON.stringify(obj)); };
  try {
    if (m === 'GET' && (p === '/' || p === '/index.html')) { res.writeHead(200, Object.assign({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' }, SEC)); return res.end(fs.readFileSync(INDEX)); }
    if (!p.startsWith('/api/')) { res.writeHead(404, SEC); return res.end('Not found'); }
    const ck = {}; (req.headers.cookie || '').split(';').forEach(s => { const i = s.indexOf('='); if (i > 0) ck[s.slice(0, i).trim()] = s.slice(i + 1).trim(); });
    const sess = db.sessions[ck.sid]; let role = null, user = null, sid = null;
    if (sess && sess.exp > Date.now()) { sid = ck.sid; if (sess.role === 'admin') role = 'admin'; else { user = db.users.find(x => x.uid === sess.uid); if (user && !user.banned) role = 'user'; else user = null; } }
    let setCookie = null;
    const secure = (req.headers['x-forwarded-proto'] || '') === 'https' ? '; Secure' : '';
    const c = { role, user, sid, ip: (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress, body: {}, setSid: v => { setCookie = `sid=${v}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${v ? 2592000 : 0}${secure}`; } };
    if (m === 'POST') { if (!String(req.headers['content-type'] || '').includes('application/json')) fail(415, 'JSON only'); c.body = await readBody(req); }
    const h = H[m + ' ' + p]; let r;
    if (h) { if (h.auth === 'admin') adm(c); if (h.auth === 'user') needUser(c); r = h.fn(c); }
    else { r = dynamic(c, m, p); if (r === undefined) fail(404, 'Not found'); }
    send(200, r, setCookie ? { 'Set-Cookie': setCookie } : undefined);
  } catch (e) {
    if (e instanceof E) return send(e.c, { error: e.message });
    console.error(e); send(500, { error: 'Server error' });
  }
}).listen(PORT, () => console.log(`LuduLord running on http://localhost:${PORT}  (admin password: ${db.admin.def ? 'admin123 - CHANGE IT' : 'from ADMIN_PASSWORD / saved'})`));

module.exports = { applyRoll, advance, doMove, _games: games };
