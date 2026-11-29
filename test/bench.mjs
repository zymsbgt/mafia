// Times each bot model on the CirclesAI bridge with the same realistic game prompt.
//
// Intended behavior:
// - Sends a Day-1 "speak" prompt (built by the real prompts.js, so it's what bots actually get) to each model,
//   `runs` times, strictly one request at a time (the bridge can't do concurrent requests).
// - Prints one row per model: successful replies, median / fastest / slowest time, failures, and one sample
//   message, sorted fastest first.
// - Spends real calls from the monthly cap: models x runs (default 11 x 3 = 33). Don't run it while a game is
//   being played: its requests would queue with the bots' and make them miss turns.
// - Besides model keys from src/models.js, accepts raw bridge model ids as `id:<model-id>` (for timing models that
//   aren't in the game yet); a raw id is benched as { key: id, label: id, model: id, extra: {} }. An unknown key is
//   an error, so a typo can't silently shrink the run. No model arguments = every model in src/models.js.
// Usage: node test/bench.mjs [runs] [modelKey | id:<model-id> ...]
//   e.g. node test/bench.mjs 3 gpt55 dschat     or     node test/bench.mjs 3 id:qwen-plus qwen35t
//   AI_BASE_URL overrides the bridge address (default http://127.0.0.1:8787/v1).
import { MODELS } from '../src/models.js';
import { buildMessages, humanize, PERSONAS } from '../src/prompts.js';
import { chat, extractJson } from '../src/ai.js';

const runs = Math.max(1, +(process.argv[2] || 3));
const picks = process.argv.slice(3);
const models = picks.length
  ? picks.map((p) => {
    if (p.startsWith('id:')) { const id = p.slice(3); return { key: id, label: id, model: id, extra: {} }; }
    const m = MODELS.find((x) => x.key === p);
    if (!m) { console.error(`Unknown model key "${p}". Use a key from src/models.js or id:<bridge-model-id>.`); process.exit(1); }
    return m;
  })
  : MODELS;
const env = {
  AI_BASE_URL: process.env.AI_BASE_URL || 'http://127.0.0.1:8787/v1', AI_API_KEY: process.env.AI_API_KEY || '',
  // Near AI models (provider "nearai") need these set in the shell; otherwise their calls fail with "not configured".
  NEARAI_BASE_URL: process.env.NEARAI_BASE_URL || '', NEARAI_API_KEY: process.env.NEARAI_API_KEY || '',
  // Same for Jev (provider "jev").
  JEV_BASE_URL: process.env.JEV_BASE_URL || '', JEV_API_KEY: process.env.JEV_API_KEY || '',
};

const names = ['Rosa', 'Theo', 'Mei', 'Kai', 'Lena', 'Omar', 'Iris'];
const game = {
  players: names.map((n, i) => ({ name: n, pronouns: ['she', 'he', 'they', null][i % 4] })),
  roleCounts: { mafia: 2, villager: 3 },
  settings: { pronouns: true },
};
const log = [
  '[Night 1] The game begins. 7 players: 2 Mafia, 1 Doctor, 1 Sheriff, 3 Villagers.',
  '[Day 1] ☀️ Lena was killed in the night. She was a Villager.',
  '[Day 1] Rosa: ok who wants to start. lena was quiet so idk why mafia picked her',
  '[Day 1] Theo: Kai has been weirdly silent, just saying',
  '[Day 1] Mei: kai hasnt even had a turn yet theo lol',
];
const ctx = { day: 1, round: 1, rounds: 2, optionNames: names.filter((n) => n !== 'Lena') };

const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor((s.length - 1) / 2)] : NaN; };
const sec = (ms) => (Number.isFinite(ms) ? `${(ms / 1000).toFixed(1)}s` : '-');

console.log(`Timing ${models.length} models x ${runs} runs = ${models.length * runs} calls, one at a time, against ${env.AI_BASE_URL}\n`);
const rows = [];
for (const m of models) {
  const times = [];
  const fails = [];
  let sample = '';
  for (let i = 0; i < runs; i++) {
    const me = { name: 'Kai', role: i % 2 ? 'mafia' : 'villager', persona: i % PERSONAS.length, notes: [], pronouns: null };
    const messages = buildMessages(game, me, 'speak', ctx, log, me.role === 'mafia' ? ['Your Mafia teammates: Omar.'] : []);
    const t = Date.now();
    try {
      const r = await chat(env, m, messages);
      const ms = Date.now() - t;
      const o = extractJson(r.text);
      const say = o && typeof o.say === 'string' ? humanize(o.say, PERSONAS[me.persona]) : '';
      if (say) { times.push(ms); sample ||= say; } else fails.push(`unusable (${sec(ms)})`);
    } catch (e) {
      fails.push(`${e.message.slice(0, 60)} (${sec(Date.now() - t)})`);
    }
    process.stdout.write(`\r${m.label.padEnd(28)} ${i + 1}/${runs}   `);
  }
  rows.push({ m, times, fails, sample });
  process.stdout.write('\r' + ' '.repeat(50) + '\r');
}

rows.sort((a, b) => (median(a.times) || Infinity) - (median(b.times) || Infinity));
console.log(`${'Model'.padEnd(28)} ${'ok'.padStart(4)} ${'median'.padStart(7)} ${'fastest'.padStart(8)} ${'slowest'.padStart(8)}  failures`);
for (const { m, times, fails } of rows) {
  console.log(`${m.label.padEnd(28)} ${`${times.length}/${runs}`.padStart(4)} ${sec(median(times)).padStart(7)} ${sec(Math.min(...times)).padStart(8)} ${sec(Math.max(...times)).padStart(8)}  ${fails.join('; ')}`);
}
console.log('\nSample messages:');
for (const { m, sample } of rows) if (sample) console.log(`  ${m.label.padEnd(28)} "${sample}"`);
