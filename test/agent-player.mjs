// Command-line player, so an AI agent (e.g. a Claude Code subagent) can play a seat like a human.
//
// Intended behavior:
// - `join CODE` runs a small daemon that holds the player WebSocket open (so the seat stays connected between
//   turns and across "new round" resets), saves the latest player view to a state folder, and sends whatever
//   commands the other subcommands queue up. Run it in the background.
// - It only ever sees what the server sends a player (viewFor): no admin password, no host data. It never reads
//   game files or server state. That's the point: the agent knows exactly what a human in that seat would know.
// - The daemon survives Windows file-lock hiccups when saving the view (retries, then plain write).
// - `wait` blocks until it's your move (speak / Mafia chat / choose a target), a new round's lobby, or game over,
//   printing everything new in the log since the last `wait`. `status` prints the current situation without waiting.
// - `say`, `pass`, `act` (target by name, "skip" for votes, "hold fire" for a Vigilante) and `pronouns` queue a
//   command for the daemon.
//   `say` refuses a message over 300 characters (the chat limit) and says how long it was, so the agent shortens
//   it itself instead of having it cut off.
// State folder: $AGENT_PLAYER_DIR, default <tmp>/mafia-agent-player. One folder = one seat.
// Usage:
//   node test/agent-player.mjs join ABCD [baseUrl] [--agent Anthropic] [--label "Claude Opus 5.5 subagent"]
//                                                       (keep running; default baseUrl http://127.0.0.1:8790)
//   --agent declares the seat's AI company (hidden join flag; the host sees it, players never do): the dealer then
//   counts this seat as that company's, and the leaderboard gives it its own row (--label names that row).
//   --agent needs --label, in the form "Claude <model name> subagent" (e.g. "Claude Opus 5.5 subagent"), so each
//   model's games land in one leaderboard row.
//   node test/agent-player.mjs wait [maxSeconds]        (default 150; exits early when there's something to do)
//   node test/agent-player.mjs status
//   node test/agent-player.mjs say "your message"
//   node test/agent-player.mjs pass
//   node test/agent-player.mjs act <name|skip>
//   node test/agent-player.mjs pronouns <he|she|they|none>
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';

const DIR = process.env.AGENT_PLAYER_DIR || path.join(os.tmpdir(), 'mafia-agent-player');
fs.mkdirSync(DIR, { recursive: true });
const F = {
  seat: path.join(DIR, 'seat.json'), // { code, token, base }
  view: path.join(DIR, 'view.json'),
  outbox: path.join(DIR, 'outbox.jsonl'),
  seen: path.join(DIR, 'seen.json'), // { logId, actionKey, round }
  error: path.join(DIR, 'error.txt'),
};
const readJson = (f, d = null) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
// Atomic replace, but Windows can refuse the rename (EPERM/EBUSY) while another process is reading the file.
// Retry briefly, then fall back to a plain write; readJson already tolerates a half-written file.
const writeJson = (f, v) => {
  const data = JSON.stringify(v);
  fs.writeFileSync(f + '.tmp', data);
  for (let i = 0; i < 5; i++) {
    try { fs.renameSync(f + '.tmp', f); return; } catch (e) {
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  try { fs.writeFileSync(f, data); } catch { /* next update will try again */ }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const [cmd, ...args] = process.argv.slice(2);

// ---------- daemon ----------
async function daemon(code, base, agent, agentLabel) {
  code = String(code || '').toUpperCase();
  if (!/^[A-Z]{4}$/.test(code)) throw new Error('join needs a 4-letter room code');
  const prev = readJson(F.seat);
  const seat = prev && prev.code === code ? prev : { code, token: null, base };
  if (agent) { seat.agent = agent; seat.agentLabel = agentLabel || null; }
  if (!prev || prev.code !== code) { for (const f of [F.view, F.seen, F.outbox, F.error]) fs.rmSync(f, { force: true }); }
  writeJson(F.seat, seat);
  let ws = null, retry = 0;
  const connect = () => {
    ws = new WebSocket(`${seat.base.replace(/^http/, 'ws')}/ws/${code}`);
    ws.on('open', () => {
      retry = 0;
      ws.send(JSON.stringify({ type: 'join', token: seat.token, ...(seat.agent ? { agent: seat.agent, agentLabel: seat.agentLabel } : {}) }));
    });
    ws.on('message', (raw) => {
      const m = JSON.parse(raw);
      if (m.type === 'joined') { seat.token = m.token; writeJson(F.seat, seat); console.log(`joined room ${code}`); }
      else if (m.type === 'state') writeJson(F.view, m.view);
      else if (m.type === 'error') { fs.writeFileSync(F.error, m.message); console.log(`server: ${m.message}`); if (m.code === 'started' || m.code === 'full') process.exit(1); }
    });
    ws.on('close', () => setTimeout(connect, Math.min(8000, 500 * 2 ** retry++)));
    ws.on('error', () => {});
  };
  connect();
  for (;;) { // send queued commands
    await sleep(250);
    if (!ws || ws.readyState !== 1 || !fs.existsSync(F.outbox)) continue;
    const lines = fs.readFileSync(F.outbox, 'utf8').split('\n').filter(Boolean);
    fs.rmSync(F.outbox, { force: true });
    for (const l of lines) ws.send(l);
  }
}

// ---------- reading the view ----------
const ROLE_TEXT = {
  mafia: 'Mafia - each night your team secretly picks someone to kill. By day, blend in and avoid being voted out.',
  doctor: 'Doctor (town) - each night protect one player (not the same one two nights running; you may protect yourself).',
  sheriff: 'Sheriff (town) - each night investigate one player and privately learn if they are Mafia.',
  vigilante: 'Vigilante (town) - one shot for the whole game: from Night 2 on, each night shoot one player (they die unless the Doctor protected them) or hold fire. Shooting town helps the Mafia.',
  villager: 'Villager (town) - no night power. Find the Mafia through discussion and votes.',
};
const nameOf = (v, id, fb) => (v.players.find((p) => p.id === id) || {}).name || fb || '?';
function line(v, e) {
  const r = (e.round || 1) > 1 || v.log.some((x) => (x.round || 1) > 1) ? `R${e.round || 1} ` : '';
  const when = e.kind === 'round' ? '' : `[${r}${e.phase === 'night' ? 'Night' : 'Day'} ${e.day}] `;
  if (e.kind === 'say') return `${when}${nameOf(v, e.from, e.name)}: ${e.text}`;
  if (e.kind === 'mafia') return `${when}(Mafia chat) ${nameOf(v, e.from, e.name)}: ${e.text}`;
  if (e.kind === 'private') return `${when}(only you know) ${e.text}`;
  return `${when}${e.text}`;
}
function situation(v) {
  const out = [];
  const you = v.you;
  out.push(`Room ${v.code} · ${v.phase === 'lobby' ? 'lobby' : v.phase === 'over' ? `game over (${v.winner} won)` : `${v.phase} ${v.day}`}`);
  if (v.phase === 'lobby') {
    out.push(`${v.lobby.joined} of ${v.lobby.seats} players here${v.lobby.starting ? ', starting now' : ''}. Your pronouns: ${you?.pronouns || 'not set'}.`);
    return out.join('\n');
  }
  if (you) {
    out.push(`You are ${you.name}${you.alive ? '' : ' (dead - you can only watch)'}. Your role: ${ROLE_TEXT[you.role] || you.role}`);
    if (you.role === 'mafia') {
      const mates = v.players.filter((p) => p.role === 'mafia' && !p.you).map((p) => p.name);
      out.push(mates.length ? `Your Mafia teammates: ${mates.join(', ')}.` : 'You are the only Mafia member.');
    }
  }
  out.push('Players: ' + v.players.map((p) => `${p.name}${p.pronouns ? ` (${p.pronouns})` : ''}${p.alive ? '' : ' [dead' + (p.role ? `, was ${p.role}` : '') + ']'}${p.you ? ' [you]' : ''}`).join(', '));
  if (v.roleCounts) out.push(`Roles in play: ${v.roleCounts.mafia} Mafia, 1 Doctor, 1 Sheriff, ${v.roleCounts.vigilante ? '1 Vigilante (one night shot per game, from Night 2), ' : ''}${v.roleCounts.villager} Villagers.`);
  return out.join('\n');
}
function todo(v) {
  const pend = v.you?.pending;
  if (!pend) return null;
  const left = Math.max(0, Math.round((pend.deadline - v.now) / 1000 - (Date.now() - fs.statSync(F.view).mtimeMs) / 1000));
  if (pend.kind === 'speak') return `YOUR TURN TO SPEAK (~${left}s left). Run: say "<message>"  or  pass`;
  if (pend.kind === 'mafia_chat') return `YOUR TURN IN THE PRIVATE MAFIA CHAT (~${left}s left). Run: say "<message>"  or  pass`;
  const what = { kill: 'Vote for who the Mafia kills (or no kill; "talk more" when listed = another Mafia chat round before deciding)', protect: 'Choose who to protect', investigate: 'Choose who to investigate', shoot: 'Shoot someone with your one shot, or "hold fire" to keep it', vote: 'Vote to eliminate (or skip)' }[pend.kind] || pend.kind;
  const done = pend.options.filter((o) => o.checked).map((o) => `${o.name}: ${o.checked}`);
  const last = pend.options.filter((o) => o.lastNight).map((o) => o.name);
  return `${what} (~${left}s left). Options: ${pend.options.filter((o) => !o.checked && !o.lastNight).map((o) => (o.id === 'skip' ? 'skip' : o.name)).join(', ')}.${done.length ? ` (Already investigated, can't pick again: ${done.join(', ')}.)` : ''}${last.length ? ` (Protected last night, can't pick again tonight: ${last.join(', ')}.)` : ''}${pend.note ? ` (${pend.note})` : ''} Run: act <name>`;
}

async function wait(maxSec) {
  const until = Date.now() + maxSec * 1000;
  for (;;) {
    const v = readJson(F.view);
    if (v) {
      const seen = readJson(F.seen, { logId: 0, actionKey: null, round: null, phase: null });
      const fresh = v.log.filter((e) => e.id > seen.logId);
      const pend = v.you?.pending;
      const actionKey = pend ? `${pend.kind}|${pend.deadline}` : null;
      const round = (v.log.filter((e) => e.kind === 'round').pop() || {}).text || 'R1';
      const newTurn = actionKey && actionKey !== seen.actionKey;
      const over = v.phase === 'over' && seen.phase !== 'over';
      const lobbyAgain = v.phase === 'lobby' && seen.phase !== 'lobby';
      if (newTurn || over || lobbyAgain || Date.now() > until) {
        if (fresh.length) console.log('NEW IN THE LOG:\n' + fresh.map((e) => '  ' + line(v, e)).join('\n') + '\n');
        console.log(situation(v));
        const t = todo(v);
        console.log('\n' + (t || (v.phase === 'over' ? 'GAME OVER. Run wait again: the host may start another round.' : v.phase === 'lobby' ? 'In the lobby. You may set pronouns, then run wait.' : 'Nothing for you to do yet. Run wait again.')));
        writeJson(F.seen, { logId: v.log.length ? v.log[v.log.length - 1].id : seen.logId, actionKey: actionKey || seen.actionKey, round, phase: v.phase });
        return;
      }
    } else if (fs.existsSync(F.error)) { console.log('Error: ' + fs.readFileSync(F.error, 'utf8')); return; }
    if (Date.now() > until) { console.log('Not joined yet (is the join daemon running?).'); return; }
    await sleep(500);
  }
}

function queue(obj) {
  fs.appendFileSync(F.outbox, JSON.stringify(obj) + '\n');
}

// ---------- commands ----------
if (cmd === 'join') {
  const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args.splice(i, 2)[1] : undefined; };
  const agent = flag('--agent');
  const label = flag('--label');
  if (agent && !label?.trim()) {
    console.log('--agent needs --label "Claude <model name> subagent", e.g. --label "Claude Opus 5.5 subagent"');
    process.exit(1);
  }
  await daemon(args[0], args[1] || 'http://127.0.0.1:8790', agent, label);
}
else if (cmd === 'wait') await wait(+(args[0] || 150)); // stay under tool time limits (Claude Code's Bash: ~180s)
else if (cmd === 'status') { const v = readJson(F.view); console.log(v ? situation(v) + '\n\n' + (todo(v) || 'Nothing for you to do right now.') : 'No view yet.'); }
else if (cmd === 'say') {
  const text = args.join(' ').trim();
  if (!text) { console.log('say needs a message'); process.exit(1); }
  const len = text.replace(/\s+/g, ' ').length;
  if (len > 300) { console.log(`Not sent: that message is ${len} characters and the limit is 300. Shorten it and send again.`); process.exit(1); }
  queue({ type: 'say', text }); console.log('sent');
} else if (cmd === 'pass') { queue({ type: 'pass' }); console.log('passed'); }
else if (cmd === 'act') {
  const v = readJson(F.view); const pend = v?.you?.pending;
  if (!pend?.options) { console.log('Nothing to choose right now.'); process.exit(1); }
  const want = args.join(' ').trim().toLowerCase();
  const o = pend.options.find((x) => !x.checked && !x.lastNight && (x.id === 'skip' ? 'skip' : x.name.toLowerCase()) === want);
  if (!o) { console.log(`Not an option. Options: ${pend.options.filter((x) => !x.checked && !x.lastNight).map((x) => (x.id === 'skip' ? 'skip' : x.name)).join(', ')}`); process.exit(1); }
  queue({ type: 'act', target: o.id }); console.log(`chose ${o.id === 'skip' ? 'skip' : o.name}`);
} else if (cmd === 'pronouns') {
  const k = (args[0] || '').toLowerCase();
  if (!['he', 'she', 'they', 'none'].includes(k)) { console.log('pronouns: he, she, they or none'); process.exit(1); }
  queue({ type: 'pronouns', value: k === 'none' ? null : k }); console.log(`pronouns set to ${k}`);
} else {
  console.log('Commands: join CODE | wait [sec] | status | say "msg" | pass | act <name|skip> | pronouns <he|she|they|none>');
}
