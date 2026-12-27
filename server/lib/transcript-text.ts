/**
 * transcript-text.ts — the text helpers a transcript fold needs: a message's text, a tool_result's text, a human turn's text, a rough token size, who wrote a
 * user turn (`turnKind`), whether a human turn is a correction. A leaf with no imports, because `/kaizen` runs it under plain `node` from
 * `plugin/lib/transcript-text.mjs` (`pnpm plugin:gen`): one copy for analyze.ts, agents.ts and kaizen.mjs, where kaizen used to carry hand copies nothing
 * checked (#617). Not `transcript.ts`'s private `contentText`, which returns the FIRST text block only — a different function under the same name.
 */

/** Finite number or 0. */
export function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

/** Text of a tool_result block (its content is itself string | block[]). */
export function toolResultText(b: any): string {
  if (typeof b.content === 'string') return b.content;
  if (Array.isArray(b.content)) {
    return b.content.map((x: any) => (x && typeof x.text === 'string' ? x.text : '')).join('');
  }
  return '';
}

/** Flatten a message.content (array of blocks | string) into plain text: text blocks and tool_result text, in order. */
export function contentText(content: any): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  let out = '';
  for (const b of content) {
    if (typeof b === 'string') out += b;
    else if (b && b.type === 'text' && typeof b.text === 'string') out += b.text;
    else if (b && b.type === 'tool_result') out += toolResultText(b);
  }
  return out;
}

/**
 * Rough token size of a text: chars ÷ 4, the usual English-and-code rule of
 * thumb. Unrounded — callers sum first and round once.
 */
export function approxTokens(text: string): number {
  return text.length / 4;
}

/** A tool_result the model saw as a failure. */
export function isErrorResult(b: any): boolean {
  return b.is_error === true || /<tool_use_error>/i.test(toolResultText(b));
}

/** Plain text of a human user turn (string content or text blocks), '' otherwise. */
export function userText(msg: any): string {
  const c = msg.content;
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  return c.map((b: any) => (b && b.type === 'text' && typeof b.text === 'string' ? b.text : '')).join('');
}

/** Context the harness puts in or around a user turn (the desktop app's project-folder notice): nobody typed it. */
const SYSTEM_REMINDER_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/g;

/** `text` without its `<system-reminder>` blocks. */
export function cutReminders(text: string): string {
  return text.replace(SYSTEM_REMINDER_RE, '');
}

/**
 * Whether a user record's text says the user stopped the turn (Esc). Claude Code writes `[Request interrupted by user]`, or the longer `… for tool use]`,
 * and nothing after it.
 */
export function isInterruptText(text: string): boolean {
  return text.trimStart().startsWith('[Request interrupted');
}

/**
 * What a user-role turn is:
 * - `typed`: a person's own words.
 * - `command`: a skill or prompt command a person ran. It opens a turn (777 of 777 were followed by one, 2026-12-24).
 * - `shell`: a `!` command. A person's act too, and the model answers it (115 of 121, 2026-12-24).
 * - `shell-output`: what that command printed.
 * - `echo`: a local command such as `/model`, or its output. It says nothing to the model and opens no turn.
 * - `notice`: an event, a hand-back or an interrupt that the harness wrote.
 * - `empty`: no text, or only reminders.
 */
export type TurnKind = 'empty' | 'command' | 'shell' | 'shell-output' | 'echo' | 'notice' | 'typed';

/**
 * A command's record holds the same three tags either way: `<command-message>` first is a skill or prompt command, `<command-name>` first a local
 * one. Bare `<command>` is left out: prompts have it, no record starts with it.
 */
const KIND_STARTS: readonly (readonly [TurnKind, RegExp])[] = [
  ['command', /^<command-(?:message|args)>/],
  ['shell', /^<bash-input>/],
  ['shell-output', /^<bash-(?:stdout|stderr)>/],
  ['echo', /^<(?:command-name>|local-command-)/],
  ['notice', /^<(?:task-notification>|agent-message|ci-monitor-event|create-pr-command|side-sessions-event)/],
  ['notice', /^Another Claude session sent a message:\s*<agent-message/]
];

/**
 * The kind of a user turn, from its text. Reminders are cut first; then only the start decides, so a person's sentence that quotes a tag stays `typed`. The
 * one list of these tags (#943): `test/guards/correction-counter.test.ts` fails on a second one.
 */
export function turnKind(text: string): TurnKind {
  const t = cutReminders(text).trimStart();
  if (!t) return 'empty';
  if (isInterruptText(t)) return 'notice';
  return KIND_STARTS.find(([, re]) => re.test(t))?.[0] ?? 'typed';
}

/**
 * Looks like the human pushing back. A keyword match, so noisy in both directions — the skill, not this heuristic, judges accuracy. Run only on
 * human-typed turns (#505): an `isMeta` record (an injected skill body says "don't" and "instead" in nearly every paragraph) or a slash-command
 * wrapper counted as pushback outnumbered real turns 193 to 8 over this machine's 150 newest transcripts (measured 2026-11-23).
 */
const CORRECTION_RE = /\b(no|nope|wrong|incorrect|not (?:what|right|correct)|actually|instead|revert|undo|don'?t|that'?s not)\b/i;
/**
 * One counter per analysis, fed the main chain's user records: true when the record is a correction this counter has not seen before. Only human-typed text
 * counts — never an `isMeta` record, nor a turn {@link turnKind} gives to anyone but a typing person. A compaction can write a prompt again under its own uuid,
 * so the key is the uuid, else the text (#869). The caller drops sidechain records and compact summaries first. The one copy of this rule:
 * `test/guards/correction-counter.test.ts`.
 */
export function createCorrectionCounter(): (rec: any) => boolean {
  const seen = new Set<string>();
  return (rec) => {
    if (rec.isMeta === true) return false;
    const text = userText(rec.message);
    if (turnKind(text) !== 'typed') return false;
    const t = cutReminders(text);
    if (!CORRECTION_RE.test(t)) return false;
    const key = typeof rec.uuid === 'string' ? rec.uuid : `text:${t}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  };
}
