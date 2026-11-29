// End-to-end simulation against `wrangler dev` with MOCK_AI=1.
// Creates a room, connects fake human players and the admin, plays a full game, then a second round with the
// same players plus one extra seat, and checks that no player ever receives information their seat shouldn't
// see - above all, anything that tells humans and bots apart (only the admin may know that).
// Usage: node test/simulate.mjs [humans] [bots] [baseUrl]
// Short timers by default (for MOCK_AI=1). For a real-bot run against `npm run dev`, give the bots time:
//   SIM_SPEAK_SEC=75 SIM_VOTE_SEC=60 SIM_ACT_SEC=90 SIM_ROUNDS=1 node test/simulate.mjs 1 5
// SIM_ONE_ROUND=1 stops after the first game (no "new round" test). Night lengths are printed for timing work.
// With SIM_SPEAK_SEC >= 11 it also checks that no bot message or pass appears before 8s into its turn.
// SIM_AGENT=1 makes human1 declare itself an Anthropic agent (hidden join flag); the spread check then counts it.
// SIM_PARTNERS=gpt41,haiku45 ticks those models under "Allow mafia humans to partner with:" (default: none).
// 0 humans: a bots-only game (the host's "Start with bots only"); first checks a plain Start is refused.
// SIM_PAUSE=1 turns on the debug pause and resumes each pause after a moment. To make bot requests fail, run the server
// with MOCK_LATENCY_MS (e.g. 1000) and keep SIM_SPEAK_SEC short (5): those requests then count as "not sent".
// SIM_VIGILANTE=1 turns on the Vigilante (dealt at 8+ seats); the run then checks its one shot from Night 2 on.
import WebSocket from 'ws';
import { MODELS, ALWAYS_SEATED } from '../src/models.js';
const voteDeadlines = {}, voteSecSeen = new Set(); // day-vote deadlines per round:day:phase, vote times seen
// Votes human3 let run out: their result must come the bots' 8s grace after the deadline, not sooner.
const idleVoteDeadlines = [];
let graceChecks = 0;
const mixedMafia = new Set(); // rounds where a human and a partner bot were Mafia together

const humans = +(process.argv[2] || 1);
const bots = +(process.argv[3] || 5);
const base = process.argv[4] || 'http://127.0.0.1:8790'; // [dev] port in wrangler.toml
const PW = 'testpw';
const wsBase = base.replace(/^http/, 'ws');
const violations = [];
const SPEAK_SEC = +(process.env.SIM_SPEAK_SEC || 5);
const ID_FORMAT = /^p[A-Za-z0-9]{8}$/;
const PRONOUN_KEYS = ['he', 'she', 'they', null];
let noteCount = 0; // Doctor "protected last night" greyed-out entries seen by humans
let protectCount = 0; // protect choices human Doctors got (after Night 1 most should carry a greyed-out entry)
let sheriffNotes = 0; // greyed-out "already investigated" entries seen by human Sheriffs
let shootChoices = 0; // shoot choices human Vigilantes got
let humanKillChoices = 0; // kill votes human Mafia members got
let pauseCount = 0, lastPauseAt = null; // debug pauses seen (SIM_PAUSE)
let pausesShown = 0, pausesNeverShown = 0, resumeSentFor = null; // pauses that took hold / never did within 60s

const res = await fetch(`${base}/api/rooms`, {
  method: 'POST', headers: { Authorization: `Bearer ${PW}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({
    seats: humans + bots,
    speakSec: SPEAK_SEC,
    voteSec: +(process.env.SIM_VOTE_SEC || 5),
    actSec: +(process.env.SIM_ACT_SEC || 5),
    discussionRounds: +(process.env.SIM_ROUNDS || 2),
    ...(process.env.SIM_PARTNERS ? { mafiaPartners: process.env.SIM_PARTNERS.split(',') } : {}),
    ...(process.env.SIM_VIGILANTE ? { vigilante: true } : {}),
    ...(process.env.SIM_PAUSE ? { debugPause: true } : {}),
  }),
});
if (!res.ok) throw new Error(await res.text());
const { code } = await res.json();
console.log(`room ${code}: ${humans} humans + ${bots} bots`);

function check(label, v) {
  // Nothing in a player's view may separate humans from bots, in any phase.
  const raw = JSON.stringify(v);
  for (const bad of ['"ai"', 'modelKey', 'persona', '"admin"', '"humansJoined"', '"filling"', 'token', '"timing"', '"agent"', 'agentLabel', 'agentCompany', 'debrief', '"guesses"', 'fakeClaim', '🎭', 'fake-claim', '📌', 'Always seated', '⏱️', 'Vote time this round', 'Debug pause', 'requests failed in a row', 'botFailStreak', '"pause"', 'Pause requested', 'Resumed.']) {
    if (raw.includes(bad)) violations.push(`${label} got ${bad}`);
  }
  if ('notes' in v || 'admin' in v) violations.push(`${label} got admin-only data`);
  for (const p of v.players) {
    if (!ID_FORMAT.test(p.id)) violations.push(`${label} saw odd player id ${p.id}`);
    for (const k of ['kind', 'model', 'connected']) if (k in p) violations.push(`${label} saw ${k} of ${p.name}`);
    if (v.settings.pronouns && !('pronouns' in p)) violations.push(`${label} saw no pronouns key on ${p.name}`);
  }
  if (v.turn && !v.turn.deadline) violations.push(`${label} saw a turn without a deadline`);
  if (typeof v.paused !== 'boolean') violations.push(`${label} got a non-boolean paused flag`);
  const me = v.you;
  if (!me) return;
  for (const e of v.log) {
    if (e.vis === 'mafia' && (me.role !== 'mafia' || (e.round || 1) !== (adminView?.admin?.round || 1))) violations.push(`${label} saw mafia log (round ${e.round})`);
    if (e.vis !== 'all' && e.vis !== 'mafia' && e.vis !== me.id) violations.push(`${label} saw private log for ${e.vis}`);
  }
  if (v.phase === 'lobby') return;
  for (const p of v.players) {
    if (p.role && !p.you && p.alive && v.phase !== 'over' && !(me.role === 'mafia' && p.role === 'mafia')) violations.push(`${label} saw role of living ${p.name}`);
  }
}

// ---------- admin ----------
let adminView = null;
const waiters = [];
const admin = new WebSocket(`${wsBase}/ws/${code}`);
await new Promise((r) => admin.on('open', r));
// Bot speaking turns: how long after the turn started each bot message or pass appeared (BOT_MIN_POST_MS in room.js).
const botPostMs = [];
let speakTurn = null, seenLog = 0;
admin.on('message', (raw) => {
  const msg = JSON.parse(raw);
  if (msg.type !== 'state') return;
  adminView = msg.view;
  const v = adminView, now = Date.now();
  // Barred roles (noRoles in models.js): Qwen Flash is never the Sheriff.
  for (const p of v.players) if (p.role === 'sheriff' && p.model === 'Qwen Flash' && !violations.includes('Qwen Flash dealt Sheriff')) violations.push('Qwen Flash dealt Sheriff');
  for (const p of v.players) if (p.role === 'vigilante' && p.model === 'Qwen Flash' && !violations.includes('Qwen Flash dealt Vigilante')) violations.push('Qwen Flash dealt Vigilante');
  // Mafia partners: a team with a human may include bots only of the SIM_PARTNERS models (none by default, so then
  // the Mafia are all humans or all bots).
  const partnerLabels = (process.env.SIM_PARTNERS || '').split(',').filter(Boolean).map((k) => MODELS.find((m) => m.key === k)?.label);
  const mafiaNow = v.players.filter((p) => p.role === 'mafia');
  if (mafiaNow.some((p) => p.kind === 'human')) {
    for (const p of mafiaNow) if (p.kind === 'ai' && !partnerLabels.includes(p.model)) {
      const msg = `Mafia human partnered with a ${p.model} bot (not allowed)`;
      if (!violations.includes(msg)) violations.push(msg);
    }
    if (mafiaNow.some((p) => p.kind === 'ai')) mixedMafia.add(v.admin?.round || 1);
  }
  // Debug pause (SIM_PAUSE): once a pause has taken hold, no turn or choice may be running. Each pause is resumed a
  // moment after it takes hold (players see it), or after 60s if it never does.
  const pz = v.admin?.pause;
  if (pz?.shown && (v.turn || Object.keys(v.admin.pending).length)) violations.push(`a turn or choice was running while paused (${v.phase} ${v.day})`);
  if (pz && pz.at !== lastPauseAt) {
    lastPauseAt = pz.at; pauseCount++;
    if (process.env.SIM_PAUSE && !/^\d+ bot requests failed in a row/.test(pz.reason)) violations.push(`odd pause reason: ${pz.reason}`);
    const at = pz.at;
    setTimeout(() => { if (adminView.admin.pause?.at === at) { pausesNeverShown++; admin.send(JSON.stringify({ type: 'resume' })); } }, 60_000);
  }
  if (pz?.shown && pz.at !== resumeSentFor) {
    resumeSentFor = pz.at; pausesShown++;
    setTimeout(() => admin.send(JSON.stringify({ type: 'resume' })), 1500);
  }
  if (v.turn && v.turn.deadline !== speakTurn?.deadline) speakTurn = { ...v.turn, start: v.turn.deadline - SPEAK_SEC * 1000 };
  for (const e of v.log.slice(seenLog)) {
    const p = speakTurn && v.players.find((x) => x.id === speakTurn.playerId);
    if (p?.kind === 'ai' && (e.from === p.id || e.text === `${p.name} stays quiet.`)) { botPostMs.push(now - speakTurn.start); speakTurn = null; }
  }
  seenLog = v.log.length;
  for (const w of [...waiters]) if (w.pred(adminView)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(adminView); }
});
const waitAdmin = (pred) => (adminView && pred(adminView) ? Promise.resolve(adminView) : new Promise((resolve) => waiters.push({ pred, resolve })));
admin.send(JSON.stringify({ type: 'admin', key: 'wrong' }));
admin.send(JSON.stringify({ type: 'admin', key: PW }));

// ---------- humans ----------
const clients = [];
const lobbyCounts = new Set();
for (let i = 0; i < humans; i++) {
  const ws = new WebSocket(`${wsBase}/ws/${code}`);
  const c = { ws, label: `human${i + 1}`, last: null, acted: new Set(), pickedPronouns: false, idle: {} };
  clients.push(c);
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'join', ...(i === 0 && process.env.SIM_AGENT ? { agent: 'Anthropic', agentLabel: 'Sim agent' } : {}) }));
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw);
    if (msg.type !== 'state') return;
    const v = msg.view; c.last = v; check(c.label, v);
    if (i === 0) {
      const nv = v.log.filter((e) => e.kind === 'vote').length;
      if (nv > (c.votesSeen ?? nv)) {
        for (const d of idleVoteDeadlines.filter((x) => x <= Date.now() + 500)) {
          graceChecks++;
          const after = (Date.now() - d) / 1000;
          if (after < 7) violations.push(`vote result came ${after.toFixed(1)}s after the deadline, expected 8s`);
          idleVoteDeadlines.splice(idleVoteDeadlines.indexOf(d), 1);
        }
      }
      c.votesSeen = nv;
    }
    if (v.phase === 'lobby' && i === 0 && (adminView?.admin?.round || 1) === 1) lobbyCounts.add(v.lobby.joined);
    if (v.phase === 'lobby' && v.settings.pronouns && !c.pickedPronouns && v.you) {
      c.pickedPronouns = true;
      ws.send(JSON.stringify({ type: 'pronouns', value: PRONOUN_KEYS[Math.floor(Math.random() * PRONOUN_KEYS.length)] }));
    }
    const pend = v.you && v.you.pending;
    if (!pend) return;
    const key = pend.kind + pend.deadline;
    if (c.acted.has(key)) return;
    c.acted.add(key);
    // Day votes: each human's deadline is this round's vote time (host-only "⏱️ Vote time" line), the same for all,
    // and that time counts every seat (bots and human seats' stand-ins).
    if (pend.kind === 'vote') {
      const line = [...(adminView?.log || [])].reverse().find((e) => /Vote time this round: \d+s/.test(e.text || ''));
      const sec = line ? +line.text.match(/Vote time this round: (\d+)s/)[1] : null;
      const seatsCounted = line ? +(line.text.match(/counting all (\d+) seats/) || [])[1] : null;
      if (line && seatsCounted !== (adminView?.admin?.settings?.seats ?? seatsCounted)) violations.push(`vote time counted ${seatsCounted} seats, room has ${adminView.admin.settings.seats}`);
      const left = (pend.deadline - Date.now()) / 1000;
      if (!sec) { if (!violations.includes('no vote time line')) violations.push('no vote time line'); }
      else if (left > sec + 1 || left < sec - 15) violations.push(`${c.label}: vote deadline ${left.toFixed(1)}s away, expected about ${sec}s`);
      const vk = `${adminView?.admin?.round || 1}:${v.day}:${v.phase}`;
      if (voteDeadlines[vk] == null) voteDeadlines[vk] = pend.deadline;
      else if (Math.abs(voteDeadlines[vk] - pend.deadline) > 1000) violations.push(`${c.label}: vote deadline differs from another human's (${vk})`);
      voteSecSeen.add(sec);
    }
    // A Doctor's greyed-out entry: only on a protect choice, at most one, and it must be the Doctor's own pick from
    // the night before (their latest "You protected X" line this round).
    if (pend.kind === 'protect') { protectCount++; if (process.env.SIM_DEBUG) console.log('protect', v.day, JSON.stringify(pend.options)); }
    const lastNight = (pend.options || []).filter((o) => o.lastNight);
    if (lastNight.length) {
      noteCount++;
      if (pend.kind !== 'protect') violations.push(`${c.label}: "protected last night" entry on a ${pend.kind} choice`);
      if (lastNight.length > 1) violations.push(`${c.label}: more than one "protected last night" entry`);
      const r = adminView?.admin?.round || 1;
      const mine = v.log.filter((e) => e.kind === 'private' && (e.round || 1) === r && e.day === v.day - 1 && /you protected /i.test(e.text)).pop();
      if (!mine || !mine.text.includes(`protected ${lastNight[0].name}.`)) violations.push(`${c.label}: greyed-out ${lastNight[0].name} wasn't their pick last night`);
    }
    if (pend.note) violations.push(`${c.label}: unexpected choice note: ${pend.note}`);
    // A human Mafia member's kill vote always offers "talk more" while a teammate is alive and extra rounds are left.
    if (pend.kind === 'kill' && v.you.role === 'mafia') {
      const r = adminView?.admin?.round || 1;
      const mates = v.players.filter((p) => p.role === 'mafia' && p.alive).length;
      const used = Math.max(0, ...v.log.filter((e) => e.vis === 'mafia' && (e.round || 1) === r && e.day === v.day).map((e) => +(/extra round (\d) of/.exec(e.text)?.[1] || 0)));
      humanKillChoices++;
      if (mates > 1 && used < 3 && !pend.options.some((o) => o.id === 'talkmore')) violations.push(`${c.label}: human Mafia kill vote without Talk more (night ${v.day}, ${used} extra rounds used)`);
    }
    // A shoot choice: only for the Vigilante, from Night 2 on, while their shot is unused, always with Hold fire.
    if (pend.kind === 'shoot') {
      shootChoices++;
      const r = adminView?.admin?.round || 1;
      if (v.you.role !== 'vigilante') violations.push(`${c.label}: shoot choice as ${v.you.role}`);
      if (v.day < 2) violations.push(`${c.label}: shoot choice on Night ${v.day}`);
      if (v.log.some((e) => e.kind === 'private' && (e.round || 1) === r && /^🔫 You shot/.test(e.text))) violations.push(`${c.label}: shoot choice after the shot was used`);
      if (!pend.options.some((o) => o.id === 'hold')) violations.push(`${c.label}: shoot choice without Hold fire`);
      if (pend.options.some((o) => o.id === v.you.id)) violations.push(`${c.label}: could shoot themselves`);
    }
    // Greyed-out entries (a Sheriff's already-investigated players) only on the Sheriff's list, and each must repeat
    // that Sheriff's own earlier result for that player, nothing more.
    for (const o of pend.options || []) {
      if (!o.checked) continue;
      if (o.lastNight) violations.push(`${c.label}: entry both checked and lastNight`);
      sheriffNotes++;
      if (pend.kind !== 'investigate') violations.push(`${c.label}: greyed-out option on a ${pend.kind} choice`);
      const mine = v.log.find((e) => e.kind === 'private' && (e.round || 1) === (adminView?.admin?.round || 1) && e.text.includes(`🔎 You investigated ${o.name}:`));
      if (!mine) violations.push(`${c.label}: greyed-out ${o.name} was never investigated by them`);
      else if ((o.checked === 'Mafia') !== mine.text.includes('they ARE Mafia')) violations.push(`${c.label}: greyed-out ${o.name} shows the wrong result`);
    }
    // human3 goes idle to exercise timeouts; human2 sometimes passes
    if (i === 2 && Math.random() < 0.5) {
      // A skipped night choice must come back as a private "⏰ ... didn't choose in time" line (Doctor/Sheriff:
      // with the game's random pick; Mafia: the vote counted as No kill).
      if (['kill', 'protect', 'investigate', 'shoot'].includes(pend.kind)) { const r = adminView?.admin?.round || 1; c.idle[r] = (c.idle[r] || 0) + 1; }
      if (pend.kind === 'vote' && !idleVoteDeadlines.includes(pend.deadline)) idleVoteDeadlines.push(pend.deadline);
      return;
    }
    setTimeout(() => {
      const open = pend.options && pend.options.filter((o) => !o.checked && !o.lastNight);
      if (open) ws.send(JSON.stringify({ type: 'act', target: open[Math.floor(Math.random() * open.length)].id }));
      else if (i === 1 && Math.random() < 0.3) ws.send(JSON.stringify({ type: 'pass' }));
      else ws.send(JSON.stringify({ type: 'say', text: `I am ${v.you.name} and I suspect someone <b>.` }));
    }, 100 + Math.random() * 300);
  });
}

const timeout = setTimeout(() => { console.log('TIMEOUT'); process.exit(1); }, 3_600_000);

function companySpread(view, label) {
  // Regular (no `chance`) default-ticked companies must stay within 1 of each other, except a company whose ticked
  // models are all used may stay behind; a declared agent counts for its company. No model may appear twice while
  // another regular default model is unused. Chance models ("sometimes-guests") may appear at most once and are
  // left out of the spread.
  const companies = {}, perModel = {};
  for (const m of MODELS.filter((x) => x.enabledByDefault && x.chance == null)) perModel[m.label] = 0;
  for (const m of MODELS.filter((x) => x.enabledByDefault && x.chance == null)) companies[m.company] = 0;
  for (const p of view.players.filter((x) => x.kind === 'human' && x.agent)) if (p.agent && 'Anthropic' in companies) companies.Anthropic++;
  const guests = {};
  for (const p of view.players.filter((x) => x.kind === 'ai')) {
    const m = MODELS.find((x) => x.label === p.model);
    if (m && m.chance != null) { guests[m.label] = (guests[m.label] || 0) + 1; continue; }
    if (!m || !(m.company in companies)) violations.push(`${label}: bot ${p.name} got an unticked model ${p.model}`);
    else { companies[m.company]++; perModel[m.label]++; }
  }
  const unused = Object.keys(perModel).filter((k) => perModel[k] === 0);
  const twice = Object.keys(perModel).filter((k) => perModel[k] > 1);
  if (unused.length && twice.length) violations.push(`${label}: ${twice.join(', ')} dealt twice while ${unused.join(', ')} unused`);
  const open = Object.keys(companies).filter((c) => MODELS.some((m) => m.company === c && m.label in perModel && perModel[m.label] === 0));
  // Always-seated groups (ALWAYS_SEATED): with enough bots, each default-ticked group has at least one bot.
  const botKeys = view.players.filter((x) => x.kind === 'ai').map((p) => MODELS.find((x) => x.label === p.model)?.key);
  const groups = ALWAYS_SEATED.map((grp) => grp.filter((k) => MODELS.find((m) => m.key === k)?.enabledByDefault)).filter((grp) => grp.length);
  if (botKeys.length >= groups.length) for (const grp of groups) if (!grp.some((k) => botKeys.includes(k))) violations.push(`${label}: no bot from always-seated group ${grp.join('/')}`);
  for (const [g, n] of Object.entries(guests)) if (n > 1) violations.push(`${label}: chance model ${g} appeared ${n} times`);
  const spread = Object.values(companies);
  const low = open.length ? Math.min(...open.map((c) => companies[c])) : Math.min(...spread);
  if (Math.max(...spread) - low > 1) violations.push(`${label}: uneven company spread ${JSON.stringify(companies)}`);
  return JSON.stringify(companies) + (Object.keys(guests).length ? ` + guest ${JSON.stringify(guests)}` : '');
}

function summary(a, label) {
  console.log(`${label}: winner ${a.winner}, days ${a.day}, model calls ${a.admin.aiCalls}, errors ${a.admin.aiErrors}, bots per company ${companySpread(a, label)}`);
  console.log(a.players.map((p) => `  ${p.alive ? ' ' : 'x'} ${p.name.padEnd(7)} ${(p.pronouns || '-').padEnd(9)} ${p.kind.padEnd(5)} ${p.role.padEnd(8)} ${p.model || ''}`).join('\n'));
}

// ---------- round 1 ----------
await waitAdmin((v) => v.admin.humansJoined === humans);
if (!humans) {
  // With nobody human in the room, a plain Start must do nothing; only the bots-only start goes ahead.
  admin.send(JSON.stringify({ type: 'start' }));
  await new Promise((r) => setTimeout(r, 1500));
  if (adminView.phase !== 'lobby' || adminView.admin.filling) violations.push('a plain Start began a game with no humans');
}
admin.send(JSON.stringify({ type: 'start', ...(humans ? {} : { botsOnly: true }) }));
await waitAdmin((v) => v.phase !== 'lobby');

// Bots should have trickled into the lobby one by one, not all at once (seen by a human in the lobby).
if (humans && bots > 1 && lobbyCounts.size < 3) violations.push(`bots all joined the lobby at once (counts seen: ${[...lobbyCounts]})`);

// Nobody can join once the game has started.
const late = new WebSocket(`${wsBase}/ws/${code}`);
await new Promise((r) => late.on('open', r));
const lateResult = new Promise((r) => late.on('message', (m) => r(JSON.parse(m))));
late.send(JSON.stringify({ type: 'join' }));
if ((await lateResult).type !== 'error') violations.push('late joiner was allowed in');
late.close();

const r1 = await waitAdmin((v) => v.phase === 'over');
await new Promise((r) => setTimeout(r, 300));
if (r1.players.filter((p) => p.kind === 'ai').length !== bots) violations.push('wrong number of bots');
summary(adminView, 'round 1');
const tm = adminView.admin.timing || [];
if (!tm.length || tm.reduce((n, t) => n + t.ok, 0) === 0) violations.push('host timing table is empty');
console.log('timing: ' + tm.map((t) => `${t.model} ${t.ok}/${t.calls} med ${t.median}ms`).join(', '));
const r1Players = new Map(adminView.players.map((p) => [p.id, p.name]));

for (const c of clients) {
  const late = c.last.log.filter((e) => e.kind === 'private' && (e.round || 1) === 1 && e.text.startsWith('⏰'));
  if (late.length !== (c.idle[1] || 0)) violations.push(`${c.label} skipped ${c.idle[1] || 0} night choice(s) but got ${late.length} "didn't choose in time" line(s)`);
  for (const e of late) if (!/picked for you|counted as No kill|held your fire/.test(e.text)) violations.push(`${c.label} got an odd timeout line: ${e.text}`);
}
console.log(`timeouts: ${clients.map((c) => `${c.label} ${c.idle[1] || 0}`).join(', ')}; vote times seen: ${[...voteSecSeen].join('/') || 'none'}s, grace checks ${graceChecks}; mixed human+bot Mafia rounds: ${mixedMafia.size}; doctor greyed-out entries seen: ${noteCount} of ${protectCount} protect choices`);

// Bot debrief (host-only): every bot answers, never about itself, and nothing lands in its notes.
const deb = (await waitAdmin((v) => v.admin.debrief && Object.values(v.admin.debrief).every((d) => d.status !== 'waiting'))).admin.debrief;
const botIds = adminView.players.filter((p) => p.kind === 'ai').map((p) => p.id);
if (Object.keys(deb).length !== botIds.length || !botIds.every((id) => deb[id])) violations.push('debrief is missing bots');
for (const [id, d] of Object.entries(deb)) {
  if (d.status !== 'done') violations.push(`debrief for ${id}: ${d.status}`);
  else if (d.guesses.some((x) => x.id === id)) violations.push(`debrief: ${id} judged itself`);
}
// A bot killed on Night 1 gives guesses but no reaction; every other bot that answered gives a reaction.
const l1 = adminView.log.filter((e) => (e.round || 1) === 1);
const n1 = l1.findIndex((e) => e.text === '🌙 Night 1 falls.');
const n1Death = l1.slice(n1 + 1).find((e) => e.kind === 'death' || e.text.startsWith('☀️'));
const n1Victim = n1Death?.kind === 'death' ? adminView.players.find((p) => n1Death.text.startsWith(`☀️ ${p.name} was killed`)) : null;
for (const [id, d] of Object.entries(deb)) {
  const first = n1Victim?.id === id;
  if (!!d.firstNight !== first) violations.push(`debrief: ${id} firstNight flag is wrong`);
  if (d.status === 'done' && (first ? d.reaction : !d.reaction)) violations.push(`debrief: ${id} ${first ? 'killed Night 1 but gave a reaction' : 'gave no reaction'}`);
}
console.log(`night 1 victim: ${n1Victim ? `${n1Victim.name} (${n1Victim.kind})` : 'none'}`);
{
  const shownLines = l1.filter((e) => e.vis === 'all' && e.text.startsWith('⏸️ The game is paused')).length;
  if (!process.env.SIM_PAUSE && pauseCount) violations.push(`${pauseCount} pause(s) without the debug setting`);
  if (process.env.SIM_PAUSE) console.log(`debug pauses: ${pauseCount}, took hold ${pausesShown}, never took hold ${pausesNeverShown} (players saw ${shownLines} "paused" line(s))`);
  if (process.env.SIM_PAUSE && pauseCount && !pausesShown) violations.push('no debug pause ever took hold');
  if (shownLines !== l1.filter((e) => e.vis === 'all' && e.text === '▶️ The game continues.').length) violations.push('"paused" and "continues" lines don\'t pair up');
}
if ((adminView.notes || []).some((n) => n.notes.some((x) => x.when === 'Debrief'))) violations.push('debrief answer was saved in bot notes');
console.log(`debrief: ${Object.values(deb).filter((d) => d.status === 'done').length}/${botIds.length} bots answered, e.g. "${Object.values(deb).find((d) => d.reaction)?.reaction || '-'}"`);

// The Sheriff never investigates the same player twice in a game.
const checks = {};
for (const e of adminView.log.filter((x) => (x.round || 1) === 1 && x.kind === 'private')) {
  const m = /🔎 You investigated (.+?): they/.exec(e.text);
  if (!m) continue;
  const seen = (checks[e.vis] ||= []);
  if (seen.includes(m[1])) violations.push(`sheriff investigated ${m[1]} twice`);
  seen.push(m[1]);
}
console.log(`sheriff checks: ${Object.values(checks).map((x) => x.join(', ')).join(' | ') || 'none'}; greyed-out entries seen: ${sheriffNotes}`);

// Vigilante: dealt only with the setting at 8+ seats (with a Villager left), and never otherwise. One shot at most,
// never on Night 1; every shoot request (bot notes labelled "shoot") came from the Vigilante; up to two night deaths.
{
  const r1Log = adminView.log.filter((e) => (e.round || 1) === 1);
  const mafiaN = adminView.players.filter((p) => p.role === 'mafia').length;
  const seats = adminView.players.length;
  const wantVig = process.env.SIM_VIGILANTE && seats >= 8 && seats - mafiaN - 2 >= 2 ? 1 : 0;
  const vigs = adminView.players.filter((p) => p.role === 'vigilante');
  if (vigs.length !== wantVig) violations.push(`${vigs.length} Vigilantes dealt, expected ${wantVig}`);
  const vig = vigs[0];
  const shots = r1Log.filter((e) => e.kind === 'private' && /^🔫 You shot/.test(e.text));
  if (shots.length > 1) violations.push(`${shots.length} Vigilante shots in one game`);
  for (const e of shots) if (e.day < 2 || e.vis !== vig?.id) violations.push(`bad shot line: day ${e.day}, to ${e.vis}: ${e.text}`);
  for (const n of adminView.notes || []) for (const x of n.notes) {
    if (!/ shoot$/.test(x.when)) continue;
    if (n.playerId !== vig?.id) violations.push(`${n.name} (not the Vigilante) was asked to shoot`);
    if (x.when === 'Night 1 shoot') violations.push('Vigilante was asked to shoot on Night 1');
  }
  const deathsPerNight = {};
  for (const e of r1Log) if (e.kind === 'death' && e.text.startsWith('☀️')) deathsPerNight[e.day] = (deathsPerNight[e.day] || 0) + 1;
  if (Object.values(deathsPerNight).some((n) => n > 2)) violations.push(`more than 2 deaths in a night: ${JSON.stringify(deathsPerNight)}`);
  const doubles = Object.values(deathsPerNight).filter((n) => n === 2).length;
  console.log(`vigilante: ${vig ? `${vig.name} (${vig.kind})` : 'none'}; ${shots.length ? shots[0].text : 'no shot'}; nights with 2 deaths: ${doubles}; human shoot choices: ${shootChoices}`);
}

// Fake-claim plan (host-only log): at most one per round, always a Mafia bot.
const plans = adminView.log.filter((e) => (e.round || 1) === 1 && e.text.startsWith('🎭'));
if (plans.length > 1) violations.push(`${plans.length} fake-claim plans in one round`);
for (const e of plans) {
  if (e.vis !== 'admin') violations.push('fake-claim plan line is not admin-only');
  const p = adminView.players.find((x) => e.text.startsWith(`🎭 ${x.name} (Mafia)`));
  if (!p || p.role !== 'mafia' || p.kind !== 'ai') violations.push(`fake-claim plan is not on a Mafia bot: ${e.text}`);
}
console.log(`fake claim: ${plans.length ? plans[0].text : 'none this game'}`);

// Mafia kill vote: every night ends with exactly one result line, after at most 3 extra rounds (ties + talk more).
const mafiaLines = adminView.log.filter((e) => (e.round || 1) === 1 && e.vis === 'mafia' && e.kind === 'private');
const killNights = [];
for (const day of new Set(mafiaLines.map((e) => e.day))) {
  const lines = mafiaLines.filter((e) => e.day === day);
  const results = lines.filter((e) => /chose to kill|nobody is killed/.test(e.text));
  const ties = lines.filter((e) => e.text.startsWith('🤝')).length;
  const talks = lines.filter((e) => e.text.startsWith('💬')).length;
  if (results.length !== 1) violations.push(`night ${day}: ${results.length} Mafia result lines`);
  if (ties + talks > 3) violations.push(`night ${day}: ${ties} tie + ${talks} talk-more rounds`);
  const r = results[0]?.text || '';
  killNights.push(`N${day}: ${ties ? `${ties} tie round(s), ` : ''}${talks ? `${talks} talk-more round(s), ` : ''}${/nobody/.test(r) ? 'no kill' : /random/.test(r) ? 'random' : 'kill'}`);
}
console.log(`mafia votes: ${killNights.join(' | ')}`);

// Talk more: on a night when the living Mafia had no more bots than humans, only the humans may vote it, so a vote
// count can't show more "Talk more" votes than there were human Mafia alive.
{
  const deathDay = {};
  for (const e of adminView.log.filter((x) => (x.round || 1) === 1 && x.kind === 'death')) {
    const m = /^☀️ (.+?) was killed|^⚖️ The town voted out (.+?) \(/.exec(e.text);
    if (m) deathDay[m[1] || m[2]] = e.day; // a night kill is logged on the next day, a vote-out on its own day
  }
  let mixedNights = 0;
  for (const day of new Set(mafiaLines.map((e) => e.day))) {
    const alive = adminView.players.filter((p) => p.role === 'mafia' && !(deathDay[p.name] < day));
    const bots = alive.filter((p) => p.kind === 'ai').length, humansM = alive.length - bots;
    if (alive.length < 2 || bots > humansM) continue;
    mixedNights++;
    for (const e of mafiaLines.filter((x) => x.day === day)) {
      const n = +(/Talk more (\d+)/.exec(e.text)?.[1] || 0);
      if (n > humansM) violations.push(`night ${day}: ${n} Talk more votes but only ${humansM} human Mafia (bots must not get it)`);
    }
  }
  console.log(`talk more: human Mafia kill votes seen ${humanKillChoices}; nights where bots had no Talk more: ${mixedNights}`);
}

// Bots may pass in day discussion. A pass must look exactly like a human's: the same public "X stays quiet." line.
const quiet = adminView.log.filter((e) => (e.round || 1) === 1 && e.vis === 'all' && / stays quiet\.$/.test(e.text));
const quietBots = quiet.filter((e) => adminView.players.find((p) => e.text === `${p.name} stays quiet.`)?.kind === 'ai').length;
console.log(`stays quiet: ${quiet.length} lines, ${quietBots} from bots`);

// Day vote ties: one turn each for everyone not tied (seat order), then the tied players' last words, then a final
// vote by the same voters with only tied players (or skip) as targets, then exactly one outcome line.
const tieLog = adminView.log.filter((e) => (e.round || 1) === 1);
const nameOfId = (id) => adminView.players.find((p) => p.id === id)?.name;
const speakerOf = (x) => (x.kind === 'say' ? nameOfId(x.from) : x.kind === 'sys' && / stays quiet\.$/.test(x.text) ? x.text.replace(/ stays quiet\.$/, '') : null);
const tieDays = [];
tieLog.forEach((e, i) => {
  const m = /^⚖️ (.+) are tied with (\d+) votes each\./.exec(e.text);
  if (!m) return;
  const tied = m[1].split(/, | and /);
  const voters = [];
  for (let j = i - 1; j >= 0 && tieLog[j].kind === 'vote'; j--) voters.unshift(nameOfId(tieLog[j].from));
  const rest = tieLog.slice(i + 1);
  const lw = rest.findIndex((x) => x.text.startsWith('🎤 Last words'));
  const fv = rest.findIndex((x) => x.text.startsWith('🗳️ Final vote'));
  if (lw < 0 || fv < lw) { violations.push(`day ${e.day} tie: missing last-words or final-vote line`); return; }
  const asked = rest.slice(0, lw).map(speakerOf).filter(Boolean);
  const last = rest.slice(lw + 1, fv).map(speakerOf).filter(Boolean);
  const expectAsk = voters.filter((n) => !tied.includes(n));
  if (asked.join() !== expectAsk.join()) violations.push(`day ${e.day} tie: questions from [${asked}] instead of [${expectAsk}]`);
  if (last.join() !== tied.join()) violations.push(`day ${e.day} tie: last words from [${last}] instead of [${tied}]`);
  let k = fv + 1;
  const revotes = [];
  while (rest[k]?.kind === 'vote') revotes.push(rest[k++]);
  if (revotes.map((v) => nameOfId(v.from)).join() !== voters.join()) violations.push(`day ${e.day} tie: final vote by different voters`);
  for (const v of revotes) {
    const t = / voted for (.+)\.$/.exec(v.text)?.[1];
    if (t && !tied.includes(t)) violations.push(`day ${e.day} tie: final vote for ${t}, who wasn't tied`);
  }
  const outcome = rest[k]?.text || '';
  if (!/^⚖️ (The town voted out|Still tied|Nobody is eliminated)/.test(outcome)) violations.push(`day ${e.day} tie: no outcome line after the final vote`);
  tieDays.push(`D${e.day}: ${tied.join('/')} -> ${/voted out/.test(outcome) ? outcome.match(/voted out (\S+)/)[1] : /Still tied/.test(outcome) ? 'still tied' : 'nobody'}`);
});
console.log(`day ties: ${tieDays.join(' | ') || 'none'}`);

// With turns long enough to show it (speakSec >= 11), no bot message or pass may appear before 8s into its turn.
if (botPostMs.length) {
  const sorted = [...botPostMs].sort((a, b) => a - b);
  console.log(`bot posts: ${sorted.length}, earliest ${(sorted[0] / 1000).toFixed(1)}s, median ${(sorted[sorted.length >> 1] / 1000).toFixed(1)}s into the turn (turns ${SPEAK_SEC}s)`);
  if (SPEAK_SEC >= 11) for (const ms of sorted) if (ms < 8000 - 150) violations.push(`a bot posted ${(ms / 1000).toFixed(1)}s into its turn (minimum 8s)`);
}

const nights = (v) => (v.admin.nightStats || []).map((n) => `N${n.night}: chat ${(n.chatMs / 1000).toFixed(1)}s + actions ${(n.actionsMs / 1000).toFixed(1)}s = ${((n.workMs ?? n.totalMs) / 1000).toFixed(1)}s, night ${(n.totalMs / 1000).toFixed(1)}s`).join(' | ');
console.log('nights: ' + nights(adminView));
if (process.env.SIM_ONE_ROUND) {
  clearTimeout(timeout);
  console.log(violations.length ? `VIOLATIONS (${violations.length}):\n` + [...new Set(violations)].join('\n') : 'No visibility violations.');
  process.exit(violations.length ? 1 : 0);
}

// ---------- round 2: same players, one more seat ----------
const seats2 = Math.min(10, humans + bots + 1);
admin.send(JSON.stringify({ type: 'newRound', seats: seats2 }));
await waitAdmin((v) => v.phase === 'lobby' && v.admin.round === 2);
await new Promise((r) => setTimeout(r, 300));
for (const c of clients) {
  const v = c.last;
  if (v.phase !== 'lobby') violations.push(`${c.label} not back in the lobby`);
  if (!v.log.some((e) => /^Round 1 roles:/.test(e.text))) violations.push(`${c.label} has no round 1 roles summary`);
  if (!v.log.some((e) => e.kind === 'say' && (e.round || 1) === 1)) violations.push(`${c.label} lost round 1 chat`);
  if (v.you.role !== null) violations.push(`${c.label} kept a role into the round 2 lobby`);
  if (v.lobby.seats !== seats2 || v.lobby.joined !== humans + bots) violations.push(`${c.label} lobby count ${v.lobby.joined}/${v.lobby.seats}`);
}
admin.send(JSON.stringify({ type: 'start', ...(humans ? {} : { botsOnly: true }) }));
await waitAdmin((v) => v.phase !== 'lobby');
await waitAdmin((v) => v.phase === 'over');
await new Promise((r) => setTimeout(r, 300));
const a2 = adminView;
if (a2.players.length !== seats2) violations.push(`round 2 has ${a2.players.length} players, wanted ${seats2}`);
for (const [id, name] of r1Players) {
  const p = a2.players.find((x) => x.id === id);
  if (!p) violations.push(`${name} disappeared in round 2`);
  else if (p.name !== name) violations.push(`${name} was renamed to ${p.name}`);
}
summary(a2, 'round 2');

clearTimeout(timeout);
console.log('last log lines:\n' + a2.log.slice(-5).map((e) => `  [${e.vis}] ${e.text}`).join('\n'));
console.log(violations.length ? `VIOLATIONS (${violations.length}):\n` + [...new Set(violations)].join('\n') : 'No visibility violations.');
for (const c of clients) c.ws.close();
admin.close();
process.exit(violations.length ? 1 : 0);
