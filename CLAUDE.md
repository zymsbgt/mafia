# AI Mafia - notes for Claude Code

- Purpose: a multiplayer Mafia game where bots (LLM players) fill empty seats and pass as human players. Only the host can ever tell who is a bot; players must not be able to, not even after the game or by reading the WebSocket traffic. Fairness between models and "the bots couldn't have cheated" matter more than polish.
- The server is authoritative. Anything a player shouldn't know (roles, who's a bot, models, Mafia chat, private results, bot notes) must never reach their browser. Watch for indirect tells too: id formats, timing, turn deadlines, lobby counts, wording. `viewFor()` in `src/room.js` is the only place that builds what a client gets. `test/simulate.mjs` checks this. Run it after any change to game logic or views.
- Every source file starts with an "Intended behavior" comment. Update it in the same edit that changes the behavior.
- Mobile conventions: 16px input font (stops iOS focus zoom), touch targets at least 44px (Apple HIG), no alert()/confirm()/prompt() (use in-page confirmation, like the two-tap buttons on the host page).
- Bots use the user's local CirclesAI bridge (OpenAI-compatible, `http://127.0.0.1:8787/v1`), not OpenRouter. It handles only one request at a time and there's a monthly call cap, so keep `AI_MAX_CONCURRENCY` at 1 and don't burn real calls on tests without asking. The game's dev server is on 8790 because the bridge owns 8787.
- Providers: each model has a `provider` (CirclesAI bridge, or Near AI once `NEARAI_BASE_URL` is set) and each provider has its own request queue per room. Models with a `chance` join at most once per game.
- An AI agent can play a human seat via `test/agent-player.mjs` (only the player view). When the user asks for a subagent player, it must not read game files, server state or the host page; start it with `--agent Anthropic`.
- Test loop: `npm run dev:mock`, then `npm run test:sim -- <humans> <bots>` (`dev:mock-slow` for bridge-like timing).
