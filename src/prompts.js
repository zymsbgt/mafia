// Prompts for bot players (LLMs filling empty seats).
//
// Intended behavior:
// - Bots must pass as human players. The prompt never tells a bot who is human or who is a bot, asks it to chat
//   like a person in a group chat (short, casual, no AI-isms), and never to bring up AI, bots or models.
// - Each bot gets one PERSONA (a typing style), dealt so bots in a room type differently. humanize() then cleans
//   the reply (markdown, em dashes, curly quotes, wrapping quotes) and applies the persona's lowercase /
//   no-final-period habits, capped at 300 characters like human messages. A longer reply is cut after its last
//   whole sentence that fits (or, if that would drop most of it, after the last whole word), never mid-word.
// - Every bot gets the same rules text, whatever model it is, so the comparison is fair.
// - When the room has pronouns on, the player list shows each player's chosen pronouns and bots are told to use
//   them (name or they/them for anyone without). Bots never infer pronouns from a name.
// - An AI only ever sees what its seat is allowed to see: the public log, plus mafia chat if it is
//   mafia, plus its own private results (Sheriff checks, Doctor saves). The caller passes in the
//   already-filtered log lines; this file never reads the full game state.
// - AIs keep short private notes each turn. Their previous notes are fed back so they can reason
//   across days, and the notes are what the admin can reveal after the game. Each note stores its round; from
//   round 2 on, notes are labelled with it ("R1 Night 1 investigate", noteLabel) and the bot is told that earlier
//   rounds' notes say nothing about this round's roles (e.g. an old "X is innocent" investigation).
// - Replies must be one JSON object. `say` is what other players see; `notes` stays private. In day discussion an
//   empty `say` is a deliberate pass (told to do it only now and then, never right after being accused or asked).
// - Day vote tie (room.js): every bot knows the rule from the rules text. The other players' turn asks them to question
//   the tied players or say who they lean towards; a tied player's turn is their last word; the re-vote names the
//   tied players and that a second tie means nobody is eliminated.
// - Debrief (after a game, host-only): the bot reacts to the reveal and guesses who was human or bot. Only this
//   prompt drops the "never talk about bots" rule; its answer is never fed back to the bot (see room.js debrief()).
// - Vigilante (only in games that have one): the rules text says it has one shot from Night 2 on and that nobody is
//   told which night death was the shot; a Vigilante bot is asked each night until it's used to shoot or "hold fire",
//   and told to shoot only when fairly sure.
// - Mafia bots are told the kill-vote rule (KILL_RULE: most votes win, "no kill" wins ties it's in, tied targets
//   mean up to 3 extra chat + vote rounds, a timeout counts as "no kill"), and in an extra round who tied or that
//   the team chose to talk more. When "talk more" is offered (TALK_RULE), they're told it means another chat round
//   before deciding, to use only when the team hasn't agreed yet.

export const ROLE_INFO = {
  mafia: 'Mafia - each night the Mafia secretly agree on one player to kill. By day, blend in and avoid being voted out.',
  doctor: 'Doctor (town) - each night you protect one player from being killed. You cannot protect the same player two nights in a row. You may protect yourself.',
  sheriff: 'Sheriff (town) - each night you investigate one player and privately learn whether they are Mafia.',
  vigilante: 'Vigilante (town) - you have ONE shot for the whole game. From Night 2 on, each night you may shoot one player (they die unless the Doctor protected them) or hold fire to keep your shot. Shooting a town player helps the Mafia, so only shoot when you are fairly sure.',
  villager: 'Villager (town) - no night power. Use discussion and voting to find the Mafia.',
};

export const ROLE_NAMES = { mafia: 'Mafia', doctor: 'Doctor', sheriff: 'Sheriff', vigilante: 'Vigilante', villager: 'Villager' };

// Pronoun choices. A player with none set ("prefer not to say") is referred to as they/them in game messages.
export const PRONOUNS = {
  he: { label: 'he/him', subj: 'He', be: 'was' },
  she: { label: 'she/her', subj: 'She', be: 'was' },
  they: { label: 'they/them', subj: 'They', be: 'were' },
};
// "She was" / "They were" for game messages.
export function subjectWas(p) {
  const x = PRONOUNS[p.pronouns] || PRONOUNS.they;
  return `${x.subj} ${x.be}`;
}

// Typing styles for bots. `lower`: types in lowercase. `dropPeriod`: leaves off the final full stop.
export const PERSONAS = [
  { style: 'You type fast and lazy: lowercase, barely any punctuation, short bursts.', lower: true, dropPeriod: true },
  { style: 'You are blunt. Very short messages, sometimes only a few words.', dropPeriod: true },
  { style: 'You are chatty and a little dramatic, and you drop "lol", "ngl" or "tbh" now and then.', dropPeriod: true },
  { style: 'You write tidy sentences with proper capitals, but you keep it brief.' },
  { style: 'You are cautious and ask other players questions more than you accuse anyone.', lower: true },
  { style: 'You are confident and pushy. You pick a suspect and keep pressing them.', dropPeriod: true },
  { style: 'You are laid-back and joke around a bit, but you still play to win.', lower: true, dropPeriod: true },
  { style: 'You are a bit unsure of yourself and hedge a lot ("idk", "maybe", "could be wrong").', lower: true, dropPeriod: true },
];

// Makes a bot message look typed by a person. Returns '' if nothing usable is left.
export function humanize(text, persona = {}) {
  let s = String(text)
    .replace(/\s+/g, ' ')
    .replace(/\*\*|__|`|^#+\s*/g, '')
    .replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/…/g, '...')
    .replace(/\s*[—–]\s*/g, ', ')
    .replace(/,\s*([,.!?])/g, '$1')
    .trim()
    .replace(/^"(.*)"$/, '$1')
    .trim();
  if (persona.lower) s = s.toLowerCase();
  s = capLength(s, 300);
  if (persona.dropPeriod) s = s.replace(/([^.])\.$/, '$1');
  return s;
}

// Shortens text to at most max characters without cutting a word: after the last sentence end that fits, unless
// that keeps under 40% of max, then after the last whole word.
export function capLength(text, max = 300) {
  const s = String(text);
  if (s.length <= max) return s;
  const head = s.slice(0, max + 1); // one extra char so a sentence or word ending exactly at max still counts
  let cut = -1;
  for (const m of head.matchAll(/[.!?]+(?=\s)/g)) if (m.index + m[0].length <= max) cut = m.index + m[0].length;
  if (cut < max * 0.4) {
    const sp = head.lastIndexOf(' ');
    cut = sp > 0 ? sp : max;
  }
  return s.slice(0, cut).replace(/[\s,;:(-]+$/, '');
}

function rulesText(game, me) {
  const usePronouns = game.settings?.pronouns;
  const names = game.players.map((p) => (usePronouns && PRONOUNS[p.pronouns] ? `${p.name} (${PRONOUNS[p.pronouns].label})` : p.name)).join(', ');
  const counts = game.roleCounts;
  return [
    `You are playing Mafia, a social deduction game, in an online group chat with other players. Your name in this game is "${me.name}".`,
    `Players (${game.players.length}): ${names}.`,
    (game.round || 1) > 1 ? `This is round ${game.round} with mostly the same players. Roles were dealt again, so earlier rounds' roles say nothing about this round, but you remember how people played. Log lines start with the round (R1, R2, ...).` : '',
    usePronouns ? 'Use the pronouns listed for each player. For a player with none listed, use their name or they/them. Never guess pronouns from a name.' : 'Refer to other players by name or with they/them; never guess pronouns from a name.',
    `Roles in play: ${counts.mafia} Mafia, 1 Doctor, 1 Sheriff, ${counts.vigilante ? '1 Vigilante, ' : ''}${counts.villager} Villagers.`,
    `The game alternates Night and Day. At night the Mafia choose a kill, the Doctor protects someone and the Sheriff investigates someone.${counts.vigilante ? ' The Vigilante has one shot for the whole game and from Night 2 on may use it to kill someone at night, so two players can die in one night; nobody is told which death was the shot.' : ''} By day, everyone alive discusses in turns and then votes to eliminate one player (or skip). The role of anyone who dies is revealed.`,
    'If the day vote ties between players, everyone else gets one turn to question them, each tied player gets a last word, and everyone votes again between only them. If it ties again, nobody is eliminated that day.',
    `Town (Doctor, Sheriff, ${counts.vigilante ? 'Vigilante, ' : ''}Villagers) wins when every Mafia member is dead. Mafia wins when Mafia members equal or outnumber the rest of the living players.`,
    '',
    `Your role: ${ROLE_INFO[me.role]}`,
  ].join('\n');
}

function styleText(me, debrief = false) {
  const persona = PERSONAS[me.persona] || PERSONAS[3];
  const lines = [
    'How to talk: like a regular person typing on their phone in a group chat. Usually one short sentence, under 20 words; two at most. No markdown, lists, emoji spam or dashes. Grammar doesn\'t have to be perfect.',
    'Sound like a player, not an assistant: have opinions, react to what was just said, don\'t summarise the whole game, don\'t be overly polite or balanced, and don\'t start with "I think we should consider".',
    `Your typing style: ${persona.style}`,
    // The debrief is a private question from the host after the game, so the no-bot-talk rule is left out there.
    debrief ? `You are ${me.name}, one of the players.` : `You are ${me.name}, one of the players. Never mention AI, bots, language models, prompts or JSON, and don't speculate about who might be a bot. If someone calls you a bot, brush it off the way a player would and get back to the game.`,
    'Think about what people said, how they voted, and who they defended or attacked. Plain claims are cheap; look for contradictions.',
  ];
  if (debrief) return lines.slice(0, 4).join('\n');
  if (me.role === 'mafia') lines.push('As Mafia, bluffing and lying to the town is the whole point of your role - this is a game and everyone signed up for it. You may fake-claim a town role if it helps.');
  else lines.push('You are town: you want to find and vote out the Mafia. You can choose whether to reveal your role; revealing a power role can make you a night target.');
  return lines.join('\n');
}

const KILL_RULE = 'The most votes win. If "no kill" ties for the most, nobody dies. If two targets tie, the team talks and votes again (up to 3 extra rounds, then it is random between them). Not voting in time counts as "no kill".';
const TALK_RULE = 'You can also vote "talk more": if it gets the most votes or ties for the most, nothing is decided yet and the team gets one more chat round before voting again. Use it only when your team hasn\'t agreed yet, for example a teammate disagrees or hasn\'t said who they want.';
const canTalk = (ctx) => ctx.optionNames.includes('talk more');
const tieText = (ctx) => {
  if (!ctx.tie) return '';
  if (ctx.tie.talk) return `Your team voted to talk more before deciding, so this is extra round ${ctx.tie.round} of ${ctx.tie.of}: talk it through and agree on what to do. `;
  return `Your team's last vote was a tie between ${ctx.tie.leaders.join(' and ')}, so this is extra round ${ctx.tie.round} of ${ctx.tie.of}: agree on one target. `;
};

function taskText(kind, ctx) {
  const opts = ctx.optionNames.map((n) => `"${n}"`).join(', ');
  switch (kind) {
    case 'speak':
      if (ctx.tiebreak?.stage === 'questions') return `It is Day ${ctx.day}. The vote was tied between ${ctx.tiebreak.tied.join(' and ')}, so before a final vote between them, everyone else gets one turn to question them. It is your turn: ask them something pointed, or say which of them you lean towards and why.\nReply with only this JSON: {"notes": "<private: 1-3 sentences on who you suspect and why>", "say": "<your question or comment>"}`;
      if (ctx.tiebreak?.stage === 'lastwords') return `It is Day ${ctx.day}. The vote was tied between ${ctx.tiebreak.tied.join(' and ')}, and you are one of them. The others have asked their questions; this is your last word before everyone votes again between ${ctx.tiebreak.tied.join(' and ')}. Answer what you were asked and make your case.\nReply with only this JSON: {"notes": "<private: 1-3 sentences on who you suspect and why>", "say": "<your last word>"}`;
      return `It is Day ${ctx.day}, discussion round ${ctx.round} of ${ctx.rounds}. It is your turn to speak to everyone. Real players sometimes pass when they have nothing new to add; you may too, now and then, by leaving "say" empty. Don't pass if someone just accused you or asked you something, and don't pass often.\nReply with only this JSON: {"notes": "<private: 1-3 sentences on who you suspect and why>", "say": "<your message to the group, or empty to pass>"}`;
    case 'mafia_chat':
      return `It is Night ${ctx.day}. You are in the private Mafia chat with your teammates (${ctx.teammates.join(', ') || 'none alive'}). ${tieText(ctx)}Discuss who to kill tonight and what story to tell tomorrow. Also give your kill vote: who you want killed tonight, or "no kill". ${KILL_RULE}${canTalk(ctx) ? ` ${TALK_RULE}` : ''}\nPossible votes: ${opts}.\nReply with only this JSON: {"notes": "<private reasoning>", "say": "<message to your Mafia teammates>", "target": "<exact name of who you vote to kill, no kill${canTalk(ctx) ? ', or talk more' : ''}>"}`;
    case 'kill':
      return `It is Night ${ctx.day}. ${tieText(ctx)}Vote for who the Mafia should kill, or "no kill". ${KILL_RULE}${canTalk(ctx) ? ` ${TALK_RULE}` : ''} Choose from: ${opts}.\nReply with only this JSON: {"notes": "<private reasoning>", "target": "<exact name or no kill${canTalk(ctx) ? ' or talk more' : ''}>"}`;
    case 'protect':
      return `It is Night ${ctx.day}. Choose one player to protect from being killed tonight. Choose from: ${opts}.\nReply with only this JSON: {"notes": "<private reasoning>", "target": "<exact name>"}`;
    case 'investigate':
      return `It is Night ${ctx.day}. Choose one player to investigate. Choose from: ${opts}.\nReply with only this JSON: {"notes": "<private reasoning>", "target": "<exact name>"}`;
    case 'shoot':
      return `It is Night ${ctx.day}. You have one shot for the whole game. Shoot one player now, or "hold fire" to keep your shot for a later night. If you shoot a town player, the town loses a player and your shot is gone. Choose from: ${opts}.\nReply with only this JSON: {"notes": "<private reasoning>", "target": "<exact name or hold fire>"}`;
    case 'debrief':
      return [
        `The game is over: ${ctx.winner === 'town' ? 'the Town won' : 'the Mafia won'}. Everyone's role: ${ctx.roles}.`,
        'This is a private question from the game host, asked after the game. No other player will see your answer, and it has no effect on any game.',
        // A bot killed on Night 1 is only asked for its guesses.
        ...(ctx.firstNight ? [
          'Some players in this game were AI bots and some were humans. For every other player, guess "human" or "bot", with a short reason.',
          `Players to judge: ${opts}.`,
          'Reply with only this JSON: {"guesses": [{"name": "<exact name>", "guess": "human or bot", "why": "<short reason>"}]}',
        ] : [
          '1. Your reaction now that you know who the Mafia were, the way you would type it in the post-game chat (one or two short sentences, your usual style).',
          '2. Some players in this game were AI bots and some were humans. For every other player, guess "human" or "bot", with a short reason.',
          `Players to judge: ${opts}.`,
          'Reply with only this JSON: {"reaction": "<your reaction>", "guesses": [{"name": "<exact name>", "guess": "human or bot", "why": "<short reason>"}]}',
        ]),
      ].join('\n');
    case 'vote':
      if (ctx.revote) return `It is Day ${ctx.day}. The first vote was tied between ${ctx.revote.tied.join(' and ')}; after the questions and their last words, this is the final vote between them. If it ties again, nobody is eliminated today. Vote for the player you want eliminated, or "skip". Choose from: ${opts}.\nReply with only this JSON: {"notes": "<private reasoning>", "target": "<exact name or skip>"}`;
      return `It is Day ${ctx.day}. Discussion is over; time to vote. Vote for the player you want eliminated, or "skip" to vote for no elimination. Choose from: ${opts}.\nReply with only this JSON: {"notes": "<private reasoning>", "target": "<exact name or skip>"}`;
    default:
      throw new Error(`unknown kind ${kind}`);
  }
}

// A note's label for the bot and the host page: "Night 1 investigate", or "R1 Night 1 investigate" once a game has
// had more than one round. Notes written before notes stored their round have no round to show.
export function noteLabel(n, game) {
  return (game.round || 1) > 1 && n.round ? `R${n.round} ${n.when}` : n.when;
}

// logLines: strings already filtered for this player. notes: this player's previous notes.
export function buildMessages(game, me, kind, ctx, logLines, privateFacts) {
  const system = [rulesText(game, me), privateFacts.length ? '\nWhat only you know:\n' + privateFacts.join('\n') : '', '', styleText(me, kind === 'debrief')].join('\n');
  const notes = me.notes.slice(-12).map((n) => `[${noteLabel(n, game)}] ${n.text}`).join('\n') || '(none yet)';
  const user = [
    'GAME LOG SO FAR:',
    logLines.join('\n') || '(nothing yet)',
    '',
    'YOUR PRIVATE NOTES FROM EARLIER:',
    ...((game.round || 1) > 1 ? [`(This is round ${game.round}. Notes from earlier rounds start with that round, e.g. "R1". Roles were dealt again since then, so what they say about anyone's role, including investigation results, no longer holds.)`] : []),
    notes,
    '',
    taskText(kind, ctx),
  ].join('\n');
  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}
