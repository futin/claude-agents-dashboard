/**
 * Guards the chat drawer's keep-open rule (#434): while any composer it renders holds unsent text, Escape, the scrim and Back leave the drawer open, and
 * only ✕ closes it — the rule the job drawer already follows (#376, `docs/subsystems/chat.md` §Four ways out).
 *
 * Source assertions, because this suite has no DOM: the defect is a panel or an exit that is not wired to the rule, and each wire is one line of source.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** Nearest ancestor of `from` that holds a `package.json`. */
function findRepoRoot(from: string): string {
  let dir = from;
  for (;;) {
    if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error(`no package.json above ${from}`);
    dir = parent;
  }
}

const ROOT = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));
const read = (name: string) => fs.readFileSync(path.join(ROOT, 'client', 'src', 'components', name), 'utf8');

export function run(): number {
  let p = 0, f = 0;
  const t = (name: string, fn: () => void) => { if (test(name, fn)) p++; else f++; };
  const drawer = read('ChatDrawer.tsx');

  // What the exits do is tested mounted, in chat-drawer-components.test.ts; that no overlay wires them by hand is test/guards/overlay-exit.test.ts.
  t('ChatDrawer: the stray exits are useOverlayExit\'s, held by a draft in any panel or by a follow-up, with a box or without', () => {
    assert.match(drawer, /const holdsText = \(\): boolean => keepOpen\.current \|\| followUpNow\.current\.trim\(\) !== '';/);
    assert.match(drawer, /const strayExit = useOverlayExit\(onClose, holdsText\);/);
    assert.match(drawer, /<div className="chat-back" onClick=\{strayExit\}>/);
  });

  t('ChatDrawer: ✕ still closes unconditionally', () => {
    assert.match(drawer, /<button className="chat-x" onClick=\{onClose\} aria-label="Close">/);
  });

  t('ChatDrawer: keepOpen is the OR of one draft flag per composer and one for the set-aside note, each wired to its panel', () => {
    assert.match(drawer, /const drafts = useRef\(\{ resume: false, message: false, plan: false, question: false, aside: false \}\);/);
    assert.match(drawer, /keepOpen\.current = Object\.values\(drafts\.current\)\.some\(Boolean\);/);
    assert.match(drawer, /<QuestionPanel state=\{question\} onDraft=\{onDraft\.question\} \/>/);
    assert.match(drawer, /<PlanPanel state=\{plan\} onDraft=\{onDraft\.plan\} \/>/);
    assert.match(drawer, /<MessagePanel\s+state=\{message\} text=\{followUp\} setText=\{setFollowUp\} onAside=\{onAside\} [^>]*onDraft=\{onDraft\.message\}\s+\/>/);
    assert.match(drawer, /<ResumePanel\s+session=\{session\} text=\{followUp\} setText=\{setFollowUp\} onAside=\{onAside\} [^>]*onDraft=\{onDraft\.resume\}\s+\/>/);
    assert.match(drawer, /useEffect\(\(\) => \{ onDraft\.aside\(asides\.length > 0\); \}, \[asides, onDraft\]\);/);
  });

  t('ResumePanel reports a trimmed non-empty draft or a live take, and false on unmount', () => {
    const src = read('ResumePanel.tsx');
    assert.match(src, /const draft = text\.trim\(\) !== '' \|\| taking;/);
    assert.match(src, /useEffect\(\(\) => \{ onDraft\?\.\(draft\); return \(\) => onDraft\?\.\(false\); \}, \[draft, onDraft\]\);/);
  });

  // MessagePanel and PlanPanel stay mounted after a send, a dismiss or an expiry (they render a note, or nothing), so text no composer shows must stop
  // counting — `replyDraftHeld`, whose cases are in test/chat/pending-reply.test.ts. A plan's or a question's note of unsent text counts until Discard.
  t('MessagePanel reports a draft only while its composer shows, or a live take, and false on unmount', () => {
    const src = read('MessagePanel.tsx');
    assert.match(src, /const draft = replyDraftHeld\(pending, phase, text\) \|\| taking;/);
    assert.match(src, /useEffect\(\(\) => \{ onDraft\?\.\(draft\); return \(\) => onDraft\?\.\(false\); \}, \[draft, onDraft\]\);/);
  });

  t('PlanPanel reports a feedback draft while its composer or its unsent note shows, and false on unmount', () => {
    const src = read('PlanPanel.tsx');
    assert.match(src, /const draft = replyDraftHeld\(pending, phase, feedback\) \|\| unsent\.length > 0;/);
    assert.match(src, /useEffect\(\(\) => \{ onDraft\?\.\(draft\); return \(\) => onDraft\?\.\(false\); \}, \[draft, onDraft\]\);/);
  });

  // QuestionPanel renders a note or nothing once answered or gone, and returns early before its composer — so the report sits above those returns.
  t('QuestionPanel reports its typed Other text through questionDraftHeld, or its unsent note, above its early returns, and false on unmount', () => {
    const src = read('QuestionPanel.tsx');
    const effect = /useEffect\(\(\) => \{ onDraft\?\.\(held\); return \(\) => onDraft\?\.\(false\); \}, \[held, onDraft\]\);/;
    assert.match(src, /const held = questionDraftHeld\(pending, phase, draft\) \|\| unsent\.length > 0;/);
    assert.match(src, effect);
    assert.ok(src.search(effect) < src.indexOf('if (gone)'), 'the onDraft effect must run before the early returns');
  });

  console.log(`\n${p} passed, ${f} failed`);
  return f;
}
