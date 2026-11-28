/**
 * transcript-text.ts — the text helpers a transcript fold needs: a message's text, a tool_result's text, a human turn's text, a rough token size. A leaf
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
