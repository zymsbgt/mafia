// The bot models the admin can pick from when creating a room.
//
// Intended behavior:
// - `key` is our own stable id (stored in game state, never sent to players).
// - `model` is the exact model id sent to the CirclesAI bridge. These are the ids its /v1/models listed on
//   2026-11-23 (the ":search" and ":deep-research" variants are left out on purpose: they're slow and not
//   needed for chat). Qwen 3 Max was removed from the bridge as non-functional. Qwen Plus and Qwen Flash were
//   benchmarked at ~4s per reply (2026-11-23) but played poorly (2026-11-24: their town votes hit Mafia 0 of 8 and
//   1 of 7 times, below random), so they're off by default. Qwen 3.5 Plus (qwen3.5-plus, ~30s per reply in an
//   early benchmark) is on by default as a trial in their place. If the bridge renames or drops a model, change it here.
// - `company` groups models by who makes them. Bots are dealt so every ticked company gets a bot before any
//   company gets a second one, and no model gets a second bot while another ticked model is unused (see dealModels
//   in room.js).
// - `provider` (default "circles") picks who serves the model: "circles" = the CirclesAI bridge, "nearai" = Near AI
//   (see PROVIDERS in ai.js). Models of a provider that isn't configured are hidden and never dealt.
// - `chance` (optional, 0-1) makes a model a sometimes-guest: each game it's rolled once; on a hit exactly ONE bot
//   of it joins (before the normal deal), on a miss none. Such models stay out of the company rotation, so they
//   never appear twice. A bot kept from an earlier round stays.
// - `extra` is merged into the chat-completions request body as-is. Empty for the bridge.
// - `noRoles` (optional) lists power roles the model is never dealt. Its Mafia/town odds don't change; the role
//   just goes to another town player. Qwen Flash is never Sheriff (2026-11-24: as Sheriff it cleared a player, then
//   argued for and voted out that same player), and never Vigilante (a one-shot kill needs the same care).
// - `replyMs` is the model's typical reply time at the bridge, a bit above its median over past rooms' host timing
//   tables (2026-11-25, 12 rooms; Qwen 3.5 Plus raised to 70s on 2026-11-26 after a game where its answers had a 68s
//   median, Qwen 3.5 Plus Thinking a guess). Day votes get enough time
//   for every bot's vote to get through the queue (room.js voteSeconds). Update it when a model gets faster or slower.
// - `enabledByDefault` only pre-ticks the checkbox on the admin page. Models that took 15s+ per reply in
//   testing are off by default, because the bridge answers one request at a time (Qwen 3.5 Plus is the exception,
//   on trial; see above). Models that played poorly are off by default too (Qwen Plus, Qwen Flash).
export const MODELS = [
  { key: 'gpt55',        label: 'GPT-5.5',                    model: 'gpt-5.5',                    company: 'OpenAI',    extra: {}, enabledByDefault: true, replyMs: 6500 },
  { key: 'gpt41',        label: 'GPT-4.1',                    model: 'gpt-4.1',                    company: 'OpenAI',    extra: {}, enabledByDefault: true, replyMs: 5000 },
  { key: 'gpt52t',       label: 'GPT-5.2 Thinking',           model: 'gpt-5.2-thinking',           company: 'OpenAI',    extra: {}, enabledByDefault: true, replyMs: 10000 },
  { key: 'gem3flash',    label: 'Gemini 3 Flash',             model: 'gemini-3-flash-preview',     company: 'Google',    extra: {}, enabledByDefault: true, replyMs: 10000 },
  { key: 'gem31pro',     label: 'Gemini 3.1 Pro',             model: 'gemini-3.1-pro-preview',     company: 'Google',    extra: {}, enabledByDefault: true, replyMs: 12000 },
  { key: 'gem3pro',      label: 'Gemini 3 Pro Thinking',      model: 'gemini-3-pro-thinking',      company: 'Google',    extra: {}, enabledByDefault: true, replyMs: 12500 },
  { key: 'sonnet45',     label: 'Claude Sonnet 4.5',          model: 'claude-sonnet-4-5',          company: 'Anthropic', extra: {}, enabledByDefault: true, replyMs: 7500 },
  { key: 'haiku45',      label: 'Claude Haiku 4.5',           model: 'claude-haiku-4-5',           company: 'Anthropic', extra: {}, enabledByDefault: true, replyMs: 5500 },
  { key: 'dschat',       label: 'DeepSeek Chat',              model: 'deepseek-chat',              company: 'DeepSeek',  extra: {}, enabledByDefault: true, replyMs: 4500 },
  { key: 'dsr',          label: 'DeepSeek Reasoner',          model: 'deepseek-reasoner',          company: 'DeepSeek',  extra: {}, enabledByDefault: true, replyMs: 8500 },
  { key: 'sonnet45t',    label: 'Claude Sonnet 4.5 Thinking', model: 'claude-sonnet-4-5-thinking', company: 'Anthropic', extra: {}, enabledByDefault: true, replyMs: 19000 },
  { key: 'qwenplus',     label: 'Qwen Plus',                  model: 'qwen-plus',                  company: 'Alibaba',   extra: {}, enabledByDefault: false, replyMs: 4500 },
  { key: 'qwenflash',    label: 'Qwen Flash',                 model: 'qwen-flash',                 company: 'Alibaba',   extra: {}, enabledByDefault: false, noRoles: ['sheriff', 'vigilante'], replyMs: 4000 },
  { key: 'qwen35plus',   label: 'Qwen 3.5 Plus',              model: 'qwen3.5-plus',               company: 'Alibaba',   extra: {}, enabledByDefault: true, replyMs: 70000 },
  { key: 'qwen35t',      label: 'Qwen 3.5 Plus Thinking',     model: 'qwen3.5-plus-thinking',      company: 'Alibaba',   extra: {}, enabledByDefault: false, replyMs: 60000 },
  // Near AI. Hidden until NEARAI_BASE_URL is set. TODO: put the real Near AI model id here, and the chance you want.
  { key: 'glm53flash',   label: 'GLM 5.3 Flash',              model: 'TODO-near-ai-model-id',      company: 'Zhipu', provider: 'nearai', chance: 0.4, extra: {}, enabledByDefault: true, replyMs: 10000 },
  // Jev, also on Near AI (shares its queue with GLM). Hidden until NEARAI_BASE_URL is set. Its own company, so when ticked
  // it's dealt like any other company's first bot. TODO: put Near AI's model id for Jev here, and set replyMs once it has
  // played (10s is a guess).
  { key: 'jev',          label: 'Jev',                        model: 'TODO-near-ai-jev-model-id',  company: 'Jev',   provider: 'nearai', extra: {}, enabledByDefault: true, replyMs: 10000 },
];

// Always-seated groups: every game gets exactly one bot from each group (a random ticked model in it), before the
// normal deal, which counts it for its company (so it takes that company's first seat, not an extra one). A group
// with no ticked model is skipped, and so is a group that already has a bot kept from an earlier round. The deal may
// still add the group's other model later, like any other. Added 2026-11-24 to collect more data on Claude Haiku 4.5
// / Claude Sonnet 4.5 Thinking and on GPT-4.1. Empty the list to go back to a plain deal.
export const ALWAYS_SEATED = [['haiku45', 'sonnet45t'], ['gpt41']];

export function modelByKey(key) {
  return MODELS.find((m) => m.key === key) || null;
}
