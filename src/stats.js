// Leaderboard: results of finished games, across all rooms.
//
// Intended behavior:
// - gameResult(game) turns a finished round (Town or Mafia won) into a small record: each player's kind, model,
//   role, whether their team won, whether they survived, and their day votes (how many, how many on an actual
//   Mafia member, how many skips). It reads only the final game state and log, so it works for old games too.
// - StatsStore is ONE Durable Object (name "global") that keeps those records, keyed by room code + round so a
//   game is never counted twice. Rooms send their result when a round ends with a winner. Mock games
//   (MOCK_AI=1) are never recorded: their "models" are random fakes.
// - leaderboard() aggregates per bot model, one row per declared AI agent (a human seat played by e.g. a Claude
//   subagent that sent the hidden agent flag), plus one "Humans" row: games, wins, wins as Mafia / as town,
//   town vote accuracy (share of a town player's non-skip votes that hit an actual Mafia member) and survival.
//   Agent rows are named by the seat's label, "Claude <model name> subagent"; early seats stored with the default
//   "AI agent (Anthropic)" are shown as "Claude Opus 5.5 subagent" (AGENT_LABEL_FIXES, applied when read). Seats a
//   subagent played before the agent flag existed are listed by game id and seat name (AGENT_SEAT_FIXES) and count
//   as that agent's in the leaderboard, game list and transcripts. Stored records are never rewritten.
// - Game archive: with each result the store also keeps that round's full transcript (gameTranscript: every player's
//   name, model, role, pronouns, each bot's private notes from that round, and the round's whole log including
//   Mafia chat and private results; admin-only lines are left out). It serves the list of past games, one game's transcript, and every chat message one model
//   wrote across all games, so the host can study how each model plays and writes. Once a game's bots have answered
//   the post-game debrief (room.js), their reactions and human/bot guesses are added to that game's archive entry.
// - Admin-only, via /api/leaderboard, /api/games and /api/models/:key/messages (see worker.js). Never sent to players.
import { modelByKey } from './models.js';

export function gameResult(g) {
  if (!g || g.phase !== 'over' || !['town', 'mafia'].includes(g.winner)) return null;
  const round = g.round || 1;
  const byName = new Map(g.players.map((p) => [p.name, p]));
  const votes = new Map(g.players.map((p) => [p.id, { votes: 0, onMafia: 0, skips: 0 }]));
  for (const e of g.log) {
    if (e.kind !== 'vote' || (e.round || 1) !== round || !votes.has(e.from)) continue;
    const v = votes.get(e.from);
    if (/ voted to skip\.$/.test(e.text)) { v.skips++; continue; }
    const m = e.text.match(/ voted for (.+)\.$/);
    const target = m && byName.get(m[1]);
    if (!target) continue;
    v.votes++;
    if (target.role === 'mafia') v.onMafia++;
  }
  return {
    id: `${g.code}-${round}`,
    code: g.code,
    round,
    endedAt: g.endedAt || g.createdAt || Date.now(),
    winner: g.winner,
    seats: g.players.length,
    players: g.players.filter((p) => p.role).map((p) => ({
      kind: p.kind,
      model: p.kind === 'ai' ? p.modelKey : null,
      role: p.role,
      agent: p.kind === 'human' && p.agentCompany ? p.agentLabel : null,
      won: (p.role === 'mafia') === (g.winner === 'mafia'),
      alive: !!p.alive,
      ...votes.get(p.id),
    })),
  };
}

// The round's full story for the archive (host-only): who was who, and everything that was said and done.
export function gameTranscript(g) {
  const round = g.round || 1;
  return {
    players: g.players.filter((p) => p.name).map((p) => ({
      id: p.id, name: p.name, kind: p.kind,
      modelKey: p.kind === 'ai' ? p.modelKey : null,
      model: p.kind === 'ai' ? modelByKey(p.modelKey)?.label || p.modelKey : null,
      agent: p.agentCompany ? p.agentLabel : null,
      role: p.role, pronouns: p.pronouns ?? null, alive: !!p.alive,
      // A bot's private notes from this round (what it wrote to itself on each turn); host-only like the rest.
      ...(p.kind === 'ai' ? { notes: (p.notes || []).filter((n) => (n.round || 1) === round).map((n) => ({ when: n.when, text: n.text })) } : {}),
    })),
    log: g.log.filter((e) => (e.round || 1) === round && e.vis !== 'admin')
      .map((e) => ({ kind: e.kind, vis: e.vis, day: e.day, phase: e.phase, from: e.from || null, text: e.text })),
  };
}

// Agent seats are labelled "Claude <model name> subagent". Some early seats joined without --label and got room.js's
// default "AI agent (Anthropic)"; all of those were Claude Opus 5.5 subagents, so they're shown under that label.
const AGENT_LABEL_FIXES = { 'AI agent (Anthropic)': 'Claude Opus 5.5 subagent' };
const agentLabel = (label) => (label ? AGENT_LABEL_FIXES[label] || label : null);
// Subagent seats from before the agent flag existed (their records say "human"), by game id and seat name.
const AGENT_SEAT_FIXES = { 'XYHN-1': { Jonah: 'Claude Opus 5.5 subagent' } };
const seatAgent = (gameId, p) => agentLabel(p.agent) || (p.kind === 'human' && AGENT_SEAT_FIXES[gameId]?.[p.name]) || null;

export function leaderboard(records) {
  const rows = new Map();
  const row = (key, label) => rows.get(key) || rows.set(key, {
    key, label, games: 0, wins: 0, mafiaGames: 0, mafiaWins: 0, townGames: 0, townWins: 0,
    townVotes: 0, townVotesOnMafia: 0, survived: 0,
  }).get(key);
  for (const rec of records) {
    for (const p of rec.players) {
      const r = p.kind === 'ai' ? row(p.model, modelByKey(p.model)?.label || p.model)
        : p.agent ? row(`agent:${agentLabel(p.agent)}`, agentLabel(p.agent)) : row('humans', 'Humans');
      r.games++;
      r.wins += p.won;
      r.survived += p.alive;
      if (p.role === 'mafia') { r.mafiaGames++; r.mafiaWins += p.won; } else {
        r.townGames++; r.townWins += p.won; r.townVotes += p.votes; r.townVotesOnMafia += p.onMafia;
      }
    }
  }
  return {
    games: records.length,
    townWins: records.filter((r) => r.winner === 'town').length,
    mafiaWins: records.filter((r) => r.winner === 'mafia').length,
    rows: [...rows.values()].sort((a, b) => b.wins / b.games - a.wins / a.games || b.games - a.games),
  };
}

export class StatsStore {
  constructor(ctx) {
    this.ctx = ctx;
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/record' && request.method === 'POST') {
      const { transcript, ...rec } = await request.json();
      if (!rec?.id || !Array.isArray(rec.players)) return new Response('bad record', { status: 400 });
      const key = `rec:${rec.id}`; // one key per game, so storage never holds one huge value
      const isNew = (await this.ctx.storage.get(key)) === undefined;
      await this.ctx.storage.put(key, rec);
      if (transcript) {
        const old = await this.ctx.storage.get(`log:${rec.id}`); // a backfill refresh keeps an existing debrief
        await this.ctx.storage.put(`log:${rec.id}`, { id: rec.id, code: rec.code, round: rec.round, endedAt: rec.endedAt, winner: rec.winner, ...transcript, debrief: old?.debrief });
      }
      return Response.json({ ok: true, new: isNew });
    }
    if (url.pathname === '/debrief' && request.method === 'POST') {
      // The bots' post-game reactions and human/bot guesses, added to an archived game once they're all in.
      const { id, debrief } = await request.json();
      const t = await this.ctx.storage.get(`log:${id}`);
      if (!t) return new Response('no transcript for that game', { status: 404 });
      await this.ctx.storage.put(`log:${id}`, { ...t, debrief });
      return Response.json({ ok: true });
    }
    if (url.pathname === '/games') {
      // Newest first; one line per game with who was who.
      const recs = [...(await this.ctx.storage.list({ prefix: 'rec:' })).values()];
      const logs = await this.ctx.storage.list({ prefix: 'log:' });
      return Response.json(recs.sort((a, b) => b.endedAt - a.endedAt).map((r) => {
        const t = logs.get(`log:${r.id}`);
        return {
          id: r.id, code: r.code, round: r.round, endedAt: r.endedAt, winner: r.winner, seats: r.seats, hasTranscript: !!t,
          players: t ? t.players.map((p) => ({ name: p.name, kind: p.kind, model: p.model, agent: seatAgent(r.id, p), role: p.role })) : [],
        };
      }));
    }
    if (url.pathname === '/game') {
      const id = url.searchParams.get('id');
      const t = await this.ctx.storage.get(`log:${id}`);
      return t ? Response.json({ ...t, players: t.players.map((p) => ({ ...p, agent: seatAgent(id, p) })) }) : new Response('no transcript for that game', { status: 404 });
    }
    if (url.pathname === '/messages') {
      // Everything one model said (day chat and Mafia chat) across all archived games, newest game first.
      const key = url.searchParams.get('model');
      const out = [];
      const logs = [...(await this.ctx.storage.list({ prefix: 'log:' })).values()].sort((a, b) => b.endedAt - a.endedAt);
      for (const t of logs) {
        const mine = new Map(t.players.filter((p) => p.modelKey === key).map((p) => [p.id, p]));
        if (!mine.size) continue;
        for (const e of t.log) {
          if ((e.kind !== 'say' && e.kind !== 'mafia') || !mine.has(e.from)) continue;
          const p = mine.get(e.from);
          out.push({ gameId: t.id, code: t.code, round: t.round, endedAt: t.endedAt, winner: t.winner, name: p.name, role: p.role, day: e.day, phase: e.phase, kind: e.kind, text: e.text });
        }
      }
      return Response.json({ model: modelByKey(key)?.label || key, messages: out });
    }
    if (url.pathname === '/leaderboard') {
      const records = [...(await this.ctx.storage.list({ prefix: 'rec:' })).values()];
      // Records carry no names, so a fixed seat is found through its transcript: both list the same seats in the
      // same order. The kind and role must match too, or the fix is skipped.
      for (const [i, rec] of records.entries()) {
        if (!AGENT_SEAT_FIXES[rec.id]) continue;
        const t = await this.ctx.storage.get(`log:${rec.id}`);
        if (!t) continue;
        records[i] = { ...rec, players: rec.players.map((p, j) => {
          const tp = t.players[j];
          const label = tp && tp.kind === p.kind && tp.role === p.role && !p.agent ? seatAgent(rec.id, tp) : null;
          return label ? { ...p, agent: label } : p;
        }) };
      }
      return Response.json(leaderboard(records));
    }
    return new Response('Not found', { status: 404 });
  }
}
