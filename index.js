// Clash FPS online server (Cloudflare Workers + Durable Objects)
// weapons in game order: AK-47, Desert Eagle, M4A1-S, AWM, then 4 = knife
const WEAPONS = [
  { dmg: 28, gap: 111, range: 90 },
  { dmg: 100, gap: 400, range: 140 },
  { dmg: 20, gap: 100, range: 90 },
  { dmg: 100, gap: 1428, range: 200 },
  { dmg: 999, gap: 500, range: 3 },
];
const MAX_PLAYERS = 8, SCORE_LIMIT = 40, RESPAWN_MS = 3000, MAX_MSG_PER_SEC = 40;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== '/ws') return new Response('Clash FPS server is running');
    const code = (url.searchParams.get('room') || '').toUpperCase();
    if (!/^[A-Z0-9]{4,8}$/.test(code)) return new Response('Bad room code', { status: 400 });
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('WebSocket only', { status: 426 });
    return env.ROOM.get(env.ROOM.idFromName(code)).fetch(request);
  },
};

export class Room {
  constructor() {
    this.players = new Map(); // id -> player
    this.nextId = 1;
    this.score = [0, 0];
    this.over = false;
  }

  async fetch(request) {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();
    const name = (new URL(request.url).searchParams.get('name') || 'Player').slice(0, 12);
    this.join(server, name);
    return new Response(null, { status: 101, webSocket: client });
  }

  join(ws, name) {
    if (this.players.size >= MAX_PLAYERS) {
      ws.send(JSON.stringify({ t: 'full' }));
      ws.close(1000, 'full');
      return;
    }
    const count = [0, 0];
    for (const p of this.players.values()) count[p.team]++;
    const p = { id: this.nextId++, ws, name, team: count[0] <= count[1] ? 0 : 1,
      x: 0, y: 0, z: 0, yaw: 0, hp: 100, kills: 0, deaths: 0, w: 0, lastShot: 0, sec: 0, msgs: 0 };
    this.players.set(p.id, p);
    this.send(p, { t: 'welcome', id: p.id, team: p.team, host: this.hostId(), score: this.score,
      over: this.over, players: [...this.players.values()].map(q => this.info(q)) });
    this.broadcast({ t: 'join', player: this.info(p) }, p.id);
    ws.addEventListener('message', e => this.message(p, e.data));
    ws.addEventListener('close', () => this.leave(p));
    ws.addEventListener('error', () => this.leave(p));
  }

  info(p) {
    return { id: p.id, name: p.name, team: p.team, hp: p.hp, kills: p.kills, deaths: p.deaths,
      x: p.x, y: p.y, z: p.z, yaw: p.yaw, w: p.w };
  }

  hostId() { return this.players.keys().next().value ?? null; }

  send(p, data) { try { p.ws.send(JSON.stringify(data)); } catch (e) { this.leave(p); } }

  broadcast(data, except) {
    for (const p of this.players.values()) if (p.id !== except) this.send(p, data);
  }

  leave(p) {
    if (!this.players.delete(p.id)) return;
    this.broadcast({ t: 'leave', id: p.id, host: this.hostId() });
    if (!this.players.size) { this.score = [0, 0]; this.over = false; }
  }

  message(p, raw) {
    if (!this.players.has(p.id)) return;
    const now = Date.now(), sec = Math.floor(now / 1000);
    if (sec !== p.sec) { p.sec = sec; p.msgs = 0; }
    if (++p.msgs > MAX_MSG_PER_SEC || typeof raw !== 'string' || raw.length > 300) {
      this.leave(p);
      try { p.ws.close(1008, 'too much data'); } catch (e) {}
      return;
    }
    let m;
    try { m = JSON.parse(raw); } catch (e) { return; }
    if (!m) return;

    if (m.t === 'ping') return this.send(p, { t: 'pong', at: m.at });
    if (m.t === 'start') return this.restart(p);
    if (m.t === 'pos') {
      if (p.hp <= 0 || ![m.x, m.y, m.z, m.yaw].every(Number.isFinite)) return;
      if (Math.abs(m.x) > 500 || Math.abs(m.y) > 200 || Math.abs(m.z) > 500) return;
      p.x = m.x; p.y = m.y; p.z = m.z; p.yaw = m.yaw;
      if (Number.isInteger(m.w) && WEAPONS[m.w]) p.w = m.w;
      return this.broadcast({ t: 'pos', id: p.id, x: p.x, y: p.y, z: p.z, yaw: p.yaw, w: p.w }, p.id);
    }
    if (m.t === 'hit') return this.hit(p, m, now);
  }

  hit(p, m, now) {
    const target = this.players.get(m.id), gun = WEAPONS[p.w];
    if (this.over || p.hp <= 0 || !target || target.hp <= 0 || target.team === p.team) return;
    if (now - p.lastShot < gun.gap * 0.8) return; // faster than the weapon can fire
    if (Math.hypot(target.x - p.x, target.y - p.y, target.z - p.z) > gun.range) return;
    p.lastShot = now;
    const head = !!m.head && p.w !== 4;
    target.hp = Math.max(0, target.hp - gun.dmg * (head ? 2 : 1));
    this.broadcast({ t: 'hp', id: target.id, hp: target.hp, by: p.id });
    if (target.hp > 0) return;
    p.kills++; target.deaths++; this.score[p.team]++;
    this.broadcast({ t: 'kill', id: target.id, by: p.id, head, score: this.score });
    if (this.score[p.team] >= SCORE_LIMIT) {
      this.over = true;
      return this.broadcast({ t: 'end', winner: p.team, score: this.score });
    }
    setTimeout(() => this.respawn(target), RESPAWN_MS);
  }

  respawn(p) {
    if (!this.players.has(p.id) || p.hp > 0) return;
    p.hp = 100;
    this.broadcast({ t: 'spawn', id: p.id });
  }

  restart(p) {
    if (p.id !== this.hostId()) return;
    this.score = [0, 0]; this.over = false;
    for (const q of this.players.values()) { q.hp = 100; q.kills = 0; q.deaths = 0; }
    this.broadcast({ t: 'start', players: [...this.players.values()].map(q => this.info(q)) });
  }
}
