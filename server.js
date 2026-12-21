const http = require('http'), fs = require('fs'), crypto = require('crypto');
const rooms = new Map(), POINTS = [100, 70, 50, 35, 25];
const now = () => Math.floor(Date.now() / 1000);
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Codeforces allows about 1 request per 2 seconds, so all calls share one queue
let queue = Promise.resolve();
function cf(path) {
  const run = queue.then(async () => {
    const r = await fetch('https://codeforces.com/api/' + path, { signal: AbortSignal.timeout(15000) });
    const j = await r.json();
    if (j.status !== 'OK') throw new Error(j.comment || 'Codeforces error');
    return j.result;
  });
  queue = run.catch(() => {}).then(() => sleep(2100));
  return run;
}
const pid = p => p.contestId + p.index;

async function start(room, { minutes, ratings, count, grace }) {
  const list = String(ratings).split(/[ ,]+/).filter(Boolean).map(Number);
  count = Math.floor(+count); minutes = +minutes;
  if (!(count >= 1 && count <= 15 && minutes >= 1 && minutes <= 300 && list.length))
    throw new Error('Use 1-15 questions, 1-300 minutes and at least one rating');
  const solved = new Set();
  for (const p of room.players)
    for (const s of await cf(`user.status?handle=${p.handle}`))
      if (s.verdict === 'OK') solved.add(pid(s.problem));
  const all = (await cf('problemset.problems')).problems;
  const picked = [];
  for (let i = 0; i < count; i++) {
    const r = list[Math.min(i, list.length - 1)];
    const pool = all.filter(p => p.rating === r && !solved.has(pid(p)) && !p.tags.includes('*special') && !picked.some(q => pid(q) === pid(p)));
    if (!pool.length) throw new Error(`No unsolved problem found with rating ${r}`);
    picked.push(pool[crypto.randomInt(pool.length)]);
  }
  Object.assign(room, { problems: picked, idx: 0, history: [], end: now() + minutes * 60,
    grace: Math.max(0, +grace || 0) * 60, state: 'running' });
  room.players.forEach(p => Object.assign(p, { score: 0, checked: 0, pending: false }));
  room.q = { start: now(), solves: {} };
  watch(room).catch(e => console.error(e));
}

// The moment the current question stops accepting solutions
function closeAt(room) {
  const t = Object.values(room.q.solves);
  let c = room.end;
  if (t.length) c = Math.min(c, t.length === room.players.length ? Math.max(...t) : Math.min(...t) + room.grace);
  return room.q.skip ? Math.min(c, room.q.skip) : c;
}

async function watch(room) {
  while (room.state === 'running' && rooms.has(room.code)) {
    for (const p of room.players) {
      try {
        const at = now(), id = pid(room.problems[room.idx]);
        const subs = await cf(`user.status?handle=${p.handle}&from=1&count=20`);
        p.pending = false;
        for (const s of subs) {
          if (pid(s.problem) !== id || s.creationTimeSeconds < room.q.start) continue;
          if (s.verdict === 'OK')
            room.q.solves[p.handle] = Math.min(s.creationTimeSeconds, room.q.solves[p.handle] || Infinity);
          else if ((!s.verdict || s.verdict === 'TESTING') && s.creationTimeSeconds <= closeAt(room)) p.pending = true;
        }
        p.checked = at; room.error = '';
      } catch (e) { room.error = 'Codeforces is not responding, retrying'; }
      settle(room);
      if (room.state !== 'running') break;
    }
    await sleep(200);
  }
}

// Award points only after everyone has been checked, so ranking follows submission time
function settle(room) {
  const c = closeAt(room);
  if (now() < c || room.players.some(p => p.checked <= c || p.pending)) return;
  const order = Object.entries(room.q.solves).filter(([, t]) => t <= c).sort((a, b) => a[1] - b[1]);
  const results = order.map(([handle, t], i) => {
    const points = POINTS[i] || 20;
    room.players.find(p => p.handle === handle).score += points;
    return { handle, points, secs: t - room.q.start };
  });
  room.history.push({ n: room.idx, results });
  room.idx++;
  if (room.idx >= room.problems.length || now() >= room.end) room.state = 'done';
  else { room.q = { start: now(), solves: {} }; room.players.forEach(p => p.checked = 0); }
}

function view(room, me) {
  const p = room.state === 'running' && room.problems[room.idx];
  return { code: room.code, state: room.state, host: room.players[0] === me, me: me.handle, now: now(),
    players: room.players.map(x => ({ handle: x.handle, score: x.score })),
    end: room.end, idx: room.idx, total: room.problems?.length, history: room.history, error: room.error,
    problem: p && { name: p.name, rating: p.rating, url: `https://codeforces.com/problemset/problem/${p.contestId}/${p.index}` },
    solvers: p ? Object.keys(room.q.solves) : [], closes: p ? closeAt(room) : 0 };
}

async function api(action, body) {
  if (action === 'create' || action === 'join') {
    const [user] = await cf('user.info?handles=' + encodeURIComponent(String(body.handle).trim().split(';')[0]));
    let room = rooms.get(String(body.code).toUpperCase());
    if (action === 'create') {
      room = { code: crypto.randomBytes(3).toString('hex').toUpperCase(), players: [], state: 'lobby' };
      rooms.set(room.code, room);
      setTimeout(() => rooms.delete(room.code), 8 * 3600e3);
    }
    if (!room) throw new Error('Party not found. Check the code');
    let p = room.players.find(x => x.handle === user.handle);
    if (!p) {
      if (room.state !== 'lobby') throw new Error('This contest has already started');
      p = { handle: user.handle, score: 0, token: crypto.randomUUID() };
      room.players.push(p);
    }
    return { code: room.code, token: p.token };
  }
  const room = rooms.get(body.code), me = room?.players.find(p => p.token === body.token);
  if (!me) throw new Error('GONE');
  const host = me === room.players[0];
  if (action === 'start' && host && (room.state === 'lobby' || room.state === 'done')) {
    const before = room.state;
    room.state = 'starting';
    try { await start(room, body); } catch (e) { room.state = before; throw e; }
  }
  if (action === 'skip' && host && room.state === 'running') room.q.skip = now();
  return view(room, me);
}

http.createServer((req, res) => {
  if (req.method !== 'POST') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(fs.readFileSync(__dirname + '/index.html'));
  }
  let data = '';
  req.on('data', d => { data += d; if (data.length > 2000) req.destroy(); });
  req.on('end', async () => {
    let out;
    try { out = await api(req.url.slice(1), JSON.parse(data)); }
    catch (e) { out = { fail: e.message }; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(out));
  });
}).listen(process.env.PORT || 3000, () => console.log('Open http://localhost:' + (process.env.PORT || 3000)));
