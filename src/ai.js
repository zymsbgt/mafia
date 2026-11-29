// Talking to the model providers: the CirclesAI bridge, Near AI and Jev.
//
// Intended behavior:
// - Each model in models.js has a `provider` (default "circles"). PROVIDERS says which env vars hold that provider's
//   OpenAI-compatible base URL, optional API key and max concurrent requests. Calls go to
//   POST {base URL}/chat/completions; a Bearer key is sent only if one is set (the local bridge doesn't need one).
// - A provider is "ready" when its base URL is set (always, in mock mode). Models of a provider that isn't ready
//   are hidden from the admin page and never dealt (e.g. Near AI until NEARAI_BASE_URL is configured, Jev until
//   JEV_BASE_URL is).
// - Every provider has its own queue per room (room.js limiterFor), so a Near AI request never waits behind the
//   CirclesAI bridge and the other way round. Defaults: 1 request at a time for every provider.
// - The bridge answers one request at a time and keeps working on a request even after we stop waiting for it.
//   So our queue (Limiter, AI_MAX_CONCURRENCY = 1) mirrors the bridge: a request that was sent keeps its slot
//   until the bridge actually answers (or REQUEST_TIMEOUT_MS), even if its turn is long over. Abandoning sent
//   requests made them pile up inside the bridge, and every later bot timed out behind them.
// - Instead, requests that haven't been sent yet are dropped when their turn has less than MIN_START_MS left,
//   which costs nothing because the bridge never sees them. Cutting a turn short is room.js's job.
// - The bridge doesn't report cost; rooms cap the number of calls instead (see room.js).
// - The model must answer with a JSON object; extractJson() is forgiving about code fences,
//   leading chatter and trailing text, because different models format differently.
// - With MOCK_AI=1 every bot is a random fake, so the game flow can be tested without spending any calls.
//   Add MOCK_LATENCY_MS (e.g. 6000, `npm run dev:mock-slow`) to make fakes as slow and one-at-a-time as the bridge.

export const PROVIDERS = {
  circles: { name: 'CirclesAI', url: 'AI_BASE_URL', key: 'AI_API_KEY', concurrency: 'AI_MAX_CONCURRENCY' },
  nearai: { name: 'Near AI', url: 'NEARAI_BASE_URL', key: 'NEARAI_API_KEY', concurrency: 'NEARAI_MAX_CONCURRENCY' },
  jev: { name: 'Jev', url: 'JEV_BASE_URL', key: 'JEV_API_KEY', concurrency: 'JEV_MAX_CONCURRENCY' },
};
export const providerOf = (model) => (model?.provider && PROVIDERS[model.provider] ? model.provider : 'circles');
export function providerReady(env, provider) {
  return isMock(env) || !!env[PROVIDERS[provider]?.url];
}
export const modelAvailable = (env, model) => !!model && providerReady(env, providerOf(model));
export const providerConcurrency = (env, provider) => Math.max(1, Number(env[PROVIDERS[provider].concurrency]) || 1);

const REQUEST_TIMEOUT_MS = 150_000; // longer than CirclesAI's own upstream timeout, so we rarely give up first
const MIN_START_MS = 8_000; // don't send a request with less than this left in its turn

export class Limiter {
  constructor(max) {
    this.max = Math.max(1, max | 0);
    this.active = 0;
    this.queue = [];
  }
  async run(fn, deadlineAt = Infinity) {
    if (this.active >= this.max) await new Promise((r) => this.queue.push(r));
    this.active++;
    try {
      if (Date.now() > deadlineAt - MIN_START_MS) throw new Error('not sent: the turn ran out while waiting for the bridge');
      return await fn();
    } finally {
      this.active--;
      const next = this.queue.shift();
      if (next) next();
    }
  }
}

export function isMock(env) {
  return env.MOCK_AI === '1';
}

// Returns { text }. Throws on HTTP errors and timeouts. Deliberately not tied to the turn's deadline (see top).
export async function chat(env, model, messages) {
  const ms = REQUEST_TIMEOUT_MS;
  const P = PROVIDERS[providerOf(model)];
  const base = env[P.url];
  if (!base) throw new Error(`${P.name} is not configured (${P.url} is empty)`);
  const key = env[P.key];
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
      },
      body: JSON.stringify({
        model: model.model,
        messages,
        max_tokens: 6000, // includes hidden reasoning tokens on thinking models
        ...model.extra,
      }),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status} ${body.slice(0, 200)}`);
    }
    const j = await res.json();
    let text = j.choices?.[0]?.message?.content ?? '';
    if (Array.isArray(text)) text = text.map((c) => c.text || '').join('');
    return { text: String(text) };
  } catch (e) {
    if (e.name === 'AbortError') throw new Error(`timed out after ${Math.round(ms / 1000)}s`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// Pulls the first JSON object out of a model reply. Returns null if there isn't one.
export function extractJson(text) {
  if (!text) return null;
  const cleaned = text.replace(/```(?:json)?/gi, '');
  const start = cleaned.indexOf('{');
  if (start < 0) return null;
  // Walk forward to the matching brace, respecting strings.
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < cleaned.length; i++) {
    const c = cleaned[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) {
      try { return JSON.parse(cleaned.slice(start, i + 1)); } catch { return null; }
    }
  }
  return null;
}

// ---------- mock AI (testing only) ----------

const MOCK_LINES = [
  "I don't trust {x}, that was way too quiet.",
  "Honestly {x} seems fine to me. Let's look elsewhere.",
  "Can {x} explain that vote from yesterday?",
  "I'm town, I promise. {x} is the one dodging questions.",
  "Not sure yet. I want to hear from {x} first.",
];

// latencyMs > 0 (MOCK_LATENCY_MS) imitates the bridge: about that long per reply (+-30%); room.js then also sends
// mock calls through the one-at-a-time queue, so slow-mock games time like real ones without spending calls.
export async function mockReply(kind, optionNames, selfName, latencyMs = 0) {
  await new Promise((r) => setTimeout(r, latencyMs > 0 ? latencyMs * (0.7 + 0.6 * Math.random()) : 150 + Math.random() * 350));
  const others = optionNames.filter((n) => n !== selfName && n !== 'skip' && n !== 'no kill' && n !== 'talk more');
  const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
  const x = pick(others.length ? others : ['someone']);
  if (kind === 'debrief') {
    return { text: JSON.stringify({
      reaction: `no way ${x} was mafia the whole time`,
      guesses: optionNames.map((name) => ({ name, guess: Math.random() < 0.5 ? 'human' : 'bot', why: '(mock) gut feeling' })),
    }) };
  }
  const obj = { notes: `(mock) leaning towards ${x}.` };
  if (kind === 'speak' || kind === 'mafia_chat') obj.say = kind === 'speak' && Math.random() < 0.1 ? '' : pick(MOCK_LINES).replace('{x}', x); // speak: a pass now and then
  // Kill votes (also carried by the Mafia chat reply) are "no kill" or "talk more" (when offered) only now and then.
  const r = Math.random();
  if (kind === 'mafia_chat' || kind === 'kill') obj.target = optionNames.includes('no kill') && r < 0.1 ? 'no kill' : optionNames.includes('talk more') && r < 0.25 ? 'talk more' : x;
  else obj.target = pick(optionNames);
  return { text: JSON.stringify(obj) };
}
