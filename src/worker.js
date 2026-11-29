// Worker entry: a small router in front of the GameRoom Durable Objects.
//
// Intended behavior:
// - GET  /api/models  (admin)  -> the model list for the admin page (only models whose provider is configured).
// - POST /api/rooms   (admin)  -> creates a room with a fresh 4-letter code, returns { code }.
//   Only the admin can create rooms, so strangers can't start games that spend AI calls.
// - GET  /api/leaderboard (admin) -> per-model results across all finished real-bot games (src/stats.js).
// - POST /api/leaderboard/backfill (admin) { codes } -> adds already-finished rooms' results (no duplicates).
// - GET  /api/games (admin) -> archived games, newest first; /api/games/ID -> one game's full transcript;
//   GET  /api/models/KEY/messages (admin) -> everything that model said across archived games.
// - GET  /ws/ABCD              -> WebSocket into room ABCD. Players then send {type:'join'}, the admin sends
//   {type:'admin', key} - the password travels inside the socket, not in the URL.
// - Everything else is a static file from /public (handled by Cloudflare before this code runs).

import { MODELS } from './models.js';
import { modelAvailable, providerOf, PROVIDERS } from './ai.js';
export { GameRoom } from './room.js';
export { StatsStore } from './stats.js';

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; // no I or O to avoid confusion with 1 and 0

function isAdmin(request, env) {
  const auth = request.headers.get('Authorization') || '';
  const given = auth.replace(/^Bearer\s+/i, '');
  const want = env.ADMIN_PASSWORD || '';
  if (!want || given.length !== want.length) return false;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= given.charCodeAt(i) ^ want.charCodeAt(i);
  return diff === 0;
}

function newCode() {
  const b = new Uint8Array(4);
  crypto.getRandomValues(b);
  return [...b].map((x) => CODE_CHARS[x % CODE_CHARS.length]).join('');
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname.startsWith('/api/')) {
      if (!env.ADMIN_PASSWORD) return new Response('ADMIN_PASSWORD is not set on the server.', { status: 500 });
      if (!isAdmin(request, env)) return new Response('Wrong admin password.', { status: 401 });

      if (url.pathname === '/api/models' && request.method === 'GET') {
        return Response.json(MODELS.filter((m) => modelAvailable(env, m)).map((m) => ({
          key: m.key, label: m.label, model: m.model, enabledByDefault: m.enabledByDefault,
          company: m.company, chance: m.chance ?? null, provider: PROVIDERS[providerOf(m)].name,
        })));
      }

      const stats = () => env.STATS.get(env.STATS.idFromName('global'));
      if (url.pathname === '/api/leaderboard' && request.method === 'GET') {
        return stats().fetch('https://stats/leaderboard');
      }
      // Game archive (host-only): past games, one game's transcript, one model's messages across games.
      if (url.pathname === '/api/games' && request.method === 'GET') return stats().fetch('https://stats/games');
      const gm = url.pathname.match(/^\/api\/games\/([A-Za-z0-9-]{1,40})$/);
      if (gm && request.method === 'GET') return stats().fetch(`https://stats/game?id=${encodeURIComponent(gm[1])}`);
      const mm = url.pathname.match(/^\/api\/models\/([A-Za-z0-9_-]{1,40})\/messages$/);
      if (mm && request.method === 'GET') return stats().fetch(`https://stats/messages?model=${encodeURIComponent(mm[1])}`);

      // Adds finished games that ended before the leaderboard existed: { codes: ["ABCD", ...] }.
      // Re-running it for an already counted game refreshes its archived transcript.
      if (url.pathname === '/api/leaderboard/backfill' && request.method === 'POST') {
        const { codes = [] } = await request.json().catch(() => ({}));
        const out = {};
        for (const code of codes.slice(0, 50).map((c) => String(c).toUpperCase()).filter((c) => /^[A-Z]{4}$/.test(c))) {
          const res = await env.ROOMS.get(env.ROOMS.idFromName(code)).fetch('https://room/result');
          if (!res.ok) { out[code] = await res.text(); continue; }
          const r = await stats().fetch('https://stats/record', { method: 'POST', body: await res.text() });
          out[code] = (await r.json()).new ? 'added' : 'already counted';
        }
        return Response.json(out);
      }

      if (url.pathname === '/api/rooms' && request.method === 'POST') {
        const settings = await request.json().catch(() => ({}));
        for (let attempt = 0; attempt < 8; attempt++) {
          const code = newCode();
          const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
          const res = await stub.fetch('https://room/init', { method: 'POST', body: JSON.stringify({ code, settings }) });
          if (res.status === 409) continue; // code already used, try another
          if (!res.ok) return new Response(await res.text(), { status: 500 });
          return Response.json({ code });
        }
        return new Response('Could not find a free room code.', { status: 500 });
      }
      return new Response('Not found', { status: 404 });
    }

    const m = url.pathname.match(/^\/ws\/([A-Za-z]{4})$/);
    if (m) {
      if (request.headers.get('Upgrade') !== 'websocket') return new Response('Expected WebSocket', { status: 426 });
      const code = m[1].toUpperCase();
      return env.ROOMS.get(env.ROOMS.idFromName(code)).fetch(request);
    }

    return new Response('Not found', { status: 404 });
  },
};
