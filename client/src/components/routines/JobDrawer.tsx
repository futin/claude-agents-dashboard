import { useEffect, useRef, useState } from 'react';

import { serializeEnabled, type JobError } from '../../../../shared/routine-file';
import type {
  RoutineCreateRequest, RoutineErrorsResponse, RoutineFile, RoutineJobRow, RoutineValidateRequest, RoutineValidateResponse, RoutineWriteRequest,
} from '../../../../shared/types';
import { useAnswerToken } from '../../hooks/useAnswerToken';
import { useGone } from '../../hooks/useGone';
import { useOverlayExit } from '../../hooks/useOverlayExit';
import type { RoutineWriteControl } from '../../hooks/useRoutineWrite';
import { authHeaders } from '../../lib/answerToken';
import { boundedFetch, createLatest, POLL_TIMEOUT_MS } from '../../lib/pollSeq';
import { postWrite } from '../../lib/postWrite';
import { drawerGate, unfinishedText } from '../../lib/routineDrawer';
import { FIELDS, UNREADABLE, formKind, visibleFields } from '../../lib/routineForm';
import { jobErrorsText, jobTemplate, launchdLabel, nameProblem, permissionNote, type JobKind } from '../../lib/routines';
import type { RoutineCtl } from './ctl';
import JobRows from './JobRows';

const VALIDATE_MS = 300;

const KINDS: Array<{ kind: JobKind; title: string; line: string; small: string }> = [
  { kind: 'shell', title: 'Shell script', line: 'Runs a bash block. No tokens, no transcript.', small: 'exit code + last lines logged' },
  { kind: 'prompt', title: 'Claude prompt', line: 'Runs claude -p with the body as the prompt.', small: 'session + cost logged' },
  { kind: 'skill', title: 'Claude skill', line: 'Same, the body is one /skill line.', small: 'git-sync, docs-sync, kaizen…' }
];

/**
 * New job and Edit job (spec §UI, screens 4–5): one drawer over one text, shown as Form (`JobRows`, a summary row per setting, each control rewriting
 * only its own lines) or File (the raw textarea). A Kind card opens that kind's own text, its template the first time. The text is checked against `/validate` as it is typed. An edit
 * whose file changed on disk since it was loaded (the row's `mtimeMs` moved) cannot be saved until it is reloaded; the save also sends the loaded
 * `mtimeMs`, so a change the last poll missed is the server's 409 `changed` rather than an overwrite. A non-owner sees the file read-only,
 * and so does a page that may not write: the server hides the secrets from it, so that text must never be saved (#1009).
 */
export default function JobDrawer({ mode, row, confirmDelete, existing, ctl, send, onClose, onLateFailure, gone = false }: {
  mode: 'new' | 'edit';
  row: RoutineJobRow | null;
  /** The last poll lacks this job: `row` is the last one seen, and the file is gone on disk. */
  gone?: boolean;
  confirmDelete: boolean;
  existing: string[];
  ctl: RoutineCtl;
  send: RoutineWriteControl['send'];
  onClose(): void;
  /** The failure of a write answered after this drawer was left, the job's name in it: `send` tells only the drawer (`inline`). */
  onLateFailure(text: string): void;
}) {
  const left = useGone();
  const [token] = useAnswerToken();
  const [kind, setKind] = useState<JobKind>('shell');
  const [name, setName] = useState(mode === 'edit' && row ? row.name : '');
  const [text, setText] = useState(mode === 'new' ? jobTemplate('shell') : '');
  /** The text of every kind picked before, so going back to one shows it as it was left. Save sends `text`, the selected kind's, alone. */
  const kindTexts = useRef<Partial<Record<JobKind, string>>>({});
  const [loaded, setLoaded] = useState<{ text: string; mtimeMs: number; redacted: boolean } | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [check, setCheck] = useState<RoutineValidateResponse | null>(null);
  // The text `check` answered, so the schedule hint never shows a next fire computed for an earlier schedule.
  const [checkedText, setCheckedText] = useState<string | null>(null);
  const [serverErrors, setServerErrors] = useState<JobError[] | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // What the form holds and the text does not yet (`JobRows`).
  const [toolName, setToolName] = useState('');
  const [noDay, setNoDay] = useState(false);
  const [asking, setAsking] = useState(confirmDelete);
  const [view, setView] = useState<'form' | 'file'>('form');
  const seq = useRef(0);
  const redacted = loaded?.redacted === true;
  const readOnly = !ctl.owner || redacted;
  // A save closes the drawer when it is accepted, so what is typed while it is out would be lost: no field takes input until the reply.
  // Cancel, and Keep over a delete, stay on, so a slow server holds nobody in the drawer.
  const fieldsLocked = readOnly || saving;
  const fileName = mode === 'edit' && row ? row.name : name;

  // Reload stays live while a read is out, so two can overlap: only the newest may land, its failure included.
  const [reads] = useState(createLatest);
  /** The token of the newest read. */
  const readWith = useRef(token);
  const load = () => {
    if (!row) return;
    const mine = reads.next();
    readWith.current = token;
    setLoadFailed(false);
    boundedFetch(`/api/routines/${encodeURIComponent(row.name)}`, POLL_TIMEOUT_MS, authHeaders(token))
      .then(res => { if (!res.ok) throw new Error(`HTTP ${res.status}`); return res.json() as Promise<RoutineFile>; })
      .then(file => {
        if (!reads.isLatest(mine)) return;
        setText(file.text);
        setToolName('');
        setLoaded({ text: file.text, mtimeMs: file.mtimeMs, redacted: file.redacted === true });
        setLoadFailed(false);
        // What the raw file gives: the check below would judge the text with its secrets cut out.
        setServerErrors(file.redacted ? file.errors : null);
        setFailure(null);
      })
      .catch(() => { if (reads.isLatest(mine)) setLoadFailed(true); });
  };
  useEffect(() => { if (mode === 'edit') load(); }, []);
  // Another token may open what the last one could not, once each. Only a redacted reading, or none, is dropped for it: there are no edits in either.
  useEffect(() => { if ((loaded ? loaded.redacted : loadFailed) && readWith.current !== token) load(); }, [loaded, loadFailed, token]);

  // Validate as typed; the seq drops an answer that a later keystroke already superseded.
  useEffect(() => {
    if (mode === 'edit' && loaded === null) return;
    const mine = ++seq.current;
    const timer = window.setTimeout(() => {
      const body = fileName ? { text, name: fileName } satisfies RoutineValidateRequest : { text } satisfies RoutineValidateRequest;
      // Any failure is ignored: the server's own check on Save still answers.
      void postWrite('/api/routines/validate', { token, body }).then(r => {
        const reply = r.body as Partial<RoutineValidateResponse> | undefined;
        if (mine === seq.current && r.ok && reply && Array.isArray(reply.errors)) { setCheck(reply as RoutineValidateResponse); setCheckedText(text); }
      });
    }, VALIDATE_MS);
    return () => window.clearTimeout(timer);
  }, [text, fileName, loaded === null]);

  const edit = (next: string) => { setText(next); setServerErrors(null); };
  const pickKind = (next: JobKind) => {
    if (next === kind) return;
    kindTexts.current[kind] = text;
    setKind(next);
    edit(kindTexts.current[next] ?? jobTemplate(next));
  };
  const sched = FIELDS.schedule.read(text);
  // A manual job installs nowhere, so New job's install-or-keep-paused choice means nothing for it: one Save, written enabled.
  const manual = sched !== UNREADABLE && sched.preset === 'manual';
  // Stands in for the fields until the file is read. A failed read leaves their place empty: the note with Reload below says it.
  const reading = mode === 'edit' && loaded === null ? <span className="rtn-dsub">{loadFailed ? '' : 'Reading the file…'}</span> : null;

  const nameErr = mode === 'new' ? nameProblem(name, existing) : null;
  const errors = serverErrors ?? check?.errors ?? [];
  // A name the form has no box for, since the kind has no Tools row or its line reads only in File, could be neither added nor cleared.
  const toolsShown = visibleFields(formKind(text)).includes('tools') && FIELDS.tools.read(text) !== UNREADABLE;
  const unfinished = unfinishedText(toolsShown ? toolName : '', noDay);
  const gate = drawerGate({
    mode, readOnly, locked: ctl.locked, saving, gone, rowMtimeMs: redacted ? null : row?.mtimeMs ?? null, loaded, text, nameErr, errorCount: errors.length, unfinished
  });
  const { diskChanged, dirty, canSave } = gate;
  const strayExit = useOverlayExit(onClose, () => gate.keepOpen);
  // Nothing to save into, so a clean drawer closes; a dirty one stays for the edits to be copied out.
  useEffect(() => { if (gate.closeWhenGone) onClose(); }, [gate.closeWhenGone, onClose]);

  /** Told where the drawer can no longer say it. Without a `failure` the write was refused as already in flight, and its first send answers for it. */
  const lateFailure = (name: string, failure: string | null, errors?: JobError[]) => {
    if (failure !== null) onLateFailure(`${name}: ${failure}${errors?.length ? ` ${jobErrorsText(errors)}` : ''}`);
  };

  const save = async (enabled: boolean | null) => {
    setSaving(true);
    setFailure(null);
    const r = mode === 'new'
      ? await send('Save', `save:${name}`, 'POST', '/api/routines', { name, text: serializeEnabled(text, enabled ?? true) } satisfies RoutineCreateRequest, true)
      : await send('Save', `save:${row!.name}`, 'PUT', `/api/routines/${encodeURIComponent(row!.name)}`, { text, mtimeMs: loaded!.mtimeMs } satisfies RoutineWriteRequest, true);
    // Still checked: a type is no proof of what an older server sends.
    const body = r.body as Partial<RoutineErrorsResponse> | undefined;
    const refusedFor = r.status === 422 && body && Array.isArray(body.errors) ? body.errors : undefined;
    // Cancel works during a save, and by now the page's one drawer slot may hold another job.
    if (left()) { lateFailure(fileName, r.failure, refusedFor); return; }
    setSaving(false);
    if (r.ok) { onClose(); return; }
    if (refusedFor) setServerErrors(refusedFor);
    setFailure(r.failure);
  };

  const remove = async () => {
    setSaving(true);
    const r = await send('Delete', `delete:${row!.name}`, 'DELETE', `/api/routines/${encodeURIComponent(row!.name)}`, undefined, true);
    if (left()) { lateFailure(row!.name, r.failure); return; }
    setSaving(false);
    if (r.ok) onClose();
    else setFailure(r.failure);
  };

  const title = mode === 'new' ? 'New job' : readOnly ? 'View job' : 'Edit job';
  const permNote = permissionNote(text, ctl.permission);
  return (
    <div className="rtn-back" onClick={strayExit}>
      <aside className="rtn-drawer" role="dialog" aria-label={title} onClick={e => e.stopPropagation()}>
        <div className="rtn-f-head">
          <h3 className="rtn-dtitle">
            {title}
            {mode === 'edit' && row && <span className="rtn-muted">{row.name}.md</span>}
            {mode === 'edit' && dirty && !readOnly && <span className="git-chip amber">unsaved</span>}
            {diskChanged && <span className="git-chip rtn-red">on disk changed</span>}
            {readOnly && <span className="git-chip dim">read-only</span>}
          </h3>
          {!asking && (
            <div className="seg rtn-sm" role="group" aria-label="View">
              {(['form', 'file'] as const).map(v => (
                <button key={v} type="button" aria-pressed={view === v} className={view === v ? 'on' : ''} onClick={() => setView(v)}>{v === 'form' ? 'Form' : 'File'}</button>
              ))}
            </div>
          )}
        </div>
        <div className="rtn-dsub">
          {mode === 'new'
            ? <>Saved to <code>{ctl.dir}</code></>
            : !ctl.owner
              ? <>Read from <code>{ctl.dir}</code>; this server does not own the routines, so it cannot save.</>
              : row?.installed
                ? <>Installed on this machine as <code>{ctl.machine === 'mac' ? launchdLabel(row.name) : row.name}</code></>
                : <>Not installed on this machine</>}
        </div>

        {asking && row ? (
          <div className="rtn-confirm">
            <div className="rtn-strong">Delete {row.name}?</div>
            <div className="rtn-dsub">
              Removes the file from <code>{ctl.dir}</code> and the {ctl.machine === 'mac' ? 'launchd' : 'cron'} job from this machine. Runs stay in the log. A
              job with the same name on another machine is not touched.
            </div>
            {failure && <div className="rtn-vmsg err">{failure}</div>}
            <div className="rtn-dfoot">
              <button type="button" className="rtn-btn rtn-danger" disabled={saving || ctl.locked} onClick={() => { void remove(); }}>Delete file and job</button>
              <span className="rtn-spacer" />
              <button type="button" className="rtn-btn" onClick={() => (confirmDelete ? onClose() : setAsking(false))}>Keep</button>
            </div>
          </div>
        ) : (
          <>
            {mode === 'new' && (
              <div className="rtn-field">
                <span className="rtn-label">Kind</span>
                <div className="rtn-kinds">
                  {KINDS.map(k => (
                    <button key={k.kind} type="button" aria-pressed={kind === k.kind} className={`rtn-kind${kind === k.kind ? ' on' : ''}`}
                      disabled={fieldsLocked} onClick={() => pickKind(k.kind)}>
                      <b>{k.title}</b>
                      <span className="rtn-hide">{k.line}<small>{k.small}</small></span>
                    </button>
                  ))}
                </div>
              </div>
            )}
            {mode === 'new' && (
              <label className="rtn-field">
                <span className="rtn-label">Name</span>
                <span className="rtn-in">
                  <input value={name} onChange={e => setName(e.target.value.trim())} readOnly={fieldsLocked} placeholder="pull-pins" autoFocus
                    spellCheck={false} autoCapitalize="off" />
                  <span className="rtn-muted">{name ? `${name}.md` : '.md'}</span>
                </span>
                {name !== '' && nameErr && <span className="rtn-vmsg err">{nameErr}</span>}
              </label>
            )}
            {view === 'form' ? (
              <div className="rtn-field">
                {reading ?? <JobRows key={`${kind}:${loaded?.mtimeMs ?? ''}`} text={text} onText={edit} toolName={toolName} onToolName={setToolName} onNoDay={setNoDay}
                  errors={errors} readOnly={fieldsLocked} ctl={ctl} onFile={() => setView('file')} hostNext={checkedText === text ? check?.nextAt : undefined} />}
                {errors.length === 0 && check?.summary && <span className="rtn-vmsg ok">Valid · {check.summary}</span>}
                {permNote !== null && <span className="rtn-vmsg warn">{permNote}</span>}
              </div>
            ) : (
              <label className="rtn-field">
                <span className="rtn-label">File</span>
                {reading ?? (
                  <textarea className="rtn-ta" value={text} readOnly={fieldsLocked} spellCheck={false} autoCapitalize="off" autoCorrect="off" wrap="off"
                    rows={Math.min(24, Math.max(10, text.split('\n').length + 1))}
                    onChange={e => edit(e.target.value)} />
                )}
                {errors.length > 0 && (
                  <span className="rtn-vmsg err">{jobErrorsText(errors)}</span>
                )}
                {errors.length === 0 && check?.summary && <span className="rtn-vmsg ok">Valid · {check.summary}</span>}
                {permNote !== null && <span className="rtn-vmsg warn">{permNote}</span>}
              </label>
            )}
            {diskChanged && (
              <div className="rtn-vmsg warn">
                {loadFailed
                  ? 'Couldn’t read the file. Your edits are still here.'
                  : 'The file changed on disk since it was opened. Reload it to save; your edits here are dropped.'}{' '}
                <button type="button" className="git-link" onClick={load}>Reload</button>
              </div>
            )}
            {mode === 'edit' && loaded === null && loadFailed && (
              <div className="rtn-vmsg warn">
                Couldn’t read the file. <button type="button" className="git-link" onClick={load}>Reload</button>
              </div>
            )}
            {redacted && !loadFailed && <div className="rtn-vmsg warn">Secrets in this file are hidden. Saving needs write access.</div>}
            {redacted && loadFailed && (
              <div className="rtn-vmsg warn">
                Couldn’t read the file again, so its secrets are still hidden. <button type="button" className="git-link" onClick={load}>Reload</button>
              </div>
            )}
            {gone && (
              <div className="rtn-vmsg warn">
                This job’s file is gone on disk: it was renamed or deleted elsewhere. Save is off; copy your edits out before you Cancel.
              </div>
            )}
            {unfinished !== null && !readOnly && <div className="rtn-vmsg warn rtn-unfinished">{unfinished}</div>}
            {failure && <div className="rtn-vmsg err">{failure}</div>}
            <div className="rtn-dfoot">
              {!readOnly && mode === 'new' && manual && (
                <button type="button" className="rtn-btn rtn-primary" disabled={!canSave} onClick={() => { void save(true); }}>Save</button>
              )}
              {!readOnly && mode === 'new' && !manual && (
                <>
                  <button type="button" className="rtn-btn rtn-primary" disabled={!canSave} onClick={() => { void save(true); }}>Save and install</button>
                  <button type="button" className="rtn-btn" disabled={!canSave} onClick={() => { void save(false); }}>{ctl.phone ? 'Keep paused' : 'Save, keep paused'}</button>
                </>
              )}
              {!readOnly && mode === 'edit' && (
                <button type="button" className="rtn-btn rtn-primary" disabled={!canSave} onClick={() => { void save(null); }}>Save and reconcile</button>
              )}
              <span className="rtn-spacer" />
              {ctl.owner && mode === 'edit' && <button type="button" className="rtn-btn rtn-danger" disabled={ctl.locked} onClick={() => setAsking(true)}>Delete…</button>}
              <button type="button" className="rtn-btn" onClick={onClose}>{readOnly ? 'Close' : 'Cancel'}</button>
            </div>
            {!readOnly && mode === 'new' && (
              <div className="rtn-dsub rtn-hide">
                {manual
                  ? <><b>Save</b> writes the file with <code>enabled: true</code>. A manual job is never installed; it runs only through Run now.</>
                  : <>
                    <b>Save and install</b> writes the file with <code>enabled: true</code> and reconciles. <b>Save, keep paused</b> writes{' '}
                    <code>enabled: false</code>: the row appears, nothing is installed, and Run now still works, so a new job can be tried by hand first.
                  </>}
              </div>
            )}
          </>
        )}
      </aside>
    </div>
  );
}
