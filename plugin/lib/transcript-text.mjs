/**
 * transcript-text.ts — the text helpers a transcript fold needs: a message's text, a tool_result's text, a human turn's text, a rough token size, whether a
 * human turn is a correction. A leaf
 * with no imports, because `/kaizen` runs it under plain `node` from `plugin/lib/transcript-text.mjs` (`pnpm plugin:gen`): one copy for analyze.ts,
 * agents.ts and kaizen.mjs, where kaizen used to carry hand copies nothing checked (#617). Not `transcript.ts`'s private `contentText`, which returns the
 * FIRST text block only — a different function under the same name.
 */
/** Finite number or 0. */
export function num(v) {
    return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}
/** Text of a tool_result block (its content is itself string | block[]). */
export function toolResultText(b) {
    if (typeof b.content === 'string')
        return b.content;
    if (Array.isArray(b.content)) {
        return b.content.map((x) => (x && typeof x.text === 'string' ? x.text : '')).join('');
    }
    return '';
}
/** Flatten a message.content (array of blocks | string) into plain text: text blocks and tool_result text, in order. */
export function contentText(content) {
    if (typeof content === 'string')
        return content;
    if (!Array.isArray(content))
        return '';
    let out = '';
    for (const b of content) {
        if (typeof b === 'string')
            out += b;
        else if (b && b.type === 'text' && typeof b.text === 'string')
            out += b.text;
        else if (b && b.type === 'tool_result')
            out += toolResultText(b);
    }
    return out;
}
/**
 * Rough token size of a text: chars ÷ 4, the usual English-and-code rule of
 * thumb. Unrounded — callers sum first and round once.
 */
export function approxTokens(text) {
    return text.length / 4;
}
/** A tool_result the model saw as a failure. */
export function isErrorResult(b) {
    return b.is_error === true || /<tool_use_error>/i.test(toolResultText(b));
}
/** Plain text of a human user turn (string content or text blocks), '' otherwise. */
export function userText(msg) {
    const c = msg.content;
    if (typeof c === 'string')
        return c;
    if (!Array.isArray(c))
        return '';
    return c.map((b) => (b && b.type === 'text' && typeof b.text === 'string' ? b.text : '')).join('');
}
/**
 * Looks like the human pushing back. A keyword match, so noisy in both directions — the skill, not this heuristic, judges accuracy. Run only on
 * human-typed turns (#505): an `isMeta` record (an injected skill body says "don't" and "instead" in nearly every paragraph) or a slash-command
 * wrapper counted as pushback outnumbered real turns 193 to 8 over this machine's 150 newest transcripts (measured 2026-11-23).
 */
const CORRECTION_RE = /\b(no|nope|wrong|incorrect|not (?:what|right|correct)|actually|instead|revert|undo|don'?t|that'?s not)\b/i;
/** Records the harness writes as user turns — a slash command's wrapper, a CI-monitor or side-session event, a PR command: not the human pushing back. */
const HARNESS_TURN_RE = /<command-(?:name|message)>|<ci-monitor-event|<create-pr-command|<side-sessions-event/;
/** An injected reminder riding in front of a human turn (the desktop app's project-folder notice): its prose is the harness's, so it is cut first. */
const SYSTEM_REMINDER_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/g;
/**
 * One counter per analysis, fed the main chain's user records: true when the record is a correction this counter has not seen before. Only human-typed text
 * counts — never an `isMeta` record, a harness-written turn, a task-notification, an `<agent-message>` hand-back (a subagent's report, not the user), or the
 * `<system-reminder>` blocks in front of a typed turn. A compaction can write a prompt again under its own uuid, so the key is the uuid, else the text
 * (#869). The caller drops sidechain records and compact summaries first. The one copy of this rule: `test/guards/correction-counter.test.ts`.
 */
export function createCorrectionCounter() {
    const seen = new Set();
    return (rec) => {
        if (rec.isMeta === true)
            return false;
        const t = userText(rec.message).replace(SYSTEM_REMINDER_RE, '');
        if (!t || t.includes('<task-notification>') || t.includes('<agent-message') || HARNESS_TURN_RE.test(t) || !CORRECTION_RE.test(t))
            return false;
        const key = typeof rec.uuid === 'string' ? rec.uuid : `text:${t}`;
        if (seen.has(key))
            return false;
        seen.add(key);
        return true;
    };
}
