/**
 * `JobDrawer` mounted in a browser: Escape, the backdrop and Back close a clean drawer and leave a dirty one open with its edits, a refused Back re-arms
 * the history entry so the next one is still caught, and a job gone from the poll closes a clean drawer but keeps a dirty one with Save off (#434) —
 * on its own and inside `RoutinesView`, whose poll is what drops the job. After a disk change, a Reload that fails says so and keeps the edits (#859).
 * While a save is out no field takes input, and what the form holds outside the text (a tool name not added, Weekly without a day) turns Save off (#945).
 * A save or delete answered after its drawer was left closes no other drawer, and its failure is in the page note under the job's name (#1013).
 * A reply with its secrets hidden is read-only until a token that may write is entered (#1009).
 * In New job each kind keeps its own text while the drawer is open. Clearing the Timeout amount keeps its unit, and the delete question promises nothing about another machine (#860).
 */
import assert from 'node:assert';

import { act, createElement as h } from 'react';

import { $, click, installDom, json, keyDown, render, test, typeInto, type Dom, type Mounted } from '../client-dom.js';
import { health } from '../visual/fixtures/health.js';
import { pins } from '../visual/fixtures/pins.js';
import { routineRuns, routines } from '../visual/fixtures/routines.js';
import { jobTemplate } from '../../client/src/lib/routines.js';
import type { RoutineCtl } from '../../client/src/components/routines/ctl.js';
import type { RoutineWriteResult } from '../../client/src/hooks/useRoutineWrite.js';
import type { RoutineJobRow, RoutinesResponse } from '../../shared/types.js';

const ROW: RoutineJobRow = routines.jobs.find(j => j.name === 'nightly-sync')!;
const EDITED = ROW.text + 'one more line\n';
const GONE_TEXT = 'gone on disk';

function mkCtl(over: Partial<RoutineCtl> = {}): RoutineCtl {
  const none = () => {};
  return {
    now: new Date(), machine: 'mac', dir: routines.dir, owner: true, locked: false, busy: new Set(), days: 7, phone: false, pins: [],
    permission: { mode: 'auto', ceiling: 'auto' },
    runNow: none, stop: none, toggle: none, openSession: async () => null, edit: none, reveal: none, copyLabel: none, allRuns: none,
    ...over
  };
}

export async function run(): Promise<number> {
  console.log('\n=== job drawer component ===\n');
  const dom: Dom = installDom();
  const { default: JobDrawer } = await import('../../client/src/components/routines/JobDrawer.js');
  const { answerTokenStore } = await import('../../client/src/lib/answerToken.js');
  const { default: RoutinesView } = await import('../../client/src/components/routines/RoutinesView.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  // `armBackClose` pushes its entry, and `history.back()` lands its popstate, on later real macrotasks: wait them out inside `act`.
  const wait = (ms = 20) => act(async () => { await new Promise(r => setTimeout(r, ms)); });
  const back = async () => { await act(async () => { window.history.back(); }); await wait(); };

  // One store for the whole process: a suite that ran before may have left its token in it.
  answerTokenStore.set('');

  let listing: RoutinesResponse = routines;
  /** Answers a PUT, POST or DELETE of a job; the tests of late replies set it. */
  let write: () => unknown = () => json({}, 404);
  let file: () => unknown = () => ({ name: ROW.name, text: ROW.text, mtimeMs: ROW.mtimeMs });
  /** The `Authorization` header of every GET of the job's file, null for none. */
  const fileReads: Array<string | null> = [];
  dom.onFetch((url, init) => {
    if (url === `/api/routines/${ROW.name}` && (init?.method ?? 'GET') === 'GET') fileReads.push(new Headers(init?.headers).get('Authorization'));
    if (url === '/api/routines') return listing;
    if (url.startsWith('/api/routines/runs')) return routineRuns;
    if (url === '/api/routines/validate' && init?.method === 'POST') return { errors: [], summary: 'daily at 03:00', nextAt: null };
    if (url === `/api/routines/${ROW.name}`) return init?.method === 'PUT' || init?.method === 'DELETE' ? write() : file();
    if (url === '/api/health') return health;
    if (url === '/api/pins') return pins;
    return new Response('{}', { status: 404 });
  });

  const send = async (): Promise<RoutineWriteResult> => ({ ok: false, status: 0, body: undefined, failure: 'not expected in this suite' });
  type Props = { gone?: boolean; ctl?: RoutineCtl; row?: RoutineJobRow; confirmDelete?: boolean };

  /** Mounts the edit drawer on the nightly-sync row; `closes()` reads how many times `onClose` ran. The one `onClose` identity spans rerenders. */
  const mount = async (first: Props = {}): Promise<{ m: Mounted; closes: () => number; rerender(props: Props): Promise<void> }> => {
    let n = 0;
    const onClose = () => { n++; };
    const el = (props: Props = {}) => h(JobDrawer, {
      mode: 'edit', row: props.row ?? ROW, confirmDelete: props.confirmDelete ?? false, existing: [ROW.name], ctl: props.ctl ?? mkCtl(), send, onClose, onLateFailure: () => {}, gone: props.gone ?? false
    });
    const m = await render(el(first));
    await wait();
    return { m, closes: () => n, rerender: props => m.rerender(el(props)) };
  };
  /** Unmount, then let the `back()` that spends a still-live entry land, so the next mount's push does not wait behind it. */
  const drop = async (m: Mounted) => { await m.unmount(); await wait(); };
  const ta = (root: ParentNode) => $<HTMLTextAreaElement>(root, '.rtn-ta');
  const fileView = async (root: ParentNode) => {
    const btn = [...root.querySelectorAll<HTMLButtonElement>('.seg button')].find(b => b.textContent === 'File');
    if (!btn) throw new Error('no File button');
    await click(btn);
  };
  const dirty = async (root: ParentNode) => {
    await fileView(root);
    await typeInto(ta(root), EDITED);
    assert.ok(root.querySelector('.git-chip.amber') !== null, 'the unsaved chip shows');
  };
  const goneWarning = (root: ParentNode) => (root.textContent ?? '').includes(GONE_TEXT);
  const primary = (root: ParentNode) => $<HTMLButtonElement>(root, '.rtn-primary');

  const gestures: Array<[string, (m: Mounted) => Promise<void>]> = [
    ['Escape', () => keyDown(document.body, 'Escape')],
    ['backdrop', m => click($(m.container, '.rtn-back'))],
    ['Back', () => back()]
  ];

  try {
    tally(await test('a clean edit drawer closes on Escape, on a backdrop click and on Back', async () => {
      for (const [label, gesture] of gestures) {
        const { m, closes } = await mount();
        assert.ok(m.container.querySelector('.git-chip.amber') === null, `${label}: the drawer starts clean`);
        await gesture(m);
        assert.strictEqual(closes(), 1, label);
        await drop(m);
      }
    }));

    tally(await test('a dirty edit drawer stays open on Escape, on a backdrop click and on Back, with the typed text kept', async () => {
      for (const [label, gesture] of gestures) {
        const { m, closes } = await mount();
        await dirty(m.container);
        await gesture(m);
        assert.strictEqual(closes(), 0, label);
        assert.strictEqual(ta(m.container).value, EDITED, label);
        await drop(m);
      }
    }));

    tally(await test('a click inside the drawer closes neither a clean nor a dirty drawer', async () => {
      const { m, closes } = await mount();
      await click($(m.container, '.rtn-dtitle'));
      assert.strictEqual(closes(), 0, 'clean');
      await dirty(m.container);
      await click($(m.container, '.rtn-dtitle'));
      assert.strictEqual(closes(), 0, 'dirty');
      await drop(m);
    }));

    tally(await test('a refused Back re-arms the history entry: two Backs keep a dirty drawer, and once the text is put back the next Back closes it', async () => {
      const { m, closes } = await mount();
      await dirty(m.container);
      await back();
      assert.strictEqual(closes(), 0, 'first Back');
      assert.deepStrictEqual(window.history.state, { chatDrawer: true }, 'the refused Back pushed a fresh entry');
      await back();
      assert.strictEqual(closes(), 0, 'second Back');
      await typeInto(ta(m.container), ROW.text);
      assert.ok(m.container.querySelector('.git-chip.amber') === null, 'clean again');
      await back();
      assert.strictEqual(closes(), 1, 'Back on the restored text');
      await drop(m);
    }));

    tally(await test('gone from the poll: a clean drawer closes; a dirty one stays with Save off and the gone-on-disk warning', async () => {
      const clean = await mount();
      await clean.rerender({ gone: true });
      assert.strictEqual(clean.closes(), 1, 'clean');
      await drop(clean.m);

      const d = await mount();
      await dirty(d.m.container);
      assert.strictEqual(primary(d.m.container).disabled, false, 'Save is on before the job goes');
      assert.ok(!goneWarning(d.m.container), 'no warning before the job goes');
      await d.rerender({ gone: true });
      assert.strictEqual(d.closes(), 0, 'dirty');
      assert.strictEqual(primary(d.m.container).disabled, true, 'Save is off once the job is gone');
      assert.ok(goneWarning(d.m.container), 'the gone-on-disk warning shows');
      assert.strictEqual(ta(d.m.container).value, EDITED);
      await drop(d.m);
    }));

    tally(await test('a read-only drawer (ctl.owner false) closes on Escape', async () => {
      const { m, closes, rerender } = await mount();
      await rerender({ ctl: mkCtl({ owner: false }) });
      assert.ok(m.container.querySelector('.git-chip.dim') !== null, 'the read-only chip shows');
      await keyDown(document.body, 'Escape');
      assert.strictEqual(closes(), 1);
      await drop(m);
    }));

    tally(await test('a redacted reply is shown read-only with a note, no Save and no disk-changed chip; Delete stays (#1009)', async () => {
      const read = file;
      try {
        file = () => ({ name: ROW.name, text: ROW.text + 'TOKEN=[redacted]\n', job: null, errors: [], mtimeMs: 0, redacted: true });
        const { m, closes } = await mount();
        await fileView(m.container);
        assert.ok(ta(m.container).value.includes('TOKEN=[redacted]'));
        assert.strictEqual(ta(m.container).readOnly, true);
        assert.ok(m.container.querySelector('.rtn-primary') === null, 'no Save');
        assert.ok(m.container.querySelector('.git-chip.dim')?.textContent === 'read-only');
        assert.ok(m.container.querySelector('.git-chip.rtn-red') === null, 'no disk-changed chip');
        const notes = [...m.container.querySelectorAll('.rtn-vmsg.warn')].map(n => n.textContent);
        assert.ok(notes.includes('Secrets in this file are hidden. Saving needs write access.'), 'the note says why');
        assert.ok(!notes.some(n => n?.includes('changed on disk')), 'no disk-changed note');
        assert.ok(m.container.querySelector('.rtn-danger') !== null, 'Delete stays');
        await keyDown(document.body, 'Escape');
        assert.strictEqual(closes(), 1);
        await drop(m);
      } finally { file = read; }
    }));

    tally(await test('a new token while a redacted reply is shown reads the file again with it, and Save is back (#1009)', async () => {
      const read = file;
      try {
        file = () => (fileReads.at(-1) === 'Bearer s3cret' ? read()
          : { name: ROW.name, text: 'hidden', job: null, errors: [], mtimeMs: 0, redacted: true });
        const { m } = await mount();
        const before = fileReads.length;
        assert.strictEqual(fileReads.at(-1), null, 'no token, no header');
        await act(async () => { answerTokenStore.set('s3cret'); });
        await wait();
        assert.deepStrictEqual(fileReads.slice(before), ['Bearer s3cret'], 'one more GET, carrying the token');
        await fileView(m.container);
        assert.strictEqual(ta(m.container).value, ROW.text);
        assert.strictEqual(ta(m.container).readOnly, false);
        assert.ok(!(m.container.textContent ?? '').includes('Secrets in this file'));
        await typeInto(ta(m.container), EDITED);
        await wait();
        assert.strictEqual(primary(m.container).disabled, false, 'Save is live');
        await act(async () => { answerTokenStore.set('other'); });
        await wait();
        assert.strictEqual(fileReads.length, before + 1, 'a full reply is not read again, so the edits stay');
        assert.strictEqual(ta(m.container).value, EDITED);
        await drop(m);
      } finally { file = read; await act(async () => { answerTokenStore.set(''); }); }
    }));

    tally(await test('a wrong token keeps the reply redacted and reads it once, not in a loop (#1009)', async () => {
      const read = file;
      try {
        file = () => ({ name: ROW.name, text: 'hidden', job: null, errors: [], mtimeMs: 0, redacted: true });
        const { m } = await mount();
        const before = fileReads.length;
        await act(async () => { answerTokenStore.set('nope'); });
        await wait(80);
        assert.deepStrictEqual(fileReads.slice(before), ['Bearer nope']);
        assert.ok(m.container.querySelector('.rtn-primary') === null, 'no Save');
        await drop(m);
      } finally { file = read; await act(async () => { answerTokenStore.set(''); }); }
    }));

    tally(await test('a read after a new token that fails says so and offers Reload, which opens the file (#1009)', async () => {
      const read = file;
      try {
        file = () => (fileReads.at(-1) === 'Bearer s3cret' ? json({ error: 'read failed' }, 500)
          : { name: ROW.name, text: 'hidden', job: null, errors: [], mtimeMs: 0, redacted: true });
        const { m } = await mount();
        const reload = () => [...m.container.querySelectorAll('.git-link')].find(b => b.textContent === 'Reload');
        assert.ok(reload() === undefined, 'no Reload while nothing has failed');
        await act(async () => { answerTokenStore.set('s3cret'); });
        await wait();
        const notes = () => [...m.container.querySelectorAll('.rtn-vmsg.warn')].map(n => n.textContent);
        assert.ok(notes().includes('Couldn’t read the file again, so its secrets are still hidden. Reload'), notes().join(' | '));
        assert.ok(m.container.querySelector('.rtn-primary') === null, 'no Save');
        file = read;
        await click(reload()!);
        await wait();
        await fileView(m.container);
        assert.strictEqual(ta(m.container).value, ROW.text);
        assert.strictEqual(ta(m.container).readOnly, false);
        assert.ok(reload() === undefined && !(m.container.textContent ?? '').includes('Couldn’t read'), 'the note is gone');
        await drop(m);
      } finally { file = read; await act(async () => { answerTokenStore.set(''); }); }
    }));

    for (const way of ['Reload', 'a new token'] as const) {
      tally(await test(`a first read that fails says so and offers Reload; ${way} opens the file (#1009)`, async () => {
        const read = file;
        try {
          file = () => json({ error: 'read failed' }, 500);
          const { m } = await mount();
          const notes = () => [...m.container.querySelectorAll('.rtn-vmsg.warn')].map(n => n.textContent).filter(t => t?.includes('Couldn’t'));
          assert.deepStrictEqual(notes(), ['Couldn’t read the file. Reload']);
          assert.ok(!(m.container.textContent ?? '').includes('Reading the file'), 'nothing is being read');
          const before = fileReads.length;
          // A token that fails too is asked once, and Reload is still there.
          await act(async () => { answerTokenStore.set('nope'); });
          await wait(80);
          assert.deepStrictEqual(fileReads.slice(before), ['Bearer nope']);
          assert.deepStrictEqual(notes(), ['Couldn’t read the file. Reload']);
          file = read;
          if (way === 'Reload') await click([...m.container.querySelectorAll('.git-link')].find(b => b.textContent === 'Reload')!);
          else await act(async () => { answerTokenStore.set('s3cret'); });
          await wait();
          await fileView(m.container);
          assert.strictEqual(ta(m.container).value, ROW.text);
          assert.strictEqual(ta(m.container).readOnly, false);
          assert.deepStrictEqual(notes(), []);
          await drop(m);
        } finally { file = read; await act(async () => { answerTokenStore.set(''); }); }
      }));
    }

    tally(await test('a token entered while the first read is out is used once that read fails (#1009)', async () => {
      const read = file;
      try {
        let fail: (e: Error) => void = () => {};
        file = () => new Promise((_, no) => { fail = no; });
        const { m } = await mount();
        const before = fileReads.length;
        await act(async () => { answerTokenStore.set('s3cret'); });
        file = read;
        fail(new Error('offline'));
        await wait();
        assert.deepStrictEqual(fileReads.slice(before), ['Bearer s3cret']);
        await fileView(m.container);
        assert.strictEqual(ta(m.container).value, ROW.text);
        await drop(m);
      } finally { file = read; await act(async () => { answerTokenStore.set(''); }); }
    }));

    tally(await test('a Reload that fails says so, keeps the edits and offers Reload again; one that works loads the new file and drops the warning', async () => {
      const read = file;
      try {
        const { m, rerender } = await mount();
        await dirty(m.container);
        const changed = { ...ROW, mtimeMs: ROW.mtimeMs + 1000 };
        await rerender({ row: changed });
        const warning = () => [...m.container.querySelectorAll('.rtn-vmsg.warn')].find(w => w.querySelector('.git-link') !== null);
        const reload = () => click([...m.container.querySelectorAll('.git-link')].find(b => b.textContent === 'Reload')!);
        assert.ok(warning()?.textContent?.startsWith('The file changed on disk'), 'the disk-change warning first');

        file = () => json({ error: 'read failed' }, 500);
        await reload();
        await wait();
        assert.strictEqual(warning()?.textContent, 'Couldn’t read the file. Your edits are still here. Reload');
        assert.strictEqual(ta(m.container).value, EDITED);
        assert.strictEqual(primary(m.container).disabled, true, 'Save stays off');

        let release: (v: unknown) => void = () => {};
        file = () => new Promise(res => { release = res; });
        await reload();
        assert.ok(warning()?.textContent?.startsWith('The file changed on disk'), 'a new Reload clears the failure while it runs');
        release({ name: ROW.name, text: ROW.text + 'from disk\n', mtimeMs: changed.mtimeMs });
        await wait();
        assert.strictEqual(ta(m.container).value, ROW.text + 'from disk\n');
        assert.ok(warning() === undefined, 'no warning once the new file is loaded');
        await drop(m);
      } finally { file = read; }
    }));

    for (const newer of ['loads', 'fails'] as const) {
      for (const older of ['fails', 'loads'] as const) {
        tally(await test(`two Reloads out: the newer one ${newer}, then the older one ${older} and changes nothing`, async () => {
          const read = file;
          try {
            const { m, rerender } = await mount();
            await dirty(m.container);
            await rerender({ row: { ...ROW, mtimeMs: ROW.mtimeMs + 1000 } });
            const warning = () => [...m.container.querySelectorAll('.rtn-vmsg.warn')].find(w => w.querySelector('.git-link') !== null)?.textContent ?? null;
            const reload = () => click([...m.container.querySelectorAll('.git-link')].find(b => b.textContent === 'Reload')!);
            const outs: Array<{ ok(v: unknown): void; fail(e: Error): void }> = [];
            file = () => new Promise((ok, fail) => { outs.push({ ok, fail }); });
            await reload();
            await reload();
            assert.strictEqual(outs.length, 2);
            const end = async (i: number, how: 'loads' | 'fails', text: string) => {
              if (how === 'loads') outs[i]!.ok({ name: ROW.name, text: ROW.text + text, mtimeMs: ROW.mtimeMs + 1000 });
              else outs[i]!.fail(new Error('offline'));
              await wait();
            };
            await end(1, newer, 'newer\n');
            const after = newer === 'loads' ? [ROW.text + 'newer\n', null] : [EDITED, 'Couldn’t read the file. Your edits are still here. Reload'];
            assert.deepStrictEqual([ta(m.container).value, warning()], after);
            await end(0, older, 'older\n');
            assert.deepStrictEqual([ta(m.container).value, warning()], after);

            if (newer === 'loads') {
              // The flag shows only once the disk moves again, so a stale failure would surface here, as a read nobody asked for.
              await dirty(m.container);
              await rerender({ row: { ...ROW, mtimeMs: ROW.mtimeMs + 2000 } });
              assert.ok(warning()?.startsWith('The file changed on disk'), 'the next disk change warns that a Reload drops the edits');
            }
            await drop(m);
          } finally { file = read; }
        }));
      }
    }

    tally(await test('an older Reload that fails while the newer one is still out says nothing', async () => {
      const read = file;
      try {
        const { m, rerender } = await mount();
        await dirty(m.container);
        await rerender({ row: { ...ROW, mtimeMs: ROW.mtimeMs + 1000 } });
        const reload = () => click([...m.container.querySelectorAll('.git-link')].find(b => b.textContent === 'Reload')!);
        const fails: Array<(e: Error) => void> = [];
        file = () => new Promise((_ok, fail) => { fails.push(fail); });
        await reload();
        await reload();
        fails[0]!(new Error('offline'));
        await wait();
        const warning = [...m.container.querySelectorAll('.rtn-vmsg.warn')].find(w => w.querySelector('.git-link') !== null);
        assert.ok(warning?.textContent?.startsWith('The file changed on disk'));
        await drop(m);
      } finally { file = read; }
    }));

    /** Opens the Limits row of a job whose file says `timeout: <timeout>` (null: no such line), and hands `fn` the Timeout field and the text it leads to. */
    const withTimeout = async (timeout: string | null, fn: (f: {
      type(s: string): Promise<void>; unit(u: string): Promise<void>; pressed(): string | null | undefined; text(): Promise<string>;
    }) => Promise<void>): Promise<void> => {
      const read = file;
      const text = timeout === null ? ROW.text : ROW.text.replace('\n---\n', `\ntimeout: ${timeout}\n---\n`);
      file = () => ({ name: ROW.name, text, mtimeMs: ROW.mtimeMs });
      try {
        const { m } = await mount();
        await click([...m.container.querySelectorAll('.rtn-f-arh')].find(b => b.querySelector('.rtn-f-k')?.textContent === 'Limits')!);
        const units = () => [...$(m.container, '[aria-label="Timeout unit"]').querySelectorAll('button')];
        await fn({
          type: s => typeInto($<HTMLInputElement>(m.container, 'input[aria-label="Timeout"]'), s),
          unit: u => click(units().find(b => b.textContent === u)!),
          pressed: () => units().find(b => b.getAttribute('aria-pressed') === 'true')?.textContent,
          text: async () => { await fileView(m.container); return ta(m.container).value; }
        });
        await drop(m);
      } finally { file = read; }
    };

    tally(await test('Timeout: clearing the 2 of 2h keeps h pressed and drops the timeout line', async () => {
      await withTimeout('2h', async f => {
        assert.strictEqual(f.pressed(), 'h');
        await f.type('');
        assert.strictEqual(f.pressed(), 'h');
        assert.ok(!(await f.text()).includes('timeout:'));
      });
    }));

    tally(await test('Timeout: 2h cleared, then 3 typed, is 3h', async () => {
      await withTimeout('2h', async f => {
        await f.type('');
        await f.type('3');
        assert.match(await f.text(), /^timeout: 3h$/m);
      });
    }));

    tally(await test('Timeout: 2h cleared, s clicked, then 3 typed, is 3s', async () => {
      await withTimeout('2h', async f => {
        await f.type('');
        await f.unit('s');
        await f.type('3');
        assert.match(await f.text(), /^timeout: 3s$/m);
      });
    }));

    tally(await test('Timeout: 3 typed into a job without a timeout is 3m', async () => {
      await withTimeout(null, async f => {
        await f.type('3');
        assert.match(await f.text(), /^timeout: 3m$/m);
      });
    }));

    tally(await test('the delete question speaks for this machine only', async () => {
      const { m } = await mount({ confirmDelete: true });
      const said = $(m.container, '.rtn-confirm').textContent ?? '';
      assert.ok(said.includes('A job with the same name on another machine is not touched.'), said);
      assert.ok(!said.includes('next pull'), said);
      await drop(m);
    }));

    /** Mounts New job in its File view; `posts` is every body Save sent. */
    const newJob = async () => {
      const posts: unknown[] = [];
      const record: typeof send = async (...a: unknown[]) => { posts.push(a[4]); return { ok: false, status: 0, body: undefined, failure: 'recorded' }; };
      const m = await render(h(JobDrawer, { mode: 'new', row: null, confirmDelete: false, existing: [], ctl: mkCtl(), send: record, onClose: () => {}, onLateFailure: () => {} }));
      await wait();
      await fileView(m.container);
      const card = (title: string) => [...m.container.querySelectorAll<HTMLButtonElement>('.rtn-kind')].find(b => b.textContent!.startsWith(title))!;
      return { m, posts, card };
    };
    const SHELL_TEXT = jobTemplate('shell') + 'my own line\n';

    tally(await test('New job: a tap on the selected Kind card leaves the edited text as it is', async () => {
      const { m, card } = await newJob();
      await typeInto(ta(m.container), SHELL_TEXT);
      await click(card('Shell script'));
      assert.strictEqual(ta(m.container).value, SHELL_TEXT);
      await drop(m);
    }));

    tally(await test('New job: another Kind card shows its template, and going back shows the edited text; Save sends the selected kind only', async () => {
      const { m, posts, card } = await newJob();
      await typeInto($<HTMLInputElement>(m.container, '.rtn-in input'), 'my-job');
      await typeInto(ta(m.container), SHELL_TEXT);
      await click(card('Claude prompt'));
      assert.strictEqual(ta(m.container).value, jobTemplate('prompt'));
      await wait(350); // Save opens once the typed-text check has answered
      await click(primary(m.container));
      await click(card('Shell script'));
      assert.strictEqual(ta(m.container).value, SHELL_TEXT);
      await wait(350);
      await click(primary(m.container));
      assert.deepStrictEqual(posts, [{ name: 'my-job', text: jobTemplate('prompt') }, { name: 'my-job', text: SHELL_TEXT }]);
      await drop(m);
    }));

    tally(await test('New job: text typed in the form is kept per Kind card too', async () => {
      const { m, card } = await newJob();
      await click([...m.container.querySelectorAll<HTMLButtonElement>('.seg button')].find(b => b.textContent === 'Form')!);
      // The body's row opens on a tap, as every setting's does.
      const openBody = async (label: string) => {
        if (!m.container.querySelector(`textarea[aria-label="${label}"]`)) {
          await click([...m.container.querySelectorAll<HTMLButtonElement>('.rtn-drawer button')].find(b => b.textContent!.includes(label) && !b.closest('.rtn-kinds'))!);
        }
        return $<HTMLTextAreaElement>(m.container, `textarea[aria-label="${label}"]`);
      };
      await typeInto(await openBody('Script'), 'echo mine');
      await click(card('Claude prompt'));
      assert.notStrictEqual((await openBody('Prompt')).value, 'echo mine');
      await click(card('Shell script'));
      assert.strictEqual((await openBody('Script')).value, 'echo mine');
      await drop(m);
    }));

    tally(await test('Tools: a name the inline list cannot hold is refused with the reason and the file stays as it was; one it can hold is added (#944)', async () => {
      const { m } = await mount();
      const button = (part: string) => [...m.container.querySelectorAll<HTMLButtonElement>('button')].find(b => (b.textContent ?? '').includes(part))!;
      const input = () => $<HTMLInputElement>(m.container, '[aria-label="Add tool"]');
      await click(button('Tools'));
      for (const bad of ['Bash(echo #x)', 'Edit, Read']) {
        await typeInto(input(), bad);
        await click(button('+ add'));
        const said = $(m.container, '.rtn-vmsg.err').textContent ?? '';
        assert.ok(said.includes('comma') && said.includes(' #'), said);
        assert.strictEqual(input().value, bad, 'the typed name stays to be fixed');
        assert.ok(m.container.querySelector('.git-chip.amber') === null, `${bad}: nothing was changed`);
      }
      await typeInto(input(), 'Bash(pnpm test:*)');
      assert.ok(m.container.querySelector('.rtn-vmsg.err') === null, 'typing clears the refusal');
      await click(button('+ add'));
      await fileView(m.container);
      assert.match(ta(m.container).value, /^allowed-tools: \[.*Bash\(pnpm test:\*\)\]$/m);
      await drop(m);
    }));

    const row = (root: ParentNode, label: string) =>
      [...root.querySelectorAll<HTMLButtonElement>('.rtn-f-arh')].find(b => b.querySelector('.rtn-f-k')?.textContent === label)!;
    const seg = (root: ParentNode, text: string) => [...root.querySelectorAll<HTMLButtonElement>('.seg button')].find(b => b.textContent === text)!;
    const toolBox = (root: ParentNode) => $<HTMLInputElement>(root, '[aria-label="Add tool"]');
    const addTool = (root: ParentNode) => $<HTMLButtonElement>(root, '.rtn-f-add');
    /** The sentence above the buttons that says what keeps Save off, null for none. */
    const unfinished = (root: ParentNode) => root.querySelector('.rtn-unfinished')?.textContent ?? null;
    const TOOL = 'Bash(pnpm test:*)';
    const TOOL_SAID = `Tools: "${TOOL}" is typed but not added. Add it or clear it.`;
    const DAY_SAID = 'Schedule: pick a day for Weekly.';

    /** A `send` whose reply the test gives; `sent` is every body it got. */
    const heldSend = () => {
      const sent: unknown[] = [];
      let reply: (r: RoutineWriteResult) => void = () => {};
      const fn: typeof send = (...a: unknown[]) => { sent.push(a[4]); return new Promise(res => { reply = res; }); };
      return { fn, sent, answer: (r: RoutineWriteResult) => act(async () => { reply(r); }) };
    };
    const FAILED: RoutineWriteResult = { ok: false, status: 0, body: undefined, failure: 'offline' };
    const SAVED: RoutineWriteResult = { ok: true, status: 200, body: undefined, failure: null };

    tally(await test('while a save is out the name, the Kind cards, the form rows and the File box take no input; a failed save opens them with the text as it was', async () => {
      const held = heldSend();
      let closes = 0;
      const m = await render(h(JobDrawer, { mode: 'new', row: null, confirmDelete: false, existing: [], ctl: mkCtl(), send: held.fn, onClose: () => { closes++; }, onLateFailure: () => {} }));
      await fileView(m.container);
      const name = $<HTMLInputElement>(m.container, '.rtn-in input');
      const cards = () => [...m.container.querySelectorAll<HTMLButtonElement>('.rtn-kind')];
      await typeInto(name, 'my-job');
      await typeInto(ta(m.container), SHELL_TEXT);
      await wait(350);
      const locks = async () => {
        await fileView(m.container);
        const file = ta(m.container).readOnly;
        await click(seg(m.container, 'Form'));
        if (row(m.container, 'Limits').getAttribute('aria-expanded') !== 'true') await click(row(m.container, 'Limits'));
        const field = $<HTMLInputElement>(m.container, 'input[aria-label="Timeout"]').disabled;
        return [name.readOnly, cards().every(c => c.disabled), field, file];
      };
      assert.deepStrictEqual(await locks(), [false, false, false, false], 'before the save');
      await click(primary(m.container));
      assert.deepStrictEqual(await locks(), [true, true, true, true], 'while it is out');
      await click(cards()[1]);
      await fileView(m.container);
      assert.strictEqual(ta(m.container).value, SHELL_TEXT, 'a Kind card does nothing');
      await held.answer(FAILED);
      assert.deepStrictEqual(await locks(), [false, false, false, false], 'after it failed');
      await fileView(m.container);
      assert.strictEqual(ta(m.container).value, SHELL_TEXT);
      assert.strictEqual(name.value, 'my-job');
      assert.strictEqual(closes, 0);

      await click(primary(m.container));
      await held.answer(SAVED);
      assert.strictEqual(closes, 1, 'an accepted save closes once');
      assert.deepStrictEqual(held.sent, [{ name: 'my-job', text: SHELL_TEXT }, { name: 'my-job', text: SHELL_TEXT }]);
      await drop(m);
    }));

    tally(await test('Tools: a name typed but not added turns Save off, says so and holds an unedited drawer open', async () => {
      const { m, closes } = await mount();
      await click(row(m.container, 'Tools'));
      await typeInto(toolBox(m.container), TOOL);
      assert.ok(m.container.querySelector('.git-chip.amber') === null, 'the text has no edit');
      assert.strictEqual(unfinished(m.container), TOOL_SAID);
      assert.strictEqual(primary(m.container).disabled, true);
      for (const [label, gesture] of gestures) {
        await gesture(m);
        assert.strictEqual(closes(), 0, label);
      }
      await typeInto(toolBox(m.container), '');
      assert.strictEqual(unfinished(m.container), null);
      await keyDown(document.body, 'Escape');
      assert.strictEqual(closes(), 1, 'cleared, the clean drawer closes');
      await drop(m);
    }));

    tally(await test('Tools: a typed name is still there after its row was closed and after a look at the File view; added, it is in the text and Save is on', async () => {
      const { m, card } = await newJob();
      await typeInto($<HTMLInputElement>(m.container, '.rtn-in input'), 'my-job');
      await click(card('Claude prompt'));
      await click(seg(m.container, 'Form'));
      await wait(350);
      assert.strictEqual(primary(m.container).disabled, false, 'Save is on before the name');
      await click(row(m.container, 'Tools'));
      await typeInto(toolBox(m.container), TOOL);
      assert.strictEqual(primary(m.container).disabled, true);

      await click(row(m.container, 'Tools'));
      assert.strictEqual(unfinished(m.container), TOOL_SAID, 'the closed row still counts');
      await click(row(m.container, 'Tools'));
      assert.strictEqual(toolBox(m.container).value, TOOL, 'row closed and opened');
      await fileView(m.container);
      assert.strictEqual(unfinished(m.container), TOOL_SAID, 'the File view still counts');
      await click(seg(m.container, 'Form'));
      await click(row(m.container, 'Tools'));
      assert.strictEqual(toolBox(m.container).value, TOOL, 'File and back');

      await typeInto(toolBox(m.container), '');
      assert.deepStrictEqual([unfinished(m.container), primary(m.container).disabled], [null, false], 'cleared');
      await typeInto(toolBox(m.container), TOOL);
      await click(addTool(m.container));
      await wait(350);
      assert.deepStrictEqual([unfinished(m.container), primary(m.container).disabled, toolBox(m.container).value], [null, false, ''], 'added');
      await fileView(m.container);
      assert.ok(ta(m.container).value.includes(TOOL));
      await drop(m);
    }));

    tally(await test('Tools: a typed name counts only for a kind with a Tools row', async () => {
      const { m, card } = await newJob();
      await click(card('Claude prompt'));
      await click(seg(m.container, 'Form'));
      await click(row(m.container, 'Tools'));
      await typeInto(toolBox(m.container), TOOL);
      await click(card('Shell script'));
      assert.strictEqual(unfinished(m.container), null);
      await click(card('Claude prompt'));
      assert.strictEqual(unfinished(m.container), TOOL_SAID);
      await drop(m);
    }));

    tally(await test('Tools: a typed name the form can no longer show does not lock Save', async () => {
      const { m } = await mount();
      await click(row(m.container, 'Tools'));
      await typeInto(toolBox(m.container), TOOL);
      await fileView(m.container);
      await typeInto(ta(m.container), ROW.text.replace(/^allowed-tools:.*\n/m, '').replace('\n---\n', '\nallowed-tools: >-\n  Edit\n---\n'));
      await wait(350);
      assert.strictEqual(unfinished(m.container), null);
      assert.strictEqual(primary(m.container).disabled, false);
      await drop(m);
    }));

    tally(await test('Tools: a Reload of a file changed on disk drops the typed name with the other edits', async () => {
      const { m, rerender } = await mount();
      await click(row(m.container, 'Tools'));
      await typeInto(toolBox(m.container), TOOL);
      await rerender({ row: { ...ROW, mtimeMs: ROW.mtimeMs + 1000 } });
      await click([...m.container.querySelectorAll('.git-link')].find(b => b.textContent === 'Reload')!);
      await wait();
      assert.strictEqual(unfinished(m.container), null);
      await drop(m);
    }));

    tally(await test('Schedule: Weekly without a day turns Save off, says so and holds the drawer open; a picked day, or the row closed, ends it', async () => {
      const { m, closes } = await mount();
      await click(row(m.container, 'Schedule'));
      await click(seg(m.container, 'Weekly'));
      const days = () => [...m.container.querySelectorAll<HTMLButtonElement>('.rtn-f-ctl .rtn-pick')];
      for (const on of days().filter(b => b.getAttribute('aria-pressed') === 'true')) await click(on);
      assert.strictEqual(unfinished(m.container), DAY_SAID);
      assert.strictEqual(primary(m.container).disabled, true);
      await keyDown(document.body, 'Escape');
      assert.strictEqual(closes(), 0);

      await click(row(m.container, 'Schedule'));
      assert.strictEqual(unfinished(m.container), null, 'the closed row shows the value of the file again');
      await click(row(m.container, 'Schedule'));
      await click(seg(m.container, 'Weekly'));
      assert.strictEqual(unfinished(m.container), DAY_SAID);
      await click(days().find(b => b.textContent === 'Tue')!);
      await wait(350);
      assert.deepStrictEqual([unfinished(m.container), primary(m.container).disabled], [null, false]);
      await fileView(m.container);
      assert.match(ta(m.container).value, /^cron: "?\d+ \d+ \* \* 2"?$/m);
      await drop(m);
    }));

    /** Mounts the Routines page and opens nightly-sync's drawer through its row menu, as a user does. */
    const openFromView = async (): Promise<Mounted> => {
      listing = routines;
      const m = await render(h(RoutinesView));
      await click($(m.container, '[aria-label="More for nightly-sync"]'));
      const item = [...m.container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(b => b.textContent === 'Edit file');
      if (!item) throw new Error('no Edit file menu item');
      await click(item);
      await wait();
      $(m.container, '.rtn-drawer');
      return m;
    };
    const withoutNightly = (): RoutinesResponse => ({ ...routines, jobs: routines.jobs.filter(j => j.name !== ROW.name) });

    tally(await test('RoutinesView: a dirty drawer whose job leaves the poll stays, with the typed text, Save off and the warning', async () => {
      const m = await openFromView();
      await dirty(m.container);
      listing = withoutNightly();
      await dom.tick();
      assert.ok(m.container.querySelector('[aria-label="More for nightly-sync"]') === null, 'the row left the ledger');
      $(m.container, '.rtn-drawer');
      assert.strictEqual(ta(m.container).value, EDITED);
      assert.strictEqual(primary($(m.container, '.rtn-drawer')).disabled, true, 'Save is off');
      assert.ok(goneWarning($(m.container, '.rtn-drawer')), 'the gone-on-disk warning shows');
      await drop(m);
    }));

    tally(await test('RoutinesView: a clean drawer whose job leaves the poll closes', async () => {
      const m = await openFromView();
      listing = withoutNightly();
      await dom.tick();
      assert.ok(m.container.querySelector('[aria-label="More for nightly-sync"]') === null, 'the row left the ledger');
      assert.ok(m.container.querySelector('.rtn-drawer') === null, 'the drawer closed');
      await drop(m);
    }));

    /** Holds the next write's reply until `answer` is called. */
    const holdWrite = (): { answer(reply: unknown): Promise<void> } => {
      let settleWrite!: (reply: unknown) => void;
      write = () => new Promise(r => { settleWrite = r; });
      return { answer: async reply => { await act(async () => { settleWrite(reply); }); await wait(); } };
    };
    const drawerButton = (root: ParentNode, text: string) => {
      const btn = [...root.querySelectorAll<HTMLButtonElement>('.rtn-dfoot .rtn-btn')].find(b => b.textContent === text);
      if (!btn) throw new Error(`no ${text} button`);
      return btn;
    };
    const pageNote = (root: ParentNode) => root.querySelector('.rtn-view > [role="status"]')?.textContent ?? null;
    /** Opens New job and types a name, as somebody going on with other work does. */
    const startNewJob = async (m: Mounted) => {
      await click([...m.container.querySelectorAll<HTMLButtonElement>('.rtn-tools .rtn-btn')].find(b => b.textContent === 'New job')!);
      await typeInto($<HTMLInputElement>(m.container, '.rtn-drawer input[placeholder="pull-pins"]'), 'other-job');
    };
    const newJobName = (m: Mounted) => m.container.querySelector<HTMLInputElement>('.rtn-drawer input[placeholder="pull-pins"]')?.value ?? null;
    /** Edits nightly-sync, saves it and presses Cancel before the reply. */
    const saveThenCancel = async () => {
      const m = await openFromView();
      await dirty(m.container);
      await wait(350);
      const out = holdWrite();
      await click(primary($(m.container, '.rtn-drawer')));
      await click(drawerButton(m.container, 'Cancel'));
      assert.ok(m.container.querySelector('.rtn-drawer') === null, 'Cancel closes at once');
      return { m, out };
    };
    const openDelete = async () => {
      listing = routines;
      const m = await render(h(RoutinesView));
      await click($(m.container, '[aria-label="More for nightly-sync"]'));
      await click([...m.container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(b => b.textContent?.startsWith('Delete'))!);
      await wait();
      return m;
    };

    tally(await test('RoutinesView: a late 200 for a save, or a delete, whose drawer was left closes nothing: the New job drawer keeps its text', async () => {
      const saved = await saveThenCancel();
      await startNewJob(saved.m);
      await saved.out.answer({ ok: true });
      assert.strictEqual(newJobName(saved.m), 'other-job', 'save');
      assert.strictEqual(pageNote(saved.m.container), null);
      await drop(saved.m);

      const m = await openDelete();
      const out = holdWrite();
      await click(drawerButton(m.container, 'Delete file and job'));
      await click(drawerButton(m.container, 'Keep'));
      await startNewJob(m);
      await out.answer({ ok: true });
      assert.strictEqual(newJobName(m), 'other-job', 'delete');
      await drop(m);
    }));

    tally(await test('RoutinesView: a late failure of a save or a delete whose drawer was left is in the page note, with the job\'s name', async () => {
      const failed = await saveThenCancel();
      await startNewJob(failed.m);
      await failed.out.answer(json({ error: 'boom' }, 500));
      assert.strictEqual(pageNote(failed.m.container), 'nightly-sync: Save failed (HTTP 500).');
      assert.strictEqual(newJobName(failed.m), 'other-job');
      await drop(failed.m);

      const refused = await saveThenCancel();
      await refused.out.answer(json({ errors: [{ line: 0, message: 'not a schedule' }] }, 422));
      const said = pageNote(refused.m.container) ?? '';
      assert.ok(said.startsWith('nightly-sync: ') && said.includes('not a schedule'), said);
      await drop(refused.m);

      const m = await openDelete();
      const out = holdWrite();
      await click(drawerButton(m.container, 'Delete file and job'));
      await click(drawerButton(m.container, 'Keep'));
      await out.answer(json({}, 500));
      assert.strictEqual(pageNote(m.container), 'nightly-sync: Delete failed (HTTP 500).');
      await drop(m);
    }));

    tally(await test('RoutinesView: a failure answered while the drawer is open is shown there and not in the page note; a 200 closes it', async () => {
      const m = await openFromView();
      await dirty(m.container);
      await wait(350);
      const drawer = () => $(m.container, '.rtn-drawer');
      let out = holdWrite();
      await click(primary(drawer()));
      await out.answer(json({ error: 'boom' }, 500));
      assert.ok(drawer().textContent!.includes('Save failed (HTTP 500).'));
      assert.strictEqual(pageNote(m.container), null, '500');
      out = holdWrite();
      await click(primary(drawer()));
      await out.answer(json({ errors: [{ line: 0, message: 'not a schedule' }] }, 422));
      assert.ok(drawer().textContent!.includes('not a schedule'));
      assert.strictEqual(pageNote(m.container), null, '422');
      await typeInto(ta(m.container), EDITED + 'fixed\n');
      await wait(350);
      out = holdWrite();
      await click(primary(drawer()));
      await out.answer({ ok: true });
      assert.ok(m.container.querySelector('.rtn-drawer') === null, 'accepted');
      await drop(m);
    }));
  } finally {
    listing = routines;
    await dom.restore();
  }

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
