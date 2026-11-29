# Mafia

A browser Mafia game for 6-10 players. Empty seats are filled with bots (LLM players from different models) that chat and play like people. Players are never told who is a bot; only the host can see it. Built on Cloudflare Workers + Durable Objects. Phone first, works on desktop.

- `/` - player page (join with a 4-letter room code, or `/?room=ABCD`)
- `/admin.html` - host page: create rooms, start games (bots fill the empty seats), and watch with spoilers, including who is a bot, their models and their private notes. While nobody has joined, "Start with bots only" (two taps) runs a game where every seat is a bot, for collecting data on the models.

Roles: Mafia (1 at 6-7 players, 2 at 8-9, 3 at 10), Doctor (can't protect the same player two nights running; a human Doctor sees last night's pick greyed out), Sheriff (can't investigate the same player twice in a game), Villagers. Qwen Flash is never dealt Sheriff (`noRoles` in `src/models.js`). Optional Vigilante (host setting, off by default, 8+ players): a town role that takes a Villager's seat and has one shot for the whole game, from Night 2 on. Each night until it's used they shoot someone or hold fire (running out of time holds fire). The Doctor's protection blocks the shot, and it's spent either way. Two players can die in one night; deaths are announced in random order with the same line, so nobody knows which was the shot. Qwen Flash is never Vigilante. The Mafia are all bots or a human side; by default a human-side team is all humans, and the host can tick models under "Allow mafia humans to partner with:" whose bots may join it. Either way each human's chance of being Mafia is Mafia count ÷ players.

- Mafia kill vote: each Mafia member votes for a target or "no kill". Most votes wins, and "no kill" wins any tie it's part of. If two targets tie, the Mafia talk and vote again. With 2+ Mafia alive they can also vote "talk more" to get another chat round before deciding; it wins any tie it's part of. Human Mafia always get that option; bot Mafia only while the living team has more bots than humans. Tie and talk-more rounds share a limit of 3 extra rounds (no "talk more" in the last one), and a tie still left then is decided at random.
- Day vote: a player is voted out only with strictly the most votes and more than "skip". If players tie for the most, everyone else gets one turn to question them, each tied player gets a last word, and everyone votes again between only them (or skip). A second tie means nobody is eliminated that day.
- Bots are dealt by model company: every ticked company gets a bot before any company gets a second, and no model gets a second bot while another ticked model is unused. For now every game also seats Claude Haiku 4.5 or Claude Sonnet 4.5 Thinking (one at random) and GPT-4.1 (`ALWAYS_SEATED` in `src/models.js`), each taking its company's first seat.
- Fake claims: in 25% of games (`FAKE_CLAIM_CHANCE` in `src/room.js`) one Mafia bot is privately told to claim Sheriff or Doctor when it helps, with made-up results; its Mafia teammates know. The host page log shows the plan (🎭).
- Players can pick pronouns in the lobby (room setting, on by default); bots get random ones.
- The host page shows a leaderboard across all finished real-bot games (per model, plus a Humans row). Mock games don't count.
- The host page also has a game archive: every finished real-bot game with its full transcript (names tagged with model and role, Mafia chat, private results, the bots' debrief and, for games from 25 Nov 2026 on, each bot's private notes), and for each model a page with everything it has said across games.
- After each real game, every bot is asked privately for its reaction to the reveal (except a bot killed on Night 1) and for each other player whether it thinks they were human or a bot (one bridge call per bot). The answers show on the host page, marked right or wrong, and in the archive. Players never see them, and they're never fed back into the bot's memory.
- Pause: the host page's Pause / Resume holds a running game between turns (nothing in progress is cut short; at night it waits for the day). With "Debug: pause the game when 3 bot requests in a row fail" ticked, the game also pauses itself after 3 failed bot requests in a row (errors, timeouts, requests that couldn't start in time), and the host page shows why. Players only see that the game is paused.
- After a game, the host can start a new round with the same players: names, bot models and the public chat history carry over, roles are dealt again, and the host can add seats (new seats get new bots).

## Project layout

| File | What it does |
|---|---|
| `src/worker.js` | Router: admin API (`/api/rooms`, `/api/models`) and WebSocket entry (`/ws/CODE`) |
| `src/room.js` | `GameRoom` Durable Object: game rules, phases, timers, per-player views, admin controls |
| `src/prompts.js` | Rules, task prompts and typing personas for the bots, plus `humanize()` |
| `src/ai.js` | OpenAI-compatible chat client, JSON extraction, concurrency limiter, mock bots |
| `src/stats.js` | Leaderboard: finished real-bot game results across all rooms (one global Durable Object) |
| `src/models.js` | The bot models shown on the admin page. **Edit the `model` names to match your provider.** |
| `public/index.html` | Player page |
| `public/admin.html` | Host page |
| `test/simulate.mjs` | Plays full games against the local server with fake humans and checks nobody sees hidden info or can tell bots from humans |

Each file starts with an "Intended behavior" comment. Update it in the same edit when behavior changes.

## Run locally

Bots talk to the CirclesAI bridge on this machine (`http://127.0.0.1:8787/v1`, set in `wrangler.toml`). That's why the game's own dev server uses port 8790.

```bash
npm install
cp .dev.vars.example .dev.vars        # set ADMIN_PASSWORD (AI_API_KEY only if your bridge checks a key)
npm run dev:mock                      # mock bots: no bridge calls
npm run dev:mock-slow                 # mock bots that answer like the bridge (~6s each, one at a time)
npm run dev                           # real bots: start the CirclesAI bridge first
# in another terminal, against dev:mock (the simulator uses the password "testpw"):
npm run test:sim -- 1 5               # 1 human + 5 bots
npm run test:sim -- 3 7
```

Open http://127.0.0.1:8790/admin.html, create a room, then join it from http://127.0.0.1:8790 in another tab.

The dev server listens on all network interfaces (`ip = "0.0.0.0"` in `wrangler.toml`), so players on the same Wi-Fi or on your Tailscale network can join from their own devices: `http://<this PC's LAN or Tailscale IP>:8790/?room=ABCD` (a Tailscale machine name works too). The first time, Windows Firewall may ask to allow it; allow Private networks only. The host page and room creation still need the admin password, and the bots' bridge calls stay on this PC.

## The CirclesAI bridge

The game calls the bridge's OpenAI-compatible `POST {AI_BASE_URL}/chat/completions`, with `Authorization: Bearer {AI_API_KEY}` only if a key is set.

- **One request at a time.** The bridge can't handle concurrent requests, so `AI_MAX_CONCURRENCY = "1"` and the game queues its own requests. Speaking is one player at a time anyway; votes and night actions ask every bot at once and they take turns at the bridge, which is why night choices get 90s by default. Day votes get at least 60s (host setting) and more when the bots need it: each round the vote time is set from typical reply times (`replyMs` in `src/models.js`), counting every seat as a bot (human seats get a stand-in model) so the timer can't hint at how many bots there are, rounded up to 30s, and fixed for the round. Bots' vote requests queue fastest model first, so a slow or stuck model only risks its own vote. Bots get 8s more than that to vote, and a vote that runs to the deadline always shows its result 8s after it. A request that can't finish within its turn's time limit is dropped and that bot times out like a human would (see below).
- **Models.** `src/models.js` lists the bridge's model ids (from `GET /v1/models`). Models that were slow in testing (15s+ per reply) are unticked by default.
- **Monthly cap.** A game makes roughly 80-150 calls (more with more players or discussion rounds). Each room has a call cap (host page, default 250); the host page shows the count and errors live.

## Other providers (Near AI, Jev)

Models can come from other OpenAI-compatible providers, each with its own queue, so their requests never wait behind the CirclesAI bridge. Each provider is a line in `PROVIDERS` in `src/ai.js` (which env vars hold its base URL, key and concurrency); its models set `provider` in `src/models.js`.

### Near AI


- Set `NEARAI_BASE_URL` in `wrangler.toml` (its OpenAI-compatible base URL) and `NEARAI_API_KEY` in `.dev.vars` / as a secret. While the URL is empty, Near AI models are hidden and never dealt.
- `NEARAI_MAX_CONCURRENCY` (default 1): raise it once you know your plan's limits.
- In `src/models.js`, the `glm53flash` entry has a placeholder model id (`TODO-near-ai-model-id`) and `chance: 0.4`. A model with a `chance` is a sometimes-guest: each game it's rolled once, and on a hit exactly one bot of it joins. Change the number to set the odds.

### Jev

- Set `JEV_BASE_URL` in `wrangler.toml` (its OpenAI-compatible base URL, usually ending in `/v1`; the game calls `{JEV_BASE_URL}/chat/completions`) and `JEV_API_KEY` in `.dev.vars` / as a secret. While the URL is empty, the Jev bot is hidden and never dealt.
- `JEV_MAX_CONCURRENCY` (default 1).
- In `src/models.js`, the `jev` entry has a placeholder model id (`TODO-jev-model-id`). It's its own company and ticked by default, so it's dealt like any other company's first bot (in most games once the URL is set). Add a `chance` to make it a sometimes-guest instead.

## AI agents in human seats

`test/agent-player.mjs` lets an AI agent (e.g. a Claude Code subagent) play a seat through the normal player view. `join CODE --agent Anthropic --label "Claude Opus 5.5 subagent"` sends a hidden flag: the host page shows it, the dealer counts that seat as Anthropic's (so there's one fewer Anthropic bot), and the leaderboard gives it its own row. Players never see it. It's still a human seat for everything else.

## Deploy

A deployed Worker runs on Cloudflare, so it can't reach `127.0.0.1`. The bridge needs a public URL:

1. Expose the bridge with a Cloudflare Tunnel: `cloudflared tunnel --url http://localhost:8787` (quick test), or a named tunnel on your own domain for something permanent.
   The tunnel URL is public, so protect it with a key (e.g. put the bridge behind something that checks a Bearer token).
2. Set `AI_BASE_URL` in `wrangler.toml` to the tunnel URL plus `/v1`.
3. Deploy:

```bash
npx wrangler login
npx wrangler secret put ADMIN_PASSWORD
npx wrangler secret put AI_API_KEY        # only if the tunnel/bridge checks a key
npm run deploy
```

## Known limits (v1)

- Day discussion is turn-based (each living player speaks once per round, in seat order). Humans can't interrupt.
- A redeploy restarts the Durable Objects. A game that was running is marked "interrupted" and the host can only end it.
- If a model fails twice in a row or is too slow for the turn's time limit, it times out under the same rules as a human: it stays quiet, its vote is a skip, a Doctor or Sheriff gets a random pick (and its private result says so), and a Mafia member's kill vote counts as "no kill". Errors show on the host page.
- Bots answer at human speed (thinking + typing time, and never sooner than about 8s into a speaking turn), so games take about as long as all-human games. Like humans, they sometimes pass in day discussion when they have nothing to add (they are told not to right after being accused or asked something); it shows as the same "stays quiet" line. While a bot's ready reply is held back for that pacing, the next bot already starts thinking (with that reply in its chat log), so the 8s floor adds little waiting.
- How convincing the bots are depends on the model. Read some games' chat before relying on it.

## License

Copyright (C) 2026 zymsbgt and contributors.

AI Mafia is free software: you can redistribute it and/or modify it under the terms of the GNU Affero General Public License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later version. See [LICENSE](LICENSE) for the full text.

If you run a modified version where other people can play it, the AGPL requires you to offer those players your modified source code.

Contributions are accepted under the same license. Each contributor keeps the copyright on their own changes.
