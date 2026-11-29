// GameRoom: one Durable Object per room code. Holds the whole game and every WebSocket.
//
// Intended behavior (keep this in sync when changing the game):
// - Bots (LLM players) fill empty seats and pass as human players. Only the admin (host) can ever tell
//   who is a bot: players never get anyone's kind or model, before, during or after the game.
// - The admin creates a room with 6-10 seats. Humans join with the room code until the seats are full;
//   each gets a secret token (kept in their browser) so they can reconnect.
// - The admin presses Start once at least one human has joined, or "Start with bots only" (start message with
//   botsOnly) for a game with no humans at all, e.g. to collect data on the models. The empty seats are then filled with bots one
//   at a time, a second or so apart, so the lobby looks like people trickling in (a human may still grab a seat
//   while this happens). Bot models are dealt by company: every ticked company gets a bot before any company gets
//   a second, and no model gets a second bot while another ticked model is unused (dealModels). A human seat whose player declared an AI company (hidden join flag `agent`, used by
//   test/agent-player.mjs) counts as that company's seat; it's still a human for everything else (e.g. one-side
//   Mafia). Models with a `chance` are rolled first: a hit adds exactly one bot of that model, a miss none.
//   Next, one bot from each always-seated group (ALWAYS_SEATED in models.js: Claude Haiku 4.5 or Claude Sonnet 4.5
//   Thinking at random, and GPT-4.1) joins; the deal counts it toward its company. Noted in the admin-only log (📌).
//   Only models whose provider is configured are ever dealt. Each provider has its own request queue (limiterFor). Then everyone gets a random character name and a random seat.
//   Roles: 1 Mafia at 6-7 players, 2 at 8-9, 3 at 10; 1 Doctor, 1 Sheriff, the rest Villagers. With the room's
//   Vigilante setting (off by default) a game of 8+ players also has 1 Vigilante, taking a Villager's seat, as long as
//   at least one Villager is left. Doctor, Sheriff and Vigilante go to random town players, skipping bots whose model
//   is barred from that role (noRoles in models.js).
//   A lone Mafia has no Mafia chat and is told they're on their own.
//   With "only bots can be Mafia", Mafia are dealt only to bots (if there are enough bots).
//   The host can override the Mafia count (1-3). Mafia partners (pickMafia): the Mafia are all bots, or a human side
//   that has at least one human; a human-side team may include bots only of the models the host ticked under "Allow
//   mafia humans to partner with:" (mafiaPartners, none ticked by default, so then the Mafia are all humans or all
//   bots). The human side is drawn with whatever chance keeps each human's chance of being Mafia at Mafia count ÷
//   players (with nothing ticked that's humans ÷ players), and only if humans plus ticked bots can fill every Mafia
//   slot. On the human side one random human is Mafia and the other slots go to random other humans or ticked bots.
//   The bot side is all bots. The side drawn is noted in the admin-only log.
//   Fake claims: in FAKE_CLAIM_CHANCE of games with a Mafia bot, one Mafia bot is privately given a plan to claim
//   Sheriff or Doctor (random) when it helps, with made-up results; its Mafia teammates are told so they can back it
//   up. Human Mafia never get a plan. The plan is noted in the admin-only log (🎭).
// - Pronouns (room setting, on by default): each human picks he/him, she/her, they/them or prefer-not-to-say in the
//   lobby; bots get one at random (never from their name). Shown next to names, used in death/vote-out messages
//   ("She was ..."; "They were ..." when none), and given to bots so they refer to players correctly.
// - After a game, the admin can start a new round with the same players (newRound): same code, everyone keeps
//   their id, name, pronouns and (bots) model, persona and notes (each note keeps its round, see prompts.js
//   noteLabel); roles are dealt again. Earlier rounds' public chat stays
//   in the log (for players and bots) with a roles summary; their Mafia chat and private results are dropped.
//   The admin may add seats; new seats get new bots, dealt to the companies with the fewest bots.
// - Nothing in a player's view separates humans from bots: every player id has the same format, every speaking
//   turn has the same deadline, and bots answer at human speed (thinking + typing time, never after the deadline;
//   a bot whose model is too slow stays quiet, just like a human who runs out of time). Like a human pressing Pass,
//   a bot may choose to stay quiet in day discussion (an empty "say"); it then waits a human-ish 2-8s first, and the
//   log line is the same "X stays quiet." a human's pass gets. Whatever a bot posts in a speaking turn (day chat,
//   Mafia chat, a pass, or "stays quiet" after a failed model) appears no sooner than 8s into the turn
//   (BOT_MIN_POST_MS, randomly 8-10s so short replies don't all land on exactly 8.0s).
// - Day-vote time (voteSeconds): every bot votes at once but their requests take turns at their provider's queue, so
//   a vote can need more than the host's vote minimum ("Seconds to vote", voteSec, default 60). At the start of each
//   round the vote time is set as if every seat were a bot: the bots seated plus a stand-in model for each human seat,
//   dealt the same way as bots (fillAndStart deals models for all seats not kept from an earlier round; the bots take
//   the first ones). So the vote time comes out the same however many seats are human, and the deadline can't hint at
//   how many bots there are. From that lineup: typical reply times (replyMs in models.js) plus the bridge's 1.5s pause
//   between requests, summed per provider queue, x1.2 plus 10s, rounded up to the next 30s, never below voteSec and at
//   most 300s. It stays fixed for the round (day votes and re-votes) and doesn't shrink when players die. Every human
//   gets the same vote deadline. Bots' vote requests join the queue fastest model first (by replyMs), so a slow or
//   stuck model can only cost its own vote, not the votes queued behind it. Night choices use the separate night time (actSec, default 90). Host-only log (⏱️).
// - Bots' vote grace (VOTE_BOT_GRACE_MS): bots get 8s more than humans to vote. ai.js won't send a request with less
//   than 8s left in its turn, so this lets a bot at the back of the bridge queue still start right up to the humans'
//   deadline. A vote that runs to the humans' deadline (someone, human or bot, still hadn't voted) always shows its
//   result exactly 8s after that deadline, whether or not anyone was still voting, so the wait can't tell players a
//   bot was late. Players who voted or ran out of time see "Waiting for other players…" meanwhile. A vote where
//   everyone votes before the deadline still ends as soon as the last vote is in.
// - Head start (speakInOrder): when a bot's reply is ready but still held back for that pacing, the next speaker, if a
//   bot, starts thinking right away, with the held reply already in its log. Players still see the first bot typing
//   until it posts; the next bot's turn then starts as usual, with its own full time and 8-10s floor. A bot only
//   learns a message early that is about to be shown to everyone who may see it (same chat, same visibility).
// - Loop: Night -> Day discussion -> Vote, until one side wins.
//   Night: if 2+ Mafia are alive they talk in a private Mafia chat (one message each, in seat order); a Mafia bot's
//   chat reply also names its kill vote. Then the remaining kill votes (humans, a lone Mafia, or a bot without a
//   usable pick) are taken, the Doctor protects someone (not the same person two nights running: a human Doctor sees
//   last night's pick greyed out in place, see choiceOptions) and the Sheriff investigates someone (never the same
//   player twice in a game: a human Sheriff sees those players greyed out with their result; with nobody new left,
//   they skip and are told so).
//   A HUMAN Doctor/Sheriff already gets their choice at nightfall, during the Mafia chat; bot
//   ones only after it (the bridge does one request at a time, so their requests would delay the chat).
//   Mafia kill vote: each member votes for a target, "no kill", or (with 2+ Mafia alive and extra rounds left)
//   "talk more" (a timeout counts as "no kill"). Human Mafia members always get "talk more" then; bot members only
//   while the living Mafia has more bots than humans (an all-bot team, or bots outnumbering the humans), so on a
//   team led by humans the bots can't stall the vote. Most votes wins. "Talk more" wins any tie it's part of: the team
//   gets another chat round and votes again, nothing is decided yet. Otherwise "no kill" wins any tie it's part of
//   (nobody dies). A tie between targets also means another chat round and vote. Talk-more and tie rounds share a
//   limit of 3 extra rounds (MAFIA_TIE_ROUNDS); in the last one "talk more" isn't offered, and targets still tied
//   then are decided at random. The Mafia see the vote count after each round. Bots make night choices without the vote's
//   fake "deciding" pause, and every night lasts at least a random 20-35s (at most half the night time), so an
//   all-bot night isn't noticeably shorter than one with a human in a night role.
//   Vigilante: one shot per game, from Night 2 on. Each night until it's used they choose a player to shoot or "hold
//   fire"; a timeout or a failed bot holds fire (never a random shot). Asked at the same point as the Doctor and
//   Sheriff (see `early`). The Doctor's protection also blocks the shot, and the shot is spent either way. The Mafia
//   kill and the shot resolve together: up to two deaths, announced in random order with the same "killed in the
//   night" line, so nobody can tell which was the shot. The Vigilante privately learns whether their target died.
//   A human Doctor sees last night's pick greyed out in place (choiceOptions). If a Doctor or Sheriff
//   (human or bot) doesn't choose in time (or the host skips), the game picks at random for them and their private
//   result says so. A Mafia member who doesn't choose in time has no kill vote that night (no random kill); if no
//   kill vote comes in at all, nobody dies.
//   Day: the night's death is announced with the dead player's role, then `discussionRounds` rounds where each
//   living player speaks once, in seat order. Then everyone votes at the same time; votes are shown together.
//   A player is eliminated only if they have strictly the most votes AND more votes than "skip". Their role is revealed.
//   Tie between players (with more votes than "skip"): phase 'tiebreak'. Everyone else gets one speaking turn, in
//   seat order, to question the tied players; then each tied player gets a last word; then phase 'revote': everyone
//   votes again between only the tied players (or skip), same rule. Still tied: nobody is eliminated that day.
//   Town wins when no Mafia are alive; Mafia win when living Mafia >= living non-Mafia.
// - Humans have a time limit for each action; running out counts as passing / not voting. Bots get the same limit:
//   the turn moves on without them, a bridge request not yet sent is dropped, and one already sent finishes in
//   the background (so the bridge's one-at-a-time queue doesn't back up) and its late answer is ignored. Votes and night actions are asked of all bots at once, but the
//   CirclesAI bridge answers one at a time, so the night time (default 90s) and the day-vote time (voteSeconds)
//   have to cover them queuing.
// - Each room records per-model timing (bridge time per sent call, errors, late answers, calls skipped because the
//   turn ran out in the queue) across all its rounds. Host-only: shown on the admin page with spoilers or after a game.
// - When a round ends with a winner, its result and full transcript go to the leaderboard/archive (stats.js);
//   mock games never count. Then each bot gets a host-only debrief question (one call each): its reaction to the
//   reveal (not asked of a bot killed on Night 1), and for every other player a human-or-bot guess with a reason.
//   Shown on the host page and added to the
//   archive; never shown to players and never fed back into the bot's notes or log.
// - Each night's length (Mafia chat part, night-actions part, total incl. the minimum-night wait, and the time
//   before that wait) is recorded for the host page (nightStats).
// - Pause: the host can pause a running game (Pause / Resume). With the room's debug setting (debugPause, off by
//   default), 3 bot requests failing in a row (errors, timeouts, "not sent", or answered after their turn; any reply
//   in time resets the count) pause it automatically, with the reason in the admin-only log and view. A pause takes
//   hold between turns (pausePoint): the turn in progress finishes, nothing
//   is cut short, and at night it waits for the day. Players see only a public "the game is paused" line and a
//   paused flag, never the reason. Resume clears the failure count.
// - Each room caps its model calls (maxCalls, default 250) to protect the CirclesAI monthly cap. Past the cap,
//   bots stay quiet / skip / get the timeout night picks above, and the admin log says so.
// - Server is authoritative. Each socket only ever receives viewFor(itself): its own role, Mafia teammates if
//   Mafia, its own private results, and roles of dead players. Roles are all shown at game over.
//   Who is a bot, bot models and bot notes are admin-only, always. The admin sees everything (the admin page
//   hides spoilers behind a toggle so the screen can be shown to an audience).
// - If the Durable Object restarts mid-game (e.g. a redeploy), the running loop is lost. The game is then marked
//   `interrupted` and the admin can only end it.

import { MODELS, ALWAYS_SEATED, modelByKey } from './models.js';
import { chat, extractJson, mockReply, isMock, Limiter, modelAvailable, providerOf, providerConcurrency } from './ai.js';
import { buildMessages, humanize, PERSONAS, PRONOUNS, ROLE_NAMES, subjectWas } from './prompts.js';
import { gameResult, gameTranscript } from './stats.js';

const NAMES = ['Rosa', 'Viktor', 'Mei', 'Theo', 'Anika', 'Jonah', 'Priya', 'Felix', 'Lena', 'Omar',
  'Iris', 'Mateo', 'Hana', 'Silas', 'Nadia', 'Kai', 'Ruth', 'Elio', 'Zara', 'Bruno'];

const ENDED = 'GAME_ENDED';
const RETRY_MIN_MS = 25_000; // a bot only retries a failed/bad reply if at least this much of its turn is left
const BOT_MIN_POST_MS = 8_000; // a bot's chat message or pass appears no sooner than 8-10s into its turn

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
// "A", "A and B", "A, B and C".
const listNames = (names) => (names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0] || '');
// Non-player options: "skip" in day votes, "no kill" and "talk more" in the Mafia kill vote. MAFIA_TIE_ROUNDS: extra
// Mafia chat + vote rounds (from "talk more" winning or targets tying), before a tie is decided at random.
const SKIP = { id: 'skip', name: 'skip' };
const NOKILL = { id: 'nokill', name: 'no kill' };
const TALKMORE = { id: 'talkmore', name: 'talk more' };
const HOLD = { id: 'hold', name: 'hold fire' }; // the Vigilante keeps their shot tonight
const MAFIA_TIE_ROUNDS = 3;
// Day-vote time (voteSeconds): enough for every bot's vote to get through its provider's queue.
const VOTE_PACE_MS = 1500; // the bridge's min_request_interval between requests on one account
const VOTE_MARGIN = 1.2; // reply times vary, so a sum of typical times runs short
const VOTE_SLACK_MS = 10_000;
const VOTE_STEP_SEC = 30; // rounded up to a step, so the deadline says little about the exact lineup
const VOTE_MAX_SEC = 300;
const DEFAULT_REPLY_MS = 10_000; // a model with no replyMs
const VOTE_BOT_GRACE_MS = 8000; // bots' extra vote time past the humans' deadline (= ai.js MIN_START_MS)
const FAKE_CLAIM_CHANCE = 0.25; // share of games where one Mafia bot plans to fake-claim Sheriff or Doctor
const DEBUG_FAIL_STREAK = 3; // debug pause: this many failed bot requests in a row pause the game
const rand =(lo, hi) => lo + Math.random() * (hi - lo);
const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
// The promise's value, or undefined if it isn't settled within `ms` (or rejects).
function within(promise, ms) {
  return Promise.race([promise.catch(() => undefined), sleep(ms).then(() => undefined)]);
}
// Picks `count` model keys for new bots from the ticked `keys`. Each pick goes to a company with the fewest bots so
// far (counting `existing` bots, e.g. ones kept from the last round), random among ties; within that company, to its
// least-used model, random among ties. While any ticked model is unused, only companies that still have an unused
// model are candidates, so no model gets a second bot before every ticked model has one (a company with one ticked
// model, e.g. Alibaba with only Qwen 3.5 Plus, then stops at one bot). So every ticked company gets a bot before any
// gets a second, and any prefix of the result keeps that spread (a human can take a seat while bots are still
// joining). `existingCompanies` counts
// extra seats per company that aren't bots, e.g. an AI agent playing a human seat that declared its company.
// Seconds for a day vote this round, from one model key per seat: the bots' models plus a stand-in for each human
// seat (see the header). With MOCK_AI the fake bots take MOCK_LATENCY_MS each (0 = instant, so the vote minimum
// stands). Returns { sec, queueSec }.
export function voteSeconds(modelKeys, settings, env = {}) {
  const mock = isMock(env);
  const perQueue = new Map();
  for (const k of modelKeys) {
    const m = modelByKey(k);
    const each = mock ? Number(env.MOCK_LATENCY_MS) || 0 : (m?.replyMs ?? DEFAULT_REPLY_MS) + VOTE_PACE_MS;
    const q = providerOf(m);
    perQueue.set(q, (perQueue.get(q) || 0) + each);
  }
  let queueMs = 0;
  for (const [q, total] of perQueue) queueMs = Math.max(queueMs, total / providerConcurrency(env, q));
  const needSec = queueMs ? (queueMs * VOTE_MARGIN + VOTE_SLACK_MS) / 1000 : 0;
  const sec = Math.min(VOTE_MAX_SEC, Math.max(settings.voteSec, Math.ceil(needSec / VOTE_STEP_SEC) * VOTE_STEP_SEC));
  return { sec, queueSec: Math.round(queueMs / 1000) };
}

// The Mafia for a round when humans may be Mafia (see the header): { ids, humanSide }. `partners` are the model
// keys whose bots may join a human on the Mafia team.
export function pickMafia(players, count, partners = []) {
  const humans = players.filter((p) => p.kind === 'human');
  const bots = players.filter((p) => p.kind === 'ai');
  const allowed = bots.filter((p) => partners.includes(p.modelKey));
  const H = humans.length, rest = H - 1 + allowed.length;
  let humanSide = false;
  if (H >= 1 && H + allowed.length >= count) {
    // A given human's chance of being Mafia once the human side is drawn: picked first, or for one of the other slots.
    const perHuman = 1 / H + (count > 1 && rest > 0 ? ((H - 1) / H) * ((count - 1) / rest) : 0);
    humanSide = Math.random() < Math.min(1, count / players.length / perHuman);
  }
  if (humanSide) {
    const first = pick(humans);
    const others = shuffle([...humans.filter((p) => p !== first), ...allowed]).slice(0, count - 1);
    return { humanSide, ids: [first, ...others].map((p) => p.id) };
  }
  return { humanSide, ids: shuffle(bots.length >= count ? bots : players).slice(0, count).map((p) => p.id) };
}

export function dealModels(keys, count, existing = [], existingCompanies = []) {
  const companyOf = (k) => modelByKey(k)?.company || k;
  const ticked = [...new Set(keys)];
  if (!ticked.length) return [];
  const perCompany = new Map(ticked.map((k) => [companyOf(k), 0]));
  const perModel = new Map(ticked.map((k) => [k, 0]));
  for (const k of existing) {
    if (perCompany.has(companyOf(k))) perCompany.set(companyOf(k), perCompany.get(companyOf(k)) + 1);
    if (perModel.has(k)) perModel.set(k, perModel.get(k) + 1);
  }
  for (const c of existingCompanies) if (perCompany.has(c)) perCompany.set(c, perCompany.get(c) + 1);
  const out = [];
  while (out.length < count) {
    const open = [...perCompany.keys()].filter((x) => ticked.some((k) => companyOf(k) === x && perModel.get(k) === 0));
    const pool = open.length ? open : [...perCompany.keys()];
    const minC = Math.min(...pool.map((x) => perCompany.get(x)));
    const c = pick(pool.filter((x) => perCompany.get(x) === minC));
    const models = ticked.filter((k) => companyOf(k) === c);
    const minM = Math.min(...models.map((k) => perModel.get(k)));
    const k = pick(models.filter((x) => perModel.get(x) === minM));
    out.push(k);
    perCompany.set(c, minC + 1);
    perModel.set(k, minM + 1);
  }
  return out;
}

// Bots get pronouns at random (including "prefer not to say"), never from their character name, so pronouns
// can't tell bots from humans.
function randomBotPronouns() {
  const r = Math.random();
  return r < 0.35 ? 'he' : r < 0.7 ? 'she' : r < 0.85 ? 'they' : null;
}

// Same id format for humans and bots, so ids can't give bots away.
const newPlayerId = () => 'p' + randomToken().slice(0, 8);
const clampInt = (v, lo, hi, d) => {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
};
function randomToken() {
  const b = new Uint8Array(18);
  crypto.getRandomValues(b);
  return btoa(String.fromCharCode(...b)).replace(/[^a-zA-Z0-9]/g, '');
}
function safeEqual(a, b) {
  a = String(a ?? ''); b = String(b ?? '');
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0 && a.length > 0;
}

// `override` (1-3, from the room's "Mafia count" setting) replaces the automatic count, leaving room for a
// Doctor, a Sheriff and at least one Villager. `vigilante` (room setting): at 8+ players one Villager becomes the
// Vigilante, if a Villager is still left after that (a blind shot in a smaller game decides too much by luck).
export function roleCounts(n, override, vigilante = false) {
  // 1 Mafia at 6-7 players: with 2, one night kill plus one wrong vote ended the game on Day 1.
  const auto = n >= 10 ? 3 : n >= 8 ? 2 : 1;
  const mafia = [1, 2, 3].includes(+override) ? Math.min(+override, n - 3) : auto;
  const vig = vigilante && n >= 8 && n - mafia - 2 >= 2 ? 1 : 0;
  return { mafia, doctor: 1, sheriff: 1, vigilante: vig, villager: n - mafia - 2 - vig };
}

function cleanSettings(s = {}, env = {}) {
  const usable = MODELS.filter((m) => modelAvailable(env, m)); // e.g. no Near AI models until it's configured
  const valid = new Set(usable.map((m) => m.key));
  let models = Array.isArray(s.models) ? s.models.filter((k) => valid.has(k)) : [];
  if (!models.length) models = usable.filter((m) => m.enabledByDefault).map((m) => m.key);
  return {
    seats: clampInt(s.seats, 6, 10, 6),
    models,
    humansAlwaysTown: !!s.humansAlwaysTown,
    pronouns: s.pronouns !== false,
    vigilante: !!s.vigilante,
    debugPause: !!s.debugPause,
    mafiaCount: [1, 2, 3].includes(+s.mafiaCount) ? +s.mafiaCount : 'auto',
    mafiaPartners: Array.isArray(s.mafiaPartners) ? [...new Set(s.mafiaPartners.filter((k) => valid.has(k)))] : [],
    discussionRounds: clampInt(s.discussionRounds, 1, 3, 2),
    speakSec: clampInt(s.speakSec, 5, 300, 75),
    voteSec: clampInt(s.voteSec, 5, 300, 60),
    actSec: clampInt(s.actSec, 5, 300, 90),
    maxCalls: clampInt(s.maxCalls, 10, 2000, 250),
  };
}

export class GameRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sockets = new Map(); // ws -> { type: 'new' | 'player' | 'admin', playerId? }
    this.resolvers = new Map(); // playerId -> finish(value) for the human action we're waiting on
    this.limiters = {}; // one queue per provider (see limiterFor)
    this.game = null;
    this.ready = ctx.blockConcurrencyWhile(async () => {
      this.game = (await ctx.storage.get('game')) || null;
      if (this.game && ['night', 'day', 'vote', 'tiebreak', 'revote'].includes(this.game.phase)) {
        // We were restarted mid-game; the loop that was running is gone.
        this.game.interrupted = true;
        this.game.pending = {};
        this.game.turn = null;
      }
      if (this.game && this.game.phase === 'lobby') this.game.filling = false; // a fill in progress was lost too
    });
  }

  // ---------- HTTP / WebSocket entry ----------

  async fetch(request) {
    await this.ready;
    const url = new URL(request.url);

    // Leaderboard backfill (admin route in worker.js): this room's finished result, unless it was a mock game.
    if (url.pathname === '/result') {
      if (this.game?.mock) return new Response('mock game, not counted', { status: 409 });
      const rec = gameResult(this.game);
      return rec ? Response.json({ ...rec, transcript: gameTranscript(this.game) }) : new Response('no finished game with a winner', { status: 404 });
    }

    if (url.pathname === '/init' && request.method === 'POST') {
      if (this.game) return new Response('exists', { status: 409 });
      const { code, settings } = await request.json();
      this.game = this.newGame(code, cleanSettings(settings, this.env));
      await this.save();
      return Response.json({ ok: true });
    }

    if (request.headers.get('Upgrade') === 'websocket') {
      if (!this.game) return new Response('No such room', { status: 404 });
      const [client, server] = Object.values(new WebSocketPair());
      server.accept();
      this.sockets.set(server, { type: 'new' });
      server.addEventListener('message', (e) => {
        this.onMessage(server, e.data).catch((err) => this.send(server, { type: 'error', message: String(err.message || err) }));
      });
      const drop = () => { this.sockets.delete(server); this.broadcast(); };
      server.addEventListener('close', drop);
      server.addEventListener('error', drop);
      return new Response(null, { status: 101, webSocket: client });
    }

    return new Response('Not found', { status: 404 });
  }

  newGame(code, settings) {
    return {
      code, settings, createdAt: Date.now(),
      phase: 'lobby', day: 0,
      players: [], // humans are added as they join; bots when the admin presses Start
      filling: false, // true while bots are joining the lobby
      roleCounts: null,
      log: [], logSeq: 0,
      pending: {}, // playerId -> { kind, options: [ids], deadline }
      turn: null, // { playerId, kind, deadline } - whose speaking turn it is
      doctorLast: null,
      sheriffChecked: [], // players the Sheriff has investigated this game (can't be checked again)
      vigShot: false, // the Vigilante has used their one shot
      botFailStreak: 0, // bot requests that failed in a row (debug pause)
      paused: null, // { reason, at, shown } while the game is paused (debug pause or the host's Pause button)
      winner: null,
      aiCalls: 0, aiErrors: 0, callCapHit: false,
      interrupted: false,
    };
  }

  async onMessage(ws, raw) {
    const msg = JSON.parse(raw);
    const info = this.sockets.get(ws);
    const g = this.game;

    if (msg.type === 'join') {
      let p = msg.token && g.players.find((x) => x.kind === 'human' && safeEqual(x.token, msg.token));
      if (!p) {
        if (g.phase !== 'lobby') return this.send(ws, { type: 'error', code: 'started', message: 'This game has already started.' });
        if (g.players.length >= g.settings.seats) return this.send(ws, { type: 'error', code: 'full', message: 'This room is full.' });
        p = { id: newPlayerId(), token: randomToken(), kind: 'human', name: null, role: null, alive: true, notes: [], pronouns: null };
        g.players.push(p);
      }
      // Hidden flag, not in any UI: an AI agent playing a human seat (e.g. a Claude Code subagent via
      // test/agent-player.mjs) can declare its company. Then the dealer counts it as that company's seat and the
      // leaderboard gives it its own row. Admin-only; never sent to players. It still counts as a human otherwise.
      if (typeof msg.agent === 'string') {
        const company = [...new Set(MODELS.map((m) => m.company))].find((c) => c.toLowerCase() === msg.agent.toLowerCase());
        if (company) {
          p.agentCompany = company;
          p.agentLabel = typeof msg.agentLabel === 'string' && msg.agentLabel.trim() ? msg.agentLabel.trim().slice(0, 40) : `AI agent (${company})`;
        }
      }
      await this.save();
      info.type = 'player';
      info.playerId = p.id;
      this.send(ws, { type: 'joined', token: p.token, code: g.code });
      return this.broadcast();
    }

    if (msg.type === 'admin') {
      if (!safeEqual(msg.key, this.env.ADMIN_PASSWORD)) return this.send(ws, { type: 'error', code: 'auth', message: 'Wrong admin password.' });
      info.type = 'admin';
      return this.broadcast();
    }

    if (info.type === 'player' && msg.type === 'pronouns') {
      // Chosen in the lobby only; null = prefer not to say.
      const me = this.byId(info.playerId);
      if (!me || g.phase !== 'lobby' || !g.settings.pronouns) return;
      me.pronouns = msg.value in PRONOUNS ? msg.value : null;
      return this.sync();
    }
    if (info.type === 'player') return this.onPlayerMessage(info.playerId, msg);
    if (info.type === 'admin') return this.onAdminMessage(msg);
  }

  onPlayerMessage(pid, msg) {
    const pend = this.game.pending[pid];
    const finish = this.resolvers.get(pid);
    if (!pend || !finish) return;
    if (msg.type === 'pass') return finish(null);
    if (msg.type === 'say' && (pend.kind === 'speak' || pend.kind === 'mafia_chat')) {
      const text = String(msg.text || '').replace(/\s+/g, ' ').trim().slice(0, 300);
      return finish(text || null);
    }
    if (msg.type === 'act' && pend.options && pend.options.includes(msg.target)) return finish(msg.target);
  }

  async onAdminMessage(msg) {
    const g = this.game;
    if (msg.type === 'start') {
      if (g.phase !== 'lobby' || g.filling) return;
      // Without humans only when the host asked for a bots-only game (a separate two-tap button on the host page).
      if (!g.players.some((p) => p.kind === 'human') && !msg.botsOnly) return;
      this.fillAndStart(); // not awaited: bots join over a few seconds
    } else if (msg.type === 'skip') {
      for (const finish of [...this.resolvers.values()]) finish(null);
    } else if (msg.type === 'pause') {
      if (g.paused || ['lobby', 'over'].includes(g.phase)) return;
      g.paused = { reason: 'Paused by the host', at: Date.now(), shown: false };
      this.addLog({ kind: 'sys', vis: 'admin', text: '⏸️ Pause requested. The game holds at the next turn until you press Resume.' });
      await this.sync();
    } else if (msg.type === 'resume') {
      if (!g.paused) return;
      const shown = g.paused.shown;
      g.paused = null;
      g.botFailStreak = 0;
      this.addLog({ kind: 'sys', vis: 'admin', text: '▶️ Resumed.' });
      if (shown) this.addLog({ kind: 'sys', text: '▶️ The game continues.' });
      await this.sync();
    } else if (msg.type === 'end') {
      await this.endGame('Game ended by the host.');
    } else if (msg.type === 'newRound') {
      if (g.phase !== 'over') return;
      await this.newRound(msg.seats);
    }
  }

  // ---------- state sync ----------

  async save() {
    await this.ctx.storage.put('game', this.game);
  }

  async sync() {
    await this.save();
    this.broadcast();
  }

  send(ws, obj) {
    try { ws.send(JSON.stringify(obj)); } catch { /* socket gone */ }
  }

  broadcast() {
    for (const [ws, info] of this.sockets) {
      if (info.type === 'new') continue;
      this.send(ws, { type: 'state', view: this.viewFor(info) });
    }
  }

  connectedIds() {
    const s = new Set();
    for (const info of this.sockets.values()) if (info.type === 'player') s.add(info.playerId);
    return s;
  }

  byId(id) {
    return this.game.players.find((p) => p.id === id);
  }

  alive() {
    return this.game.players.filter((p) => p.alive);
  }

  // A log entry as addLog would store it, without adding it (for a bot's prompt ahead of posting; see speakInOrder).
  draftLog(entry) {
    const g = this.game;
    return { round: g.round || 1, day: g.day, phase: g.phase, vis: 'all', ...entry };
  }

  addLog(entry) {
    const g = this.game;
    g.log.push({ id: ++g.logSeq, ...this.draftLog(entry) });
  }

  // Can this player see this log entry?
  canSee(p, e) {
    return e.vis === 'all' || (e.vis === 'mafia' && p.role === 'mafia') || e.vis === p.id;
  }

  viewFor(info) {
    const g = this.game;
    const admin = info.type === 'admin';
    const me = info.type === 'player' ? this.byId(info.playerId) : null;
    const over = g.phase === 'over';
    const iAmMafia = me?.role === 'mafia';
    const connected = this.connectedIds();
    const started = g.phase !== 'lobby';

    const players = (started || admin ? g.players : []).filter((p) => p.name || admin).map((p) => {
      const showRole = admin || over || !p.alive || p.id === me?.id || (iAmMafia && p.role === 'mafia');
      const out = {
        id: p.id,
        name: p.name || '(joined)',
        alive: p.alive,
        you: p.id === me?.id,
        role: showRole ? p.role : null,
        // Every player has this key (bots too), so its presence can't single anyone out.
        pronouns: g.settings.pronouns ? PRONOUNS[p.pronouns]?.label || null : null,
      };
      // Who is a bot is for the admin only. Players never get these fields, not even about themselves.
      if (admin) {
        out.kind = p.kind;
        out.model = p.kind === 'ai' ? modelByKey(p.modelKey)?.label || p.modelKey : null;
        out.agent = p.agentCompany ? p.agentLabel : null;
        out.connected = p.kind === 'human' ? connected.has(p.id) : undefined;
      }
      return out;
    });

    const log = g.log.filter((e) => admin ? true : me && this.canSee(me, e) && e.vis !== 'admin');

    let turn = null;
    if (g.turn && (g.turn.kind === 'speak' || admin || (g.turn.kind === 'mafia_chat' && iAmMafia))) turn = g.turn;

    let you = null;
    if (me) {
      const pend = g.pending[me.id];
      you = {
        id: me.id,
        name: me.name,
        role: me.role,
        alive: me.alive,
        pronouns: me.pronouns ?? null, // key (he/she/they) for the lobby picker
        pending: pend ? {
          kind: pend.kind,
          deadline: pend.deadline,
          options: this.choiceOptions(pend, me),
        } : null,
      };
    }

    const view = {
      code: g.code,
      phase: g.phase,
      day: g.day,
      interrupted: g.interrupted,
      paused: !!g.paused?.shown, // players only learn that the game is on hold, never why
      winner: g.winner,
      settings: { seats: g.settings.seats, discussionRounds: g.settings.discussionRounds, pronouns: g.settings.pronouns },
      roleCounts: g.roleCounts,
      // Lobby head count includes bots that have joined; it never says which are which.
      lobby: { joined: g.players.length, seats: g.settings.seats, starting: !!g.filling },
      players, log, turn, you,
      now: Date.now(),
    };
    if (admin) {
      view.notes = g.players.filter((p) => p.kind === 'ai').map((p) => ({ playerId: p.id, name: p.name, notes: p.notes }));
      view.admin = {
        aiCalls: g.aiCalls, aiErrors: g.aiErrors, callCapHit: g.callCapHit,
        maxCalls: g.settings.maxCalls, mock: isMock(this.env),
        humansJoined: g.players.filter((p) => p.kind === 'human').length,
        timing: timingSummary(g.timing),
        nightStats: g.nightStats || [],
        debrief: g.debrief || null, // { playerId: { status, reaction, guesses: [{ id, guess, why }] } }
        pause: g.paused || null, // { reason, at, shown }: why and since when the game is paused
        botFailStreak: g.botFailStreak || 0,
        round: g.round || 1,
        filling: !!g.filling,
        settings: g.settings,
        pending: Object.fromEntries(Object.entries(g.pending).map(([id, p]) => [this.byId(id)?.name || id, p.kind])),
      };
    }
    return view;
  }

  // ---------- game setup ----------

  // Bots join the lobby one by one, like people arriving, then the game starts.
  async fillAndStart() {
    const g = this.game;
    g.filling = true;
    await this.sync();
    const kept = g.players.filter((p) => p.kind === 'ai'); // bots kept from an earlier round
    const keptKeys = kept.map((p) => p.modelKey);
    const need = Math.max(0, g.settings.seats - g.players.length);
    const ticked = g.settings.models.filter((k) => modelAvailable(this.env, modelByKey(k)));
    // Sometimes-guests (`chance` in models.js): rolled once per game; a hit adds exactly one bot of that model.
    let regular = ticked.filter((k) => modelByKey(k)?.chance == null);
    const guests = ticked.filter((k) => modelByKey(k)?.chance != null && !keptKeys.includes(k));
    if (!regular.length) regular = ticked; // only guests ticked: deal them like normal models
    const forced = regular === ticked ? [] : guests.filter((k) => Math.random() < modelByKey(k).chance);
    if (guests.length && regular !== ticked) {
      this.addLog({ kind: 'sys', vis: 'admin', text: `🎲 ${guests.map((k) => `${modelByKey(k).label} ${forced.includes(k) ? 'joins' : 'sits out'} (${Math.round(modelByKey(k).chance * 100)}% chance)`).join(', ')}.` });
    }
    const agentCompanies = g.players.filter((p) => p.kind === 'human' && p.agentCompany).map((p) => p.agentCompany);
    // Models are dealt for every seat not kept from an earlier round, as if no human had joined: the bots take the
    // first ones and the rest stand in for the human seats when the vote time is set (voteSeconds), so it doesn't
    // depend on how many seats are human.
    const allSeats = Math.max(0, g.settings.seats - kept.length);
    // Always-seated groups (ALWAYS_SEATED in models.js): one random ticked model from each, unless a kept bot has one.
    const seated = allSeats ? ALWAYS_SEATED.map((grp) => grp.filter((k) => regular.includes(k)))
      .filter((grp) => grp.length && !grp.some((k) => keptKeys.includes(k))).map((grp) => pick(grp)) : [];
    const fixed = [...forced, ...seated];
    const lineup = [...fixed, ...dealModels(regular, Math.max(0, allSeats - fixed.length), [...keptKeys, ...seated], agentCompanies)].slice(0, allSeats);
    const models = lineup.slice(0, need);
    const shown = seated.filter((k) => models.includes(k));
    if (shown.length) this.addLog({ kind: 'sys', vis: 'admin', text: `📌 Always seated: ${shown.map((k) => modelByKey(k).label).join(', ')}.` });
    const usedPersonas = new Set(kept.map((p) => p.persona));
    const personas = [...shuffle(PERSONAS.map((_, i) => i).filter((i) => !usedPersonas.has(i))), ...shuffle(PERSONAS.map((_, i) => i))];
    let n = 0;
    while (g.players.length < g.settings.seats) {
      await sleep(rand(500, 1800));
      if (g.phase !== 'lobby') return; // ended by the admin meanwhile
      if (g.players.length >= g.settings.seats) break; // a human took the last seat
      g.players.push({ id: newPlayerId(), kind: 'ai', modelKey: models[n % models.length], persona: personas[n % personas.length], name: null, role: null, alive: true, notes: [], pronouns: g.settings.pronouns ? randomBotPronouns() : null });
      n++;
      await this.sync();
    }
    await sleep(rand(600, 1200));
    if (g.phase !== 'lobby') return;
    g.filling = false;
    // Every seat gets a model for the vote time: the bots' own, and the unused rest of the deal for the human seats.
    const standIns = lineup.slice(n, n + Math.max(0, g.settings.seats - g.players.filter((p) => p.kind === 'ai').length));
    this.startGame([...g.players.filter((p) => p.kind === 'ai').map((p) => p.modelKey), ...standIns]);
  }

  startGame(voteLineup = []) {
    const g = this.game;
    const s = g.settings;
    g.players = shuffle(g.players); // seat order
    // New players get a random unused name; players kept from an earlier round keep theirs.
    const taken = new Set(g.players.map((p) => p.name).filter(Boolean));
    const free = shuffle(NAMES.filter((n) => !taken.has(n)));
    for (const p of g.players) if (!p.name) p.name = free.pop();

    const counts = roleCounts(g.players.length, s.mafiaCount, s.vigilante);
    g.roleCounts = counts;
    const bots = g.players.filter((p) => p.kind === 'ai');
    let mafia;
    if (s.humansAlwaysTown) {
      mafia = new Set(shuffle(bots.length >= counts.mafia ? bots : g.players).slice(0, counts.mafia).map((p) => p.id));
    } else {
      // Human side (maybe with bots of the ticked partner models) or bot side; see pickMafia.
      const r = pickMafia(g.players, counts.mafia, s.mafiaPartners || []);
      mafia = new Set(r.ids);
      const partnerBots = r.humanSide ? bots.filter((p) => mafia.has(p.id)) : [];
      this.addLog({ kind: 'sys', vis: 'admin', text: `🎲 Mafia side this round: ${r.humanSide ? `humans${partnerBots.length ? ` with ${partnerBots.map((p) => modelByKey(p.modelKey)?.label).join(', ')}` : ''}` : 'bots'}.` });
    }
    const town = shuffle(g.players.filter((p) => !mafia.has(p.id)));
    for (const p of g.players) p.role = mafia.has(p.id) ? 'mafia' : 'villager';
    // Sheriff first, then Doctor, each the first town player (shuffled) whose model may hold it, so the pick stays
    // uniform among those allowed. If nobody is allowed (never in practice), the ban gives way.
    const canBe = (p, role) => !(p.kind === 'ai' && modelByKey(p.modelKey)?.noRoles?.includes(role));
    const sheriff = town.find((p) => canBe(p, 'sheriff')) || town[0];
    sheriff.role = 'sheriff';
    const doctor = town.find((p) => p !== sheriff && canBe(p, 'doctor')) || town.find((p) => p !== sheriff);
    doctor.role = 'doctor';
    if (counts.vigilante) {
      const free = town.filter((p) => p !== sheriff && p !== doctor);
      (free.find((p) => canBe(p, 'vigilante')) || free[0]).role = 'vigilante';
    }
    const mafiaBots = g.players.filter((p) => p.role === 'mafia' && p.kind === 'ai');
    g.fakeClaim = mafiaBots.length && Math.random() < FAKE_CLAIM_CHANCE ? { id: pick(mafiaBots).id, role: pick(['sheriff', 'doctor']) } : null;
    if (g.fakeClaim) this.addLog({ kind: 'sys', vis: 'admin', text: `🎭 ${this.byId(g.fakeClaim.id).name} (Mafia) plans to fake-claim ${ROLE_NAMES[g.fakeClaim.role]} this game.` });

    // Day-vote time for this round, fixed now from one model per seat, bot or stand-in (see voteSeconds).
    const vt = voteSeconds(voteLineup, s, this.env);
    g.voteSec = vt.sec;
    this.addLog({ kind: 'sys', vis: 'admin', text: `⏱️ Vote time this round: ${vt.sec}s (vote minimum ${s.voteSec}s; counting all ${voteLineup.length} seats as bots, their votes would take about ${vt.queueSec}s at the bridge, one at a time).` });

    g.day = 1;
    g.mock = isMock(this.env); // mock games never count on the leaderboard
    g.phase = 'night';
    this.addLog({ kind: 'sys', text: `The game begins. ${g.players.length} players: ${counts.mafia} Mafia, 1 Doctor, 1 Sheriff, ${counts.vigilante ? '1 Vigilante, ' : ''}${counts.villager} Villagers.` });
    this.runLoop(); // not awaited: runs for the life of the game
  }

  // Back to the lobby with the same code for another round with the same players. Everyone carries over with their
  // id, name, pronouns and (bots) model, persona and notes; humans who disconnected are dropped. Roles are dealt
  // again at Start. `seats` may grow (new seats get new bots at Start) but never below who's still here.
  // The public chat of earlier rounds stays in the log, plus a line with last round's roles; Mafia chat and
  // private results of earlier rounds are dropped, because roles change and they'd leak to the wrong people.
  async newRound(seats) {
    const old = this.game;
    const connected = this.connectedIds();
    const round = old.round || 1;
    const players = old.players
      .filter((p) => p.kind === 'ai' || connected.has(p.id))
      .map((p) => ({ ...p, role: null, alive: true }));
    const settings = { ...old.settings, seats: Math.max(players.length, clampInt(seats, 6, 10, old.settings.seats)) };
    const fresh = this.newGame(old.code, settings);
    fresh.round = round + 1;
    fresh.players = players;
    fresh.timing = old.timing; // timing stats cover every round played in this room
    fresh.nightStats = old.nightStats;
    // Speaker names are copied in, so lines from players who have since left still show who said them.
    fresh.log = old.log.filter((e) => e.vis === 'all').map((e) => ({
      ...e, round: e.round || round, ...(e.from && !e.name ? { name: old.players.find((p) => p.id === e.from)?.name } : {}),
    }));
    fresh.logSeq = old.logSeq;
    const dealt = old.players.filter((p) => p.role);
    if (dealt.length) {
      fresh.log.push({ id: ++fresh.logSeq, round, day: old.day, phase: 'over', vis: 'all', kind: 'sys',
        text: `Round ${round} roles: ${dealt.map((p) => `${p.name} ${ROLE_NAMES[p.role]}`).join(', ')}.` });
    }
    fresh.log.push({ id: ++fresh.logSeq, round: fresh.round, day: 0, phase: 'lobby', vis: 'all', kind: 'round',
      text: `🔁 Round ${fresh.round}: same players, new roles.` });
    this.resolvers.clear();
    this.game = fresh;
    await this.sync();
  }

  async endGame(reason) {
    const g = this.game;
    if (g.phase === 'over') return;
    g.phase = 'over';
    g.winner = g.winner || 'none';
    g.turn = null;
    this.addLog({ kind: 'sys', text: reason });
    for (const finish of [...this.resolvers.values()]) finish(null);
    await this.sync();
  }

  // Throws if the game was ended while we were awaiting something.
  check() {
    if (this.game.phase === 'over') throw new Error(ENDED);
  }

  // Debug pause: a bot request failed (error, timeout, not sent, or answered after its turn). With the room's
  // debugPause setting, DEBUG_FAIL_STREAK failures in a row (no successful reply in between) pause the game.
  botFailed(p, why) {
    const g = this.game;
    g.botFailStreak = (g.botFailStreak || 0) + 1;
    if (!g.settings.debugPause || g.paused || ['lobby', 'over'].includes(g.phase) || g.botFailStreak < DEBUG_FAIL_STREAK) return;
    g.paused = { reason: `${g.botFailStreak} bot requests failed in a row (last: ${p.name}, ${modelByKey(p.modelKey)?.label}: ${why})`, at: Date.now(), shown: false };
    this.addLog({ kind: 'sys', vis: 'admin', text: `⏸️ Debug pause: ${g.paused.reason}. The game holds at the next turn until you press Resume.` });
    this.sync();
  }

  // Called between turns: while the game is paused, wait here (the turn in progress always finishes first, so no
  // deadline is ever cut short). Not during a night (night choices run on their own timers alongside the Mafia chat),
  // so a pause asked for at night takes hold when the day's first turn would start. Players only see that the game
  // is paused, never why.
  async pausePoint() {
    const g = this.game;
    if (!g.paused || g.phase === 'night') return;
    if (!g.paused.shown) {
      g.paused.shown = true;
      this.addLog({ kind: 'sys', text: '⏸️ The game is paused for a moment.' });
      await this.sync();
    }
    while (this.game.paused) { await sleep(500); this.check(); }
  }

  checkWin() {
    const g = this.game;
    const alive = this.alive();
    const mafia = alive.filter((p) => p.role === 'mafia').length;
    const town = alive.length - mafia;
    if (mafia === 0) g.winner = 'town';
    else if (mafia >= town) g.winner = 'mafia';
    if (!g.winner) return false;
    g.phase = 'over';
    g.endedAt = Date.now();
    g.turn = null;
    this.addLog({ kind: 'sys', text: g.winner === 'town' ? '🎉 Town wins! Every Mafia member is gone.' : '🔪 Mafia wins! They now control the town.' });
    return true;
  }

  async runLoop() {
    try {
      await this.sync();
      for (;;) {
        await this.nightPhase();
        if (this.checkWin()) break;
        await this.dayPhase();
        if (this.checkWin()) break;
        this.game.day++;
      }
      await this.recordResult();
      this.debrief(this.game); // not awaited: it can take a few minutes on the one-at-a-time bridge
    } catch (e) {
      if (e.message !== ENDED) {
        this.addLog({ kind: 'sys', vis: 'admin', text: `Game loop crashed: ${e.stack || e.message}` });
        await this.endGame('The game stopped because of a server error.');
      }
    } finally {
      this.game.pending = {};
      this.game.turn = null;
      await this.sync();
    }
  }

  // One request queue per provider and room: CirclesAI requests never wait behind Near AI ones and vice versa.
  limiterFor(model) {
    const provider = providerOf(model);
    return (this.limiters[provider] ||= new Limiter(providerConcurrency(this.env, provider)));
  }

  // Sends a finished round's result to the leaderboard (src/stats.js). Mock games are not recorded.
  async recordResult() {
    const g = this.game;
    if (g.mock || isMock(this.env) || !this.env.STATS) return;
    const rec = gameResult(g);
    if (!rec) return;
    try {
      await this.env.STATS.get(this.env.STATS.idFromName('global')).fetch('https://stats/record', { method: 'POST', body: JSON.stringify({ ...rec, transcript: gameTranscript(g) }) });
    } catch (e) {
      this.addLog({ kind: 'sys', vis: 'admin', text: `Couldn't save the result to the leaderboard: ${e.message}` });
    }
  }

  // After a game with a winner, each bot is asked (host-only) for its reaction to the reveal and its guess, for every
  // other player, of human or bot. Answers go to the admin view and the archive only. They are never added to the
  // bot's notes or the game log, so a bot kept for the next round carries no "who's a bot" thinking into it.
  async debrief(g) {
    try {
      if (g.winner !== 'town' && g.winner !== 'mafia') return;
      const bots = g.players.filter((p) => p.kind === 'ai' && p.name);
      if (!bots.length) return;
      g.debrief = Object.fromEntries(bots.map((p) => [p.id, { status: 'waiting' }]));
      const live = () => this.game === g; // the host may start a new round meanwhile
      const roles = g.players.filter((p) => p.name).map((p) => `${p.name} (${ROLE_NAMES[p.role]})`).join(', ');
      const deadlineAt = Date.now() + 10 * 60_000;
      const jobs = bots.map(async (p) => {
        const others = g.players.filter((x) => x.name && x.id !== p.id);
        // A bot killed on Night 1 is only asked for its guesses, not a reaction.
        const firstNight = g.firstNightVictim === p.id;
        const value = await this.aiTurn(p, 'debrief', { winner: g.winner, roles, firstNight, optionNames: others.map((x) => x.name) }, (o) => {
          const reaction = !firstNight && typeof o.reaction === 'string' ? humanize(o.reaction, PERSONAS[p.persona]) : '';
          const guesses = [];
          for (const x of Array.isArray(o.guesses) ? o.guesses : []) {
            const t = others.find((y) => y.name.toLowerCase() === String(x?.name ?? '').trim().toLowerCase());
            const s = String(x?.guess ?? '').toLowerCase();
            const guess = s.includes('human') ? 'human' : /\b(bot|ai)\b/.test(s) ? 'bot' : null;
            if (t && guess && !guesses.some((y) => y.id === t.id)) guesses.push({ id: t.id, guess, why: String(x.why ?? '').slice(0, 200) });
          }
          return reaction || guesses.length ? { reaction, guesses } : undefined;
        }, deadlineAt);
        g.debrief[p.id] = { ...(value ? { status: 'done', ...value } : { status: 'failed' }), ...(firstNight ? { firstNight: true } : {}) };
        if (live()) await this.sync();
      });
      if (live()) await this.sync();
      await Promise.all(jobs);
      // Archive it with the game's transcript (real-bot games only; mock games aren't archived).
      if (!g.mock && !isMock(this.env) && this.env.STATS) {
        await this.env.STATS.get(this.env.STATS.idFromName('global')).fetch('https://stats/debrief', {
          method: 'POST', body: JSON.stringify({ id: `${g.code}-${g.round || 1}`, debrief: g.debrief }),
        });
      }
    } catch (e) {
      this.addLog({ kind: 'sys', vis: 'admin', text: `Bot debrief failed: ${e.message}` });
    }
  }

  // ---------- phases ----------

  async nightPhase() {
    const g = this.game;
    await this.pausePoint();
    g.phase = 'night';
    this.addLog({ kind: 'sys', text: `🌙 Night ${g.day} falls.` });
    await this.sync();
    const tNight = Date.now(); // host-only night timing (see nightStats)

    const alive = this.alive();
    const mafia = alive.filter((p) => p.role === 'mafia');
    const killOptions = alive.filter((p) => p.role !== 'mafia');

    const doctor = alive.find((p) => p.role === 'doctor');
    const sheriff = alive.find((p) => p.role === 'sheriff');
    let protectedId = null;
    let investigatedId = null;
    const protectOptions = alive.filter((p) => p.id !== g.doctorLast);
    // The Sheriff can't investigate the same player twice in a game (g.sheriffChecked). Once everyone left has been
    // checked there's nothing to choose, and they're told so.
    const checked = (g.sheriffChecked ||= []);
    const investigateOptions = sheriff ? alive.filter((p) => p.id !== sheriff.id && !checked.includes(p.id)) : [];
    if (sheriff && !investigateOptions.length) {
      this.addLog({ kind: 'private', vis: sheriff.id, text: "🔎 You've already investigated everyone still alive, so there's no one new to check tonight." });
    }
    // Vigilante: one shot per game, from Night 2 on (see the header).
    const vig = alive.find((p) => p.role === 'vigilante');
    const canShoot = !!vig && !g.vigShot && g.day >= 2;
    const shootOptions = canShoot ? alive.filter((p) => p.id !== vig.id) : [];
    let shotId = null;
    if (vig && g.day === 1) this.addLog({ kind: 'private', vis: vig.id, text: "🔫 You can't shoot on Night 1. From Night 2 on you have one shot for the whole game." });
    const protect = () => this.getChoice(doctor, 'protect', protectOptions, { day: g.day }).then((t) => { protectedId = t; });
    const investigate = () => this.getChoice(sheriff, 'investigate', investigateOptions, { day: g.day }).then((t) => { investigatedId = t; });
    const shoot = () => this.getChoice(vig, 'shoot', shootOptions, { day: g.day }, HOLD).then((t) => { shotId = t; });
    // A human Doctor/Sheriff gets their choice at nightfall and makes it while the Mafia chat runs. So does a bot one
    // whose provider no Mafia bot uses (its request can't queue in front of their chat replies). Others wait.
    const mafiaQueues = new Set(mafia.filter((m) => m.kind === 'ai').map((m) => providerOf(modelByKey(m.modelKey))));
    const early = (p) => p.kind === 'human' || !mafiaQueues.has(providerOf(modelByKey(p.modelKey)));
    const jobs = [];
    if (doctor && early(doctor)) jobs.push(protect());
    if (sheriff && early(sheriff)) jobs.push(investigate());
    if (canShoot && early(vig)) jobs.push(shoot());

    // Mafia kill vote: every living Mafia member has one vote, a target or "no kill"; a timeout counts as "no kill".
    // With 2+ Mafia they first talk in the private Mafia chat (one message each, in seat order) and a bot's chat reply
    // also carries its vote. Humans, a lone Mafia bot, and bots whose reply had no usable vote then vote separately.
    const LATE = "⏰ You didn't choose in time";
    const voteName = (id) => (id === NOKILL.id ? 'No kill' : id === TALKMORE.id ? 'Talk more' : this.byId(id).name);
    let extraRounds = 0;
    const mafiaVote = async (tie, afterChat) => {
      const votes = new Map();
      // "Talk more" only makes sense with a teammate to talk to, and only while extra rounds are left. Then a human
      // Mafia member always gets it; a bot only while the living Mafia has more bots than humans (see the header).
      const talkOk = mafia.length > 1 && extraRounds < MAFIA_TIE_ROUNDS;
      const botsLead = mafia.filter((m) => m.kind === 'ai').length > mafia.filter((m) => m.kind === 'human').length;
      const extrasFor = (m) => (talkOk && (m.kind === 'human' || botsLead) ? [NOKILL, TALKMORE] : [NOKILL]);
      if (mafia.length > 1) {
        const picks = await this.speakInOrder(mafia.map((m) => ({ p: m, kind: 'mafia_chat', ctx: {
          day: g.day, tie, optionNames: [...killOptions.map((p) => p.name), ...extrasFor(m).map((x) => x.name)],
          teammates: mafia.filter((x) => x !== m).map((x) => x.name), killOptions: m.kind === 'ai' ? killOptions : null, extraOptions: extrasFor(m),
        } })));
        mafia.forEach((m, i) => { if (picks[i]) votes.set(m.id, picks[i]); });
      }
      afterChat?.();
      await Promise.all(mafia.filter((m) => !votes.has(m.id)).map((m) =>
        this.getChoice(m, 'kill', killOptions, { day: g.day, tie }, extrasFor(m)).then((t) => {
          if (!t) this.addLog({ kind: 'private', vis: m.id, text: `${LATE}, so your vote counted as No kill.` });
          votes.set(m.id, t || NOKILL.id);
        })));
      this.check();
      return [...votes.values()];
    };
    let tChat = tNight;
    let votes = await mafiaVote(null, () => {
      tChat = Date.now();
      if (doctor && !early(doctor)) jobs.push(protect());
      if (sheriff && !early(sheriff)) jobs.push(investigate());
      if (canShoot && !early(vig)) jobs.push(shoot());
    });
    // Most votes wins. "Talk more" wins any tie it's part of (another chat round, nothing decided). Then "no kill"
    // wins any tie it's part of (nobody dies). A tie between targets sends the Mafia back to talk and vote again.
    // Both kinds of extra round count toward MAFIA_TIE_ROUNDS; after that a tie is decided at random.
    let victimId = null;
    for (;;) {
      const tally = {};
      for (const t of votes) tally[t] = (tally[t] || 0) + 1;
      const top = Math.max(...Object.values(tally));
      const leaders = Object.keys(tally).filter((k) => tally[k] === top);
      const summary = mafia.length > 1 ? `Votes: ${Object.entries(tally).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${voteName(k)} ${n}`).join(', ')}. ` : '';
      if (leaders.includes(TALKMORE.id)) {
        extraRounds++;
        this.addLog({ kind: 'private', vis: 'mafia', text: `💬 ${summary}Talk more ${leaders.length > 1 ? 'tied for the most votes' : 'won'}, so talk it over and vote again (extra round ${extraRounds} of ${MAFIA_TIE_ROUNDS}).` });
        await this.sync();
        votes = await mafiaVote({ round: extraRounds, of: MAFIA_TIE_ROUNDS, talk: true });
        continue;
      }
      if (leaders.includes(NOKILL.id)) {
        this.addLog({ kind: 'private', vis: 'mafia', text: `${summary}No kill ${leaders.length > 1 ? 'tied for the most votes' : 'won'}, so nobody is killed tonight.` });
        break;
      }
      if (leaders.length === 1 || extraRounds >= MAFIA_TIE_ROUNDS) {
        const random = leaders.length > 1;
        victimId = pick(leaders);
        this.addLog({ kind: 'private', vis: 'mafia', text: `${summary}${random ? `Still tied after ${MAFIA_TIE_ROUNDS} more rounds, so the game picked at random. ` : ''}The Mafia chose to kill ${this.byId(victimId).name}.` });
        break;
      }
      extraRounds++;
      this.addLog({ kind: 'private', vis: 'mafia', text: `🤝 ${summary}It's a tie, so talk it over and vote again (extra round ${extraRounds} of ${MAFIA_TIE_ROUNDS}).` });
      await this.sync();
      votes = await mafiaVote({ round: extraRounds, of: MAFIA_TIE_ROUNDS, leaders: leaders.map(voteName) });
    }
    await Promise.all(jobs);
    this.check();
    const tEnd = Date.now();
    // Random minimum night (20-35s, but at most half the night time): an all-bot night shouldn't be noticeably
    // shorter than one where a human holds a night role.
    const minNightMs = Math.min(rand(20_000, 35_000), g.settings.actSec * 500);
    await sleep(tNight + minNightMs - Date.now());
    this.check();
    (g.nightStats ||= []).push({ round: g.round || 1, night: g.day, chatMs: tChat - tNight, actionsMs: tEnd - tChat, totalMs: Date.now() - tNight, workMs: tEnd - tNight, extraRounds });

    // Resolve the night. Same rules for humans and bots: a Doctor/Sheriff who didn't choose in time gets a random
    // pick (and is told so).
    if (doctor) {
      const auto = !protectedId && protectOptions.length > 0;
      if (auto) protectedId = pick(protectOptions).id;
      g.doctorLast = protectedId;
      if (protectedId) {
        const name = this.byId(protectedId).name;
        this.addLog({ kind: 'private', vis: doctor.id, text: auto ? `${LATE}, so the game picked for you: you protected ${name}.` : `You protected ${name}.` });
      }
    }
    if (sheriff) {
      const auto = !investigatedId && investigateOptions.length > 0;
      if (auto) investigatedId = pick(investigateOptions).id;
      if (investigatedId) {
        checked.push(investigatedId);
        const t = this.byId(investigatedId);
        this.addLog({ kind: 'private', vis: sheriff.id, text: `${auto ? `${LATE}, so the game picked for you. ` : ''}🔎 You investigated ${t.name}: ${t.role === 'mafia' ? 'they ARE Mafia.' : 'they are NOT Mafia.'}` });
      }
    }

    // The Vigilante: a target spends the shot (even if the Doctor saves them); a timeout or "hold fire" keeps it.
    const shotTarget = canShoot && shotId && shotId !== HOLD.id ? shotId : null;
    if (shotTarget) g.vigShot = true;
    else if (canShoot) this.addLog({ kind: 'private', vis: vig.id, text: shotId ? '🔫 You held your fire. Your shot is still unused.' : `${LATE}, so you held your fire. Your shot is still unused.` });

    g.phase = 'day';
    // The Mafia kill and the shot resolve together; the Doctor's protection blocks both. Deaths are announced in
    // random order with the same line, so nobody can tell which one was the shot.
    const deaths = [victimId, shotTarget].filter((id, i, a) => id && id !== protectedId && a.indexOf(id) === i);
    for (const id of shuffle(deaths)) {
      const v = this.byId(id);
      v.alive = false;
      if (g.day === 1) g.firstNightVictim = v.id; // their debrief skips the reaction (see debrief)
      this.addLog({ kind: 'death', text: `☀️ ${v.name} was killed in the night. ${subjectWas(v)} ${article(v.role)} ${ROLE_NAMES[v.role]}.` });
    }
    if (!deaths.length) this.addLog({ kind: 'sys', text: '☀️ Morning comes. Nobody died last night.' });
    if (doctor && protectedId && (victimId === protectedId || shotTarget === protectedId)) {
      this.addLog({ kind: 'private', vis: doctor.id, text: `Your protection saved ${this.byId(protectedId).name}!` });
    }
    if (shotTarget) {
      const t = this.byId(shotTarget);
      this.addLog({ kind: 'private', vis: vig.id, text: t.alive ? `🔫 You shot at ${t.name}, but they survived the night. Your shot is used up.` : `🔫 You shot ${t.name}. Your shot is used up.` });
    }
    await this.sync();
  }

  async dayPhase() {
    const g = this.game;
    g.phase = 'day';
    const rounds = g.settings.discussionRounds;
    const alive = this.alive(); // nobody dies during the day until the vote
    const names = alive.map((x) => x.name);
    const turns = [];
    for (let r = 1; r <= rounds; r++) for (const p of alive) turns.push({ p, kind: 'speak', ctx: { day: g.day, round: r, rounds, optionNames: names } });
    await this.speakInOrder(turns);

    const first = await this.dayVote(alive, alive, '🗳️ Discussion is over. Everyone votes now.', 'vote', {});
    if (!first) return;
    // A tie between players (with more votes than skip): everyone else gets one turn to question them, then each tied
    // player gets a last word, then everyone votes again between only them. Still tied: nobody is eliminated.
    const tied = first.tied;
    const tiedNames = listNames(tied.map((p) => p.name));
    g.phase = 'tiebreak';
    this.addLog({ kind: 'sys', text: `⚖️ ${tiedNames} are tied with ${first.top} votes each. Everyone else gets one turn to question them, then ${tied.length === 2 ? 'both' : 'each'} of them get a last word, and everyone votes again between them.` });
    await this.sync();
    const tb = (stage) => ({ day: g.day, optionNames: names, tiebreak: { stage, tied: tied.map((p) => p.name) } });
    await this.speakInOrder([
      ...alive.filter((p) => !tied.includes(p)).map((p) => ({ p, kind: 'speak', ctx: tb('questions') })),
      ...tied.map((p, i) => ({ p, kind: 'speak', ctx: tb('lastwords'), before: i === 0 ? `🎤 Last words: ${tiedNames}.` : undefined })),
    ]);
    const again = await this.dayVote(alive, tied, `🗳️ Final vote between ${tiedNames} (or skip). If it's still tied, nobody is eliminated.`, 'revote', { revote: { tied: tied.map((p) => p.name) } });
    if (again) { this.addLog({ kind: 'sys', text: '⚖️ Still tied. Nobody is eliminated today.' }); await this.sync(); }
  }

  // Everyone in `voters` votes at the same time for one of `candidates` (not themselves) or skip; votes are shown
  // together. Eliminates a player with strictly the most votes and more than skip. Returns { tied, top } when two or
  // more players tie for the most votes (with more than skip) and nobody is eliminated; otherwise null.
  async dayVote(voters, candidates, announce, phase, ctx) {
    const g = this.game;
    await this.pausePoint();
    g.phase = phase;
    this.addLog({ kind: 'sys', text: announce });
    await this.sync();
    const votes = new Map();
    const humanEnd = Date.now() + (g.voteSec || g.settings.voteSec) * 1000;
    // Bots' requests reach the bridge queue in the order asked, so ask the fastest models first (typical reply time,
    // replyMs): a slow or stuck model then only holds up itself. Votes are still shown in seat order.
    const replyOf = (p) => (p.kind === 'ai' ? modelByKey(p.modelKey)?.replyMs ?? DEFAULT_REPLY_MS : 0);
    await Promise.all([...voters].sort((a, b) => replyOf(a) - replyOf(b)).map((p) =>
      this.getChoice(p, 'vote', candidates.filter((x) => x.id !== p.id), { day: g.day, ...ctx }, SKIP).then((t) => votes.set(p.id, t))));
    // Ran to the humans' deadline: the result always comes the full grace after it (see the header).
    if (Date.now() >= humanEnd - 100) await sleep(humanEnd + VOTE_BOT_GRACE_MS - Date.now());
    this.check();

    const tally = {};
    let skips = 0;
    for (const p of voters) {
      const t = votes.get(p.id);
      if (t === 'skip') { skips++; this.addLog({ kind: 'vote', from: p.id, text: `${p.name} voted to skip.` }); }
      else if (t) { tally[t] = (tally[t] || 0) + 1; this.addLog({ kind: 'vote', from: p.id, text: `${p.name} voted for ${this.byId(t).name}.` }); }
      else this.addLog({ kind: 'vote', from: p.id, text: `${p.name} didn't vote.` });
    }
    const counts = Object.values(tally);
    const top = counts.length ? Math.max(...counts) : 0;
    const leaders = Object.keys(tally).filter((k) => tally[k] === top);
    if (top > 0 && leaders.length > 1 && top > skips) return { tied: candidates.filter((c) => leaders.includes(c.id)), top }; // seat order
    if (top > 0 && leaders.length === 1 && top > skips) {
      const v = this.byId(leaders[0]);
      v.alive = false;
      this.addLog({ kind: 'death', text: `⚖️ The town voted out ${v.name} (${top} votes). ${subjectWas(v)} ${article(v.role)} ${ROLE_NAMES[v.role]}.` });
    } else {
      this.addLog({ kind: 'sys', text: '⚖️ Nobody is eliminated today.' });
    }
    await this.sync();
    return null;
  }

  // ---------- turns ----------

  // A speaking turn: day discussion ('speak') or Mafia chat ('mafia_chat').
  // A speaking turn. For a Mafia bot in the Mafia chat (ctx.killOptions set), the same reply also carries its kill
  // pick; speakTurn returns that pick's player id (or null) so the night needs no separate kill request for it.
  // `early`: a botSpeech() already started by speakInOrder for this bot. `onReady(entry, postAt)`: called once a bot's
  // reply is known, with the log entry it will post and when, so speakInOrder can start the next bot.
  async speakTurn(p, kind, ctx, early = null, onReady = null) {
    const g = this.game;
    let pickId = null;
    const start = Date.now();
    const deadline = start + g.settings.speakSec * 1000; // same for humans and bots
    g.turn = { playerId: p.id, kind, deadline };
    await this.sync();
    const vis = kind === 'mafia_chat' ? 'mafia' : 'all';
    const entryFor = (text) => (text ? { kind: kind === 'mafia_chat' ? 'mafia' : 'say', from: p.id, vis, text } : { kind: 'sys', vis, text: `${p.name} stays quiet.` });
    let text;
    if (p.kind === 'human') {
      text = await this.waitForHuman(p, kind, null, g.settings.speakSec);
    } else {
      const res = await within(early || this.botSpeech(p, kind, ctx, deadline - 400), deadline - 400 - Date.now());
      this.check();
      const raw = res?.raw;
      text = raw || null;
      pickId = text ? res.pickId : null;
      // Post at human speed: a moment to think, then typing time; a chosen pass gets a moment to read the chat
      // and decide, like a human pressing Pass. Whatever happens (message, pass or a failed model), nothing is
      // posted before a random BOT_MIN_POST_MS-ish floor, and never after the deadline.
      const humanMs = text ? rand(1500, 4500) + (text.length / rand(4, 7)) * 1000 : raw === '' ? rand(2000, 8000) : 0;
      const floorMs = rand(BOT_MIN_POST_MS, BOT_MIN_POST_MS + 2000);
      const postAt = Math.min(start + Math.max(humanMs, floorMs), deadline - 300);
      onReady?.(this.draftLog(entryFor(text)), postAt);
      await sleep(postAt - Date.now());
    }
    this.check();
    g.turn = null;
    this.addLog(entryFor(text));
    await this.sync();
    return text ? pickId : null; // a pick only counts if its chat message was posted
  }

  // Asks a bot for its speaking-turn message. Resolves to { raw, pickId }: raw is the message, '' for a deliberate
  // pass (day discussion only) or undefined if nothing usable came; pickId is a Mafia chat reply's kill vote.
  // `extraLog`: entries about to be posted, added to the bot's log (see speakInOrder). Never rejects.
  botSpeech(p, kind, ctx, deadlineAt, extraLog = []) {
    let pickId = null;
    return this.aiTurn(p, kind, ctx, (o) => {
      // Day discussion only: an empty "say" (or "pass": true) is a deliberate pass, accepted as ''.
      if (kind === 'speak' && (o.pass === true || (typeof o.say === 'string' && !o.say.trim()))) return '';
      const s = typeof o.say === 'string' ? humanize(o.say, PERSONAS[p.persona]) : '';
      if (s && ctx.killOptions) {
        const t = String(o.target ?? '').trim().replace(/^"|"$/g, '').toLowerCase();
        const ex = (ctx.extraOptions || []).find((x) => t === x.name || t === x.id);
        pickId = ex ? ex.id : ctx.killOptions.find((x) => x.name.toLowerCase() === t)?.id || null;
      }
      return s || undefined;
    }, deadlineAt, extraLog).then((raw) => ({ raw, pickId }), () => ({ raw: undefined, pickId: null }));
  }

  // Speaking turns ({ p, kind, ctx, before? }) one after another; returns each turn's speakTurn result. `before` is a
  // public line posted just before that turn. Head start: while a bot's finished reply is held back for human pacing,
  // the next speaker, if a bot, already starts thinking, with that reply (and the next `before` line) added to its
  // log. Nothing is posted any earlier, every turn still gets its own full time and 8-10s floor, and the bot only
  // learns a message that is about to be shown to everyone who may see it.
  async speakInOrder(turns) {
    const results = [];
    let early = null;
    for (let i = 0; i < turns.length; i++) {
      const t = turns[i], next = turns[i + 1];
      await this.pausePoint();
      if (t.before) { this.addLog({ kind: 'sys', text: t.before }); await this.sync(); }
      const mine = early && early.p === t.p ? early.promise : null;
      early = null;
      const onReady = next && next.p.kind === 'ai' ? (entry, postAt) => {
        const extra = next.before ? [entry, this.draftLog({ kind: 'sys', text: next.before })] : [entry];
        early = { p: next.p, promise: this.botSpeech(next.p, next.kind, next.ctx, postAt + this.game.settings.speakSec * 1000 - 400, extra) };
      } : null;
      results.push(await this.speakTurn(t.p, t.kind, t.ctx, mine, onReady));
      this.check();
    }
    return results;
  }

  // A choice of player (night actions, votes). `extra` is a non-player option or a list of them (SKIP for votes;
  // NOKILL, maybe TALKMORE, for the Mafia kill). Returns a player id, an extra option's id, or null (a human's
  // timeout / a bot that failed).
  async getChoice(p, kind, optionPlayers, ctx, extra = null) {
    const extras = [].concat(extra || []);
    const ids = optionPlayers.map((x) => x.id);
    ids.push(...extras.map((x) => x.id));
    if (!ids.length) return null;
    // Day votes (and re-votes) get this round's vote time (voteSeconds); night choices the host's night time.
    const secs = kind === 'vote' ? this.game.voteSec || this.game.settings.voteSec : this.game.settings.actSec;
    if (p.kind === 'human') return this.waitForHuman(p, kind, ids, secs);

    const names = optionPlayers.map((x) => x.name);
    names.push(...extras.map((x) => x.name));
    // Bots decide within the same time limit as humans, plus the 8s vote grace (VOTE_BOT_GRACE_MS) on day votes. For
    // votes they also take a human-ish moment (2-12s) so the vote doesn't feel instant; night choices are hidden, so
    // there they answer as soon as the model does (the random minimum night in nightPhase covers night timing instead).
    const start = Date.now();
    const humanLimit = secs * 1000;
    const limit = humanLimit + (kind === 'vote' ? VOTE_BOT_GRACE_MS : 0);
    const decideAt = kind === 'vote' ? start + rand(Math.min(2000, humanLimit * 0.3), Math.min(12000, humanLimit * 0.85)) : start;
    const value = await within(this.aiTurn(p, kind, { ...ctx, optionNames: names }, (o) => {
      const t = String(o.target ?? '').trim().replace(/^"|"$/g, '').toLowerCase();
      const ex = extras.find((x) => t === x.name || t === x.id);
      if (ex) return ex.id;
      const hit = optionPlayers.find((x) => x.name.toLowerCase() === t);
      return hit ? hit.id : undefined;
    }, start + limit - 400), limit - 400);
    await sleep(decideAt - Date.now());
    this.check();
    if (value !== undefined) return value;
    // When the model failed twice or ran out of time: votes become "skip"; night choices come back empty (like a
    // human's timeout) and nightPhase decides what happens (random Doctor/Sheriff pick, Mafia vote = no kill).
    return extras.includes(SKIP) ? 'skip' : null;
  }

  waitForHuman(p, kind, options, seconds) {
    const g = this.game;
    return new Promise((resolve) => {
      const deadline = Date.now() + seconds * 1000;
      const finish = (value) => {
        if (this.resolvers.get(p.id) !== finish) return;
        clearTimeout(timer);
        this.resolvers.delete(p.id);
        delete g.pending[p.id];
        this.sync();
        resolve(value);
      };
      const timer = setTimeout(() => finish(null), seconds * 1000);
      this.resolvers.set(p.id, finish);
      g.pending[p.id] = { kind, options, deadline };
      this.sync();
    });
  }

  // Runs one bot decision. `validate(obj)` returns the usable value or undefined. `deadlineAt` is when the
  // turn's time runs out. The caller stops waiting at that point (within()); this keeps running until the bridge
  // answers, so the bridge queue stays in step, but a reply that arrives after the deadline is ignored (no notes).
  // Retries once on a bad reply, only with RETRY_MIN_MS left. Returns undefined if nothing usable came in time.
  async aiTurn(p, kind, ctx, validate, deadlineAt = Infinity, extraLog = []) {
    const g = this.game;
    const model = modelByKey(p.modelKey);
    const label = kind === 'speak' ? (ctx.tiebreak ? `Day ${ctx.day} ${ctx.tiebreak.stage === 'questions' ? 'tie questions' : 'last words'}` : `Day ${ctx.day} r${ctx.round}`)
      : kind === 'vote' ? `Day ${ctx.day} ${ctx.revote ? 're-vote' : 'vote'}` : kind === 'debrief' ? 'Debrief' : `Night ${ctx.day} ${kind.replace('_', ' ')}`;
    const debrief = kind === 'debrief'; // after the game: never kept in notes, and the game being over is expected
    const mock = isMock(this.env);

    const messages = buildMessages(g, p, kind, ctx, this.logLinesFor(p, extraLog), this.privateFactsFor(p));
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!mock && g.aiCalls >= g.settings.maxCalls) {
        if (!g.callCapHit) {
          g.callCapHit = true;
          this.addLog({ kind: 'sys', vis: 'admin', text: `🧮 Call cap of ${g.settings.maxCalls} reached. Bots will stay quiet / act randomly from now on.` });
        }
        return undefined;
      }
      if (attempt > 0 && Date.now() > deadlineAt - RETRY_MIN_MS) break; // not enough time for a retry
      // Per-model timing for the host page: how long the bridge took for each call that was actually sent.
      const stat = ((g.timing ||= {})[p.modelKey] ||= { calls: 0, ok: 0, errors: 0, late: 0, skipped: 0, times: [] });
      let sent = false;
      try {
        const slowMock = mock && Number(this.env.MOCK_LATENCY_MS) > 0; // mock bots that queue like the bridge
        const timed = async () => {
          sent = true;
          g.aiCalls++;
          stat.calls++;
          const t0 = Date.now();
          const reply = mock ? await mockReply(kind, ctx.optionNames, p.name, Number(this.env.MOCK_LATENCY_MS) || 0) : await chat(this.env, model, messages);
          stat.ok++;
          stat.times.push(Date.now() - t0);
          if (stat.times.length > 200) stat.times.shift();
          return reply;
        };
        const r = mock && !slowMock ? await timed() : await this.limiterFor(model).run(timed, deadlineAt);
        if (Date.now() > deadlineAt) {
          stat.late++;
          this.addLog({ kind: 'sys', vis: 'admin', text: `🐢 ${p.name} (${model?.label}) answered after the turn ended; ignored.` });
          if (!debrief) this.botFailed(p, 'answered after the turn ended');
          return undefined;
        }
        if (!debrief) g.botFailStreak = 0; // a reply in time breaks a run of failures (debug pause)
        const obj = extractJson(r.text);
        const value = obj ? validate(obj) : undefined;
        if (value !== undefined) {
          if (obj.notes && !debrief) p.notes.push({ when: label, round: g.round || 1, text: String(obj.notes).slice(0, 800) });
          return value;
        }
        messages.push(
          { role: 'assistant', content: r.text.slice(0, 2000) || '(empty)' },
          { role: 'user', content: 'That reply was not usable. Reply with only the JSON object described above, using an exact name from the list.' },
        );
        this.addLog({ kind: 'sys', vis: 'admin', text: `⚠️ ${p.name} (${model?.label}) gave an unusable reply: ${r.text.slice(0, 160)}` });
      } catch (e) {
        if (sent) stat.errors++; else stat.skipped++;
        this.addLog({ kind: 'sys', vis: 'admin', text: `⚠️ ${p.name} (${model?.label}) error: ${e.message}` });
        if (!debrief) this.botFailed(p, e.message);
      }
      g.aiErrors++;
      if (!debrief) this.check();
    }
    return undefined;
  }

  // The game log as this player is allowed to see it, as plain text lines for the prompt.
  // `extra`: entries about to be posted (speakInOrder's head start), appended after the real log.
  logLinesFor(p, extra = []) {
    const g = this.game;
    return [...g.log, ...extra].filter((e) => this.canSee(p, e)).map((e) => {
      const r = e.round || 1;
      const prefix = (g.round || 1) > 1 ? `R${r} ` : '';
      const when = e.kind === 'round' ? '' : `[${prefix}${e.phase === 'night' ? 'Night' : 'Day'} ${e.day}]`;
      const who = e.from ? this.byId(e.from)?.name || e.name : null;
      if (e.kind === 'say') return `${when} ${who}: ${e.text}`;
      if (e.kind === 'mafia') return `${when} (Mafia chat) ${who}: ${e.text}`;
      if (e.kind === 'private') return `${when} (only you know) ${e.text}`;
      return `${when} ${e.text}`;
    });
  }

  privateFactsFor(p) {
    const facts = [];
    if (p.role === 'mafia') {
      const mates = this.game.players.filter((x) => x.role === 'mafia' && x.id !== p.id);
      facts.push(mates.length
        ? `Your Mafia teammates: ${mates.map((m) => `${m.name}${m.alive ? '' : ' (dead)'}`).join(', ')}.`
        : 'You are the only Mafia member in this game. You choose the kill alone.');
      // Fake-claim plan (see FAKE_CLAIM_CHANCE): the claimer and its teammates know.
      const fc = this.game.fakeClaim;
      const claimer = fc && this.byId(fc.id);
      if (claimer && claimer.alive) {
        const what = fc.role === 'sheriff' ? 'the Sheriff, with made-up investigation results that fit your story' : 'the Doctor, with made-up details of who you protected';
        facts.push(claimer.id === p.id
          ? `Your plan this game: when it helps you (for example when you're under suspicion, or to push the vote onto a town player), claim to be ${what}. Don't claim for no reason, and stay consistent once you have.`
          : `Your teammate ${claimer.name} plans to fake-claim ${ROLE_NAMES[fc.role]} when it helps. Back their story up if they do.`);
      }
    }
    if (p.role === 'doctor' && this.game.doctorLast) {
      facts.push(`Last night you protected ${this.byId(this.game.doctorLast)?.name}, so you can't protect them tonight.`);
    }
    if (p.role === 'sheriff' && this.game.sheriffChecked?.length) {
      facts.push(`You have already investigated ${this.game.sheriffChecked.map((id) => this.byId(id)?.name).join(', ')}. You can't investigate the same player twice.`);
    }
    if (p.role === 'vigilante') {
      facts.push(this.game.vigShot ? 'You have already used your one shot, so you have no night action left.'
        : this.game.day < 2 ? "You can't shoot on Night 1. From Night 2 on you have one shot for the whole game."
        : 'You still have your one shot.');
    }
    return facts;
  }

  // The buttons for a pending choice. A Sheriff also sees the living players they already investigated, in seat order,
  // as greyed-out entries with their result ({checked: 'Mafia' | 'not Mafia'}). A Doctor sees last night's pick (if
  // still alive) in seat order as a greyed-out entry ({lastNight: true}). Greyed-out players aren't in pend.options,
  // so the server refuses them anyway, and they only repeat the player's own earlier choices and results.
  choiceOptions(pend, me) {
    if (!pend.options) return null;
    const g = this.game;
    const label = (id) => (id === 'skip' ? 'Skip (no elimination)' : id === 'nokill' ? 'No kill' : id === 'talkmore' ? 'Talk more (vote after another chat round)' : id === 'hold' ? 'Hold fire' : this.byId(id)?.name);
    if (pend.kind === 'protect' && g.doctorLast && !pend.options.includes(g.doctorLast)) {
      return g.players.filter((p) => p.alive && (pend.options.includes(p.id) || p.id === g.doctorLast))
        .map((p) => (p.id === g.doctorLast ? { id: p.id, name: p.name, lastNight: true } : { id: p.id, name: p.name }));
    }
    if (pend.kind !== 'investigate') return pend.options.map((id) => ({ id, name: label(id) }));
    const checked = g.sheriffChecked || [];
    return g.players.filter((p) => p.alive && p.id !== me.id && (pend.options.includes(p.id) || checked.includes(p.id)))
      .map((p) => (pend.options.includes(p.id) ? { id: p.id, name: p.name } : { id: p.id, name: p.name, checked: p.role === 'mafia' ? 'Mafia' : 'not Mafia' }));
  }
}

// Host-only per-model timing table: calls sent, replies, median / p90 / slowest reply time (ms), errors,
// late answers (came after the turn ended) and skipped calls (dropped before sending: turn ran out in the queue).
function timingSummary(timing = {}) {
  return Object.entries(timing).map(([key, t]) => {
    const s = [...t.times].sort((a, b) => a - b);
    const q = (f) => (s.length ? s[Math.min(s.length - 1, Math.round(f * (s.length - 1)))] : null);
    return { model: modelByKey(key)?.label || key, calls: t.calls, ok: t.ok, errors: t.errors, late: t.late, skipped: t.skipped,
      median: q(0.5), p90: q(0.9), max: s.length ? s[s.length - 1] : null };
  }).sort((a, b) => (a.median ?? Infinity) - (b.median ?? Infinity));
}

function article(role) {
  return /^[aeiou]/i.test(ROLE_NAMES[role]) ? 'an' : 'a';
}
