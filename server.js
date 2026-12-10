// Stadt-Land-Fluss – Multiplayer-Server (ohne Abhängigkeiten): node server.js
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, 'public');
const DEFAULT_CATS = ['Stadt', 'Land', 'Fluss', 'Name', 'Tier', 'Beruf'];
const LETTERS = 'ABDEFGHIJKLMNOPRSTUVWZ'.split('');
const STOP_SECONDS = 10;
const COUNTDOWN_MS = 4500; // Buchstaben-Animation vor jeder Runde
const DATA_FILE = process.env.DATA_FILE === 'off' ? null : (process.env.DATA_FILE || path.join(__dirname, 'data', 'rooms.json'));
const UP_POINTS = 2; // Bonus pro Upvote
const HUES = [265, 330, 160, 35, 200, 95, 5, 285, 180, 50, 310, 120];

const rooms = new Map();

// ---------- Hilfsfunktionen ----------
const norm = (s) =>
  String(s || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/ß/g, 'ss').replace(/[^a-z0-9]/g, '');

// Ähnliche Antworten erkennen: gleiche Wortstämme (Hund/Hunde) und Tippfehler bei längeren Wörtern
function lev(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}
const stem = (n) => n.replace(/(en|er|es|e|n|s)$/, '');
function similar(a, b) {
  if (a === b) return true;
  const sa = stem(a), sb = stem(b);
  if (sa === sb && sa.length >= 3) return true;
  return Math.max(a.length, b.length) >= 6 && lev(a, b) <= 1;
}
const activePlayers = (room) => Object.keys(room.players).filter((id) => !room.players[id].spectator);

function newCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  for (;;) {
    let c = '';
    for (let i = 0; i < 4; i++) c += chars[crypto.randomInt(chars.length)];
    if (!rooms.has(c)) return c;
  }
}

function addPlayer(room, name) {
  const id = crypto.randomBytes(8).toString('hex');
  // gleiche Namen unterscheidbar machen: "Ben", "Ben 2", ...
  const base = String(name || '').trim().slice(0, 18) || 'Spieler';
  const taken = new Set(Object.values(room.players).map((p) => p.name.toLowerCase()));
  let unique = base, n = 2;
  while (taken.has(unique.toLowerCase())) unique = `${base} ${n++}`;
  room.players[id] = {
    name: unique, history: [], lastReact: 0,
    score: 0, last: 0, connected: false, ready: false, reviewed: false, spectator: false,
    hue: HUES[Object.keys(room.players).length % HUES.length],
    stats: { unique: 0, perfect: 0, rejected: 0, liked: 0 },
    answers: room.categories.map(() => ''),
  };
  if (!room.hostId) room.hostId = id;
  return id;
}

function createRoom(name) {
  const room = {
    code: newCode(), hostId: null, players: {}, phase: 'lobby',
    categories: DEFAULT_CATS.slice(), timeLimit: 120, maxRounds: 5, endMode: 'ready', hostTimer: null,
    letter: null, usedLetters: [], round: 0, stopper: null, endsAt: null,
    settingsMode: 'host', paused: false, pausedLeft: null, overrides: {},
    votes: {}, upvotes: {}, timer: null, clients: new Map(), touched: Date.now(),
  };
  rooms.set(room.code, room);
  const pid = addPlayer(room, name);
  return { room, pid };
}

// ---------- Wertung ----------
function evaluate(room) {
  const pids = activePlayers(room);
  const need = Math.floor((pids.length - 1) / 2) + 1;
  return room.categories.map((_, ci) => {
    const row = {};
    for (const pid of pids) {
      const text = (room.players[pid].answers[ci] || '').trim();
      const n = norm(text);
      let valid = true, reason = '';
      if (!n) { valid = false; reason = 'leer'; }
      else if (n[0] !== room.letter.toLowerCase()) { valid = false; reason = 'falscher Buchstabe'; }      const voters = room.votes[pid + '|' + ci] || [];
      if (valid && pids.length > 1 && voters.length >= need) { valid = false; reason = 'abgelehnt'; }
      // Der Host hat das letzte Wort: gelten lassen oder streichen
      const ov = room.overrides[pid + '|' + ci] || null;
      if (ov === 'no' && n) { valid = false; reason = 'vom Host gestrichen'; }
      else if (ov === 'ok' && n && n[0] === room.letter.toLowerCase()) { valid = true; reason = ''; }
      const ups = room.upvotes[pid + '|' + ci] || [];
      row[pid] = { text, n, valid, reason, voters, ups, ov, points: 0, base: 0, bonus: 0 };
    }
    const valids = pids.filter((p) => row[p].valid);
    for (const p of valids) {
      const same = valids.filter((q) => similar(row[q].n, row[p].n)).length;
      const base = valids.length === 1 ? 20 : same > 1 ? 5 : 10;
      row[p].base = base;
      row[p].bonus = row[p].ups.length * UP_POINTS;
      row[p].points = base + row[p].bonus;
    }
    return row;
  });
}

// ---------- Zustand an Clients ----------
function view(room, pid) {
  const v = {
    code: room.code, hostId: room.hostId, phase: room.phase,
    letter: room.letter, // wird clientseitig erst nach der Animation gezeigt; Eingaben sperrt der Server bis startsAt
    startsAt: room.startsAt, paused: room.paused, pausedLeft: room.pausedLeft, settingsMode: room.settingsMode,
    categories: room.categories, round: room.round, timeLimit: room.timeLimit,
    maxRounds: room.maxRounds, endMode: room.endMode,
    endsAt: room.endsAt, stopper: room.stopper, now: Date.now(), you: pid,
    players: Object.entries(room.players).map(([id, p]) => ({
      id, name: p.name, score: p.score, last: p.last, connected: p.connected, ready: p.ready, reviewed: p.reviewed,
      hue: p.hue, stats: p.stats, history: p.history, spectator: p.spectator,
      filled: p.answers.filter((a) => a.trim()).length,
    })),
    myAnswers: room.players[pid].answers,
  };
  if (room.phase === 'review') {
    v.results = evaluate(room).map((row) => {
      const o = {};
      for (const [id, r] of Object.entries(row)) o[id] = { text: r.text, valid: r.valid, reason: r.reason, voters: r.voters, ups: r.ups, ov: r.ov, base: r.base, bonus: r.bonus, points: r.points };
      return o;
    });
  }
  return v;
}

// ---------- Speichern (überlebt Server-Neustarts) ----------
let saveTimer = null;
function saveSoon() {
  if (!DATA_FILE || saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
      const out = {};
      for (const [code, r] of rooms) { const { timer, hostTimer, clients, ...rest } = r; out[code] = rest; }
      fs.writeFileSync(DATA_FILE + '.tmp', JSON.stringify(out));
      fs.renameSync(DATA_FILE + '.tmp', DATA_FILE);
    } catch (e) { console.error('Speichern fehlgeschlagen:', e.message); }
  }, 500);
}
function loadRooms() {
  if (!DATA_FILE) return;
  try {
    const all = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    let n = 0;
    for (const [code, r] of Object.entries(all)) {
      if (Date.now() - (r.touched || 0) > 6 * 3600 * 1000) continue;
      for (const p of Object.values(r.players)) p.connected = false;
      r.clients = new Map(); r.timer = null; r.hostTimer = null;
      rooms.set(code, r); n++;
      if (r.phase === 'playing') schedule(r);
    }
    if (n) console.log(`${n} gespeicherte(r) Raum/Räume wiederhergestellt`);
  } catch { /* noch keine Datei */ }
}

function broadcast(room) {
  room.touched = Date.now();
  saveSoon();
  for (const [pid, set] of room.clients) {
    if (!room.players[pid]) continue;
    const data = `data: ${JSON.stringify(view(room, pid))}\n\n`;
    for (const res of set) res.write(data);
  }
}

// ---------- Spiellogik ----------
function schedule(room) {
  clearTimeout(room.timer);
  if (room.phase === 'playing' && room.endsAt && !room.paused) {
    room.timer = setTimeout(() => endRound(room), Math.max(0, room.endsAt - Date.now()) + 800);
  }
}

function endRound(room) {
  if (room.phase !== 'playing') return;
  clearTimeout(room.timer);
  room.phase = 'review';
  room.votes = {};
  room.upvotes = {};
  room.overrides = {};
  room.paused = false; room.pausedLeft = null;
  room.endsAt = null;
  for (const p of Object.values(room.players)) p.reviewed = false;
  broadcast(room);
}

// Wertung übernehmen und zur nächsten Phase wechseln
function finishRound(room) {
  if (room.phase !== 'review') return;
  const res = evaluate(room);
  for (const id of activePlayers(room)) {
    const p = room.players[id];
    const pts = res.reduce((s, row) => s + row[id].points, 0);
    p.last = pts;
    p.score += pts;
    p.history.push(pts);
    for (const row of res) {
      const r = row[id];
      if (r.base >= 10) p.stats.unique++;
      if (r.base === 20) p.stats.perfect++;
      if (r.valid) p.stats.liked += r.ups.length;
      if (r.text && !r.valid) p.stats.rejected++;
    }
  }
  room.phase = room.maxRounds && room.round >= room.maxRounds ? 'final' : 'scoreboard';
  broadcast(room);
}

function checkAllReviewed(room) {
  if (room.phase !== 'review') return;
  const active = Object.values(room.players).filter((p) => p.connected && !p.spectator);
  if (active.length && active.every((p) => p.reviewed)) finishRound(room);
}

function startRound(room) {
  const free = LETTERS.filter((l) => !room.usedLetters.includes(l));
  const pool = free.length ? free : LETTERS;
  if (!free.length) room.usedLetters = [];
  room.letter = pool[crypto.randomInt(pool.length)];
  room.usedLetters.push(room.letter);
  room.round++;
  room.phase = 'playing';
  room.stopper = null;
  room.votes = {};
  room.upvotes = {};
  room.overrides = {};
  room.paused = false; room.pausedLeft = null;
  for (const p of Object.values(room.players)) { p.answers = room.categories.map(() => ''); p.last = 0; p.ready = false; }
  room.startsAt = Date.now() + COUNTDOWN_MS;
  room.endsAt = room.timeLimit ? room.startsAt + room.timeLimit * 1000 : null;
  schedule(room);
}

const started = (room) => room.phase === 'playing' && Date.now() >= room.startsAt;
const running = (room) => started(room) && !room.paused;

// Runde sofort beenden, sobald alle (verbundenen) Spieler "Bereit" sind
function checkAllReady(room) {
  if (room.phase !== 'playing' || room.endMode !== 'ready') return;
  const active = Object.values(room.players).filter((p) => p.connected && !p.spectator);
  if (active.length && active.every((p) => p.ready)) endRound(room);
}

// Spieler komplett aus dem Raum entfernen (Rauswurf oder freiwilliges Verlassen)
function removePlayer(room, id) {
  const conns = [...(room.clients.get(id) || [])];
  room.clients.delete(id);
  delete room.players[id];
  for (const store of [room.votes, room.upvotes])
    for (const k of Object.keys(store)) { if (k.startsWith(id + '|')) delete store[k]; else store[k] = store[k].filter((v) => v !== id); }
  for (const k of Object.keys(room.overrides)) if (k.startsWith(id + '|')) delete room.overrides[k];
  const rest = Object.keys(room.players);
  if (!rest.length) { // letzter Spieler weg: Raum aufräumen
    clearTimeout(room.timer); clearTimeout(room.hostTimer); rooms.delete(room.code);
  } else {
    if (room.hostId === id) room.hostId = rest.find((p) => room.players[p].connected) || rest[0];
    broadcast(room);
    checkAllReady(room);
    checkAllReviewed(room);
  }
  for (const res of conns) { res.write('event: gone\ndata: {}\n\n'); res.end(); }
}

function handle(room, pid, a) {
  const isHost = pid === room.hostId;
  const me = room.players[pid];
  switch (a.type) {
    case 'settings':
      // Einstellungen gelten für die ganze Serie. Wer sie ändern darf, bestimmt der Host.
      if (room.phase !== 'lobby' || !(isHost || room.settingsMode === 'all')) return;
      if (isHost && ['host', 'all'].includes(a.settingsMode)) room.settingsMode = a.settingsMode;
      if (Array.isArray(a.categories)) {
        const cats = [...new Set(a.categories.map((c) => String(c).trim().slice(0, 24)).filter(Boolean))].slice(0, 12);
        if (cats.length) room.categories = cats;
      }
      if (Number.isInteger(a.timeLimit) && a.timeLimit >= 0 && a.timeLimit <= 900) room.timeLimit = a.timeLimit;
      if (Number.isInteger(a.maxRounds) && a.maxRounds >= 0 && a.maxRounds <= 30) room.maxRounds = a.maxRounds;
      if (['ready', 'stop'].includes(a.endMode)) room.endMode = a.endMode;
      break;
    case 'endround': // Notbremse für den Host (z. B. wenn jemand AFK ist)
      if (!isHost || !started(room)) return;
      endRound(room);
      return;
    case 'pause':
      if (!isHost || !running(room)) return;
      room.paused = true;
      room.pausedLeft = room.endsAt ? Math.max(0, room.endsAt - Date.now()) : null;
      clearTimeout(room.timer);
      break;
    case 'resume':
      if (!isHost || room.phase !== 'playing' || !room.paused) return;
      room.paused = false;
      if (room.pausedLeft != null) room.endsAt = Date.now() + room.pausedLeft;
      room.pausedLeft = null;
      schedule(room);
      break;
    case 'override': { // Host: Antwort gelten lassen ("ok"), streichen ("no") oder Entscheidung zurücknehmen
      if (!isHost || room.phase !== 'review' || !room.players[a.author]) return;
      const key = a.author + '|' + Number(a.cat);
      if (a.value === 'ok' || a.value === 'no') room.overrides[key] = a.value; else delete room.overrides[key];
      break;
    }
    case 'spectator': // zuschauen statt mitspielen (nur zwischen den Runden)
      if (!['lobby', 'scoreboard'].includes(room.phase)) return;
      me.spectator = !!a.value; me.ready = false; me.reviewed = false;
      break;
    case 'react': {
      const emoji = String(a.emoji || '');
      if (!['Haha', 'Heiss', 'Bravo', 'Wow', 'Hmm', 'Autsch'].includes(emoji)) return;
      if (Date.now() - me.lastReact < 400) return;
      me.lastReact = Date.now();
      const data = `event: react\ndata: ${JSON.stringify({ pid, name: me.name, emoji })}\n\n`;
      for (const set of room.clients.values()) for (const res of set) res.write(data);
      return;
    }
    case 'reviewed':
      if (room.phase !== 'review' || me.spectator) return;
      me.reviewed = !!a.value;
      broadcast(room);
      checkAllReviewed(room);
      return;
    case 'ready':
      if (!running(room) || me.spectator) return;
      me.ready = !!a.value;
      broadcast(room);
      checkAllReady(room);
      return;
    case 'kick':
      if (!isHost || a.target === pid || !room.players[a.target]) return;
      removePlayer(room, a.target);
      return;
    case 'leave': // Spieler verlässt das Spiel endgültig
      removePlayer(room, pid);
      return;
    case 'start':
      if (!isHost || !['lobby', 'scoreboard'].includes(room.phase)) return;
      // Beim Start der Serie die zuletzt gewählten Einstellungen mitschicken lassen, damit nichts veraltet ist
      if (room.phase === 'lobby' && Array.isArray(a.categories)) handle(room, pid, { ...a, type: 'settings' });
      startRound(room);
      break;
    case 'answers':
      if (!running(room) || me.spectator || !Array.isArray(a.answers)) return;
      me.answers = room.categories.map((_, i) => String(a.answers[i] || '').slice(0, 40));
      break;
    case 'stop':
      if (!running(room) || me.spectator || room.stopper) return;
      if (!me.answers.every((x) => x.trim())) return;
      room.stopper = pid;
      room.endsAt = Math.min(room.endsAt || Infinity, Date.now() + STOP_SECONDS * 1000);
      schedule(room);
      break;
    case 'vote': {
      if (room.phase !== 'review' || me.spectator || a.author === pid || !room.players[a.author] || room.players[a.author].spectator) return;
      const key = a.author + '|' + Number(a.cat);
      // Pro Antwort entweder Daumen hoch (Bonus) oder runter (Ablehnen), jeweils per Klick umschaltbar
      const up = a.dir === 'up';
      const mine = up ? room.upvotes : room.votes, other = up ? room.votes : room.upvotes;
      const list = (mine[key] = mine[key] || []);
      const i = list.indexOf(pid);
      if (i >= 0) list.splice(i, 1);
      else {
        list.push(pid);
        const o = other[key];
        if (o && o.includes(pid)) o.splice(o.indexOf(pid), 1);
      }
      break;
    }
    case 'finish': {
      if (!isHost || room.phase !== 'review') return;
      finishRound(room);
      return;
    }
    case 'end':
      if (!isHost || room.phase !== 'scoreboard') return;
      room.phase = 'final';
      break;
    case 'restart':
      if (!isHost || room.phase !== 'final') return;
      for (const p of Object.values(room.players)) { p.score = 0; p.last = 0; p.stats = { unique: 0, perfect: 0, rejected: 0, liked: 0 }; p.history = []; }
      room.usedLetters = []; room.round = 0; room.letter = null; room.phase = 'lobby';
      break;
    default: return;
  }
  broadcast(room);
}

// ---------- HTTP ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

function body(req) {
  return new Promise((resolve) => {
    let s = '';
    req.on('data', (c) => { s += c; if (s.length > 10000) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(s || '{}')); } catch { resolve({}); } });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  if (p === '/api/info') {
    // LAN-Adressen dieses Rechners (echte WLAN/LAN-Adapter zuerst, virtuelle zuletzt)
    const addrs = [];
    for (const [name, list] of Object.entries(os.networkInterfaces()))
      for (const i of list || []) if (i.family === 'IPv4' && !i.internal) addrs.push({ name, address: i.address, virtual: /virtual|vmware|vbox|vethernet|wsl|docker|hyper-v|tailscale|zerotier/i.test(name) });
    addrs.sort((a, b) => a.virtual - b.virtual);
    return json(res, 200, { port: PORT, addresses: addrs.map((a) => a.address) });
  }

  if (p === '/api/events') {
    const room = rooms.get(String(url.searchParams.get('room')).toUpperCase());
    const pid = url.searchParams.get('pid');
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    if (!room || !room.players[pid]) { res.write('event: gone\ndata: {}\n\n'); return res.end(); }
    if (!room.clients.has(pid)) room.clients.set(pid, new Set());
    room.clients.get(pid).add(res);
    res.on('error', () => {}); // abgebrochene Verbindungen (z. B. Handy im Standby) ignorieren
    room.players[pid].connected = true;
    res.write(`data: ${JSON.stringify(view(room, pid))}\n\n`);
    broadcast(room);
    const hb = setInterval(() => res.write(': hb\n\n'), 20000);
    req.on('close', () => {
      clearInterval(hb);
      const set = room.clients.get(pid);
      if (set) { set.delete(res); if (!set.size) { room.clients.delete(pid); if (room.players[pid]) room.players[pid].connected = false; } }
      // Host weg (länger als 20 s)? Dann bekommt der nächste verbundene Spieler die Krone.
      if (pid === room.hostId && room.players[pid] && !room.players[pid].connected) {
        clearTimeout(room.hostTimer);
        room.hostTimer = setTimeout(() => {
          const h = room.players[room.hostId];
          const next = Object.keys(room.players).find((id) => room.players[id].connected);
          if ((!h || !h.connected) && next) { room.hostId = next; broadcast(room); }
        }, 20000);
      }
      broadcast(room);
      checkAllReady(room);
      checkAllReviewed(room);
    });
    return;
  }

  if (req.method === 'POST' && p.startsWith('/api/')) {
    const b = await body(req);
    if (p === '/api/create') {
      if (rooms.size >= 200) return json(res, 503, { error: 'Server ist ausgelastet, bitte später nochmal' });
      const { room, pid } = createRoom(b.name);
      return json(res, 200, { room: room.code, pid });
    }
    const room = rooms.get(String(b.room || '').toUpperCase());
    if (!room) return json(res, 404, { error: 'Raum nicht gefunden' });
    if (p === '/api/join') {
      if (!String(b.name || '').trim()) return json(res, 400, { error: 'Bitte einen Namen eingeben' });
      // Gleicher Name wie ein getrennter Spieler: als derselbe Spieler weitermachen (z. B. neues Gerät, Server-Neustart)
      const nm = String(b.name).trim().toLowerCase();
      const again = Object.entries(room.players).find(([, p]) => p.name.toLowerCase() === nm && !p.connected);
      if (again) return json(res, 200, { room: room.code, pid: again[0], rejoined: true });
      if (Object.keys(room.players).length >= 12) return json(res, 400, { error: 'Raum ist voll' });
      const pid = addPlayer(room, b.name);
      return json(res, 200, { room: room.code, pid });
    }
    if (p === '/api/action') {
      if (!room.players[b.pid]) return json(res, 403, { error: 'Unbekannter Spieler' });
      try { handle(room, b.pid, b); } catch (e) { console.error('Fehler bei Aktion', b.type, e); return json(res, 500, { error: 'Serverfehler' }); }
      return json(res, 200, { ok: true });
    }
    return json(res, 404, { error: 'unbekannt' });
  }

  // statische Dateien
  const file = path.normalize(path.join(PUBLIC, p === '/' ? 'index.html' : p));
  if (!file.startsWith(PUBLIC + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Nicht gefunden'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
});

// leere/alte Räume aufräumen
setInterval(() => {
  for (const [code, r] of rooms) if (Date.now() - r.touched > 6 * 3600 * 1000 && !r.clients.size) { clearTimeout(r.timer); clearTimeout(r.hostTimer); rooms.delete(code); }
}, 600000);

loadRooms();
server.listen(PORT, '0.0.0.0', () => {
  console.log(`Stadt-Land-Fluss läuft auf http://localhost:${PORT}`);
  for (const list of Object.values(os.networkInterfaces()))
    for (const i of list) if (i.family === 'IPv4' && !i.internal) console.log(`  Im WLAN/LAN für Freunde: http://${i.address}:${PORT}`);
});

// Server am Leben halten, auch wenn mal etwas Unerwartetes passiert
process.on('uncaughtException', (e) => console.error('Unerwarteter Fehler:', e));
