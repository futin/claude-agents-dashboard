import { useEffect, useRef, useState } from 'react';

import { Select, SettingsGroup, SettingsRow } from './SettingsRow';
import { useAccounts } from '../../hooks/useAccounts';
import { useAnswerToken } from '../../hooks/useAnswerToken';
import { accountFill, hasLogin } from '../../lib/accounts';
import { formatAgo } from '../../lib/format';
import { NETWORK_TEXT, postWrite, replyError } from '../../lib/postWrite';
import { documentVisibility, startVisiblePoll } from '../../lib/visiblePoll';
import { READ_ONLY_TEXT, needsTokenText } from '../../lib/writeRefusal';
import type {
  AccountColor, AccountDefaultRequest, AccountInfo, AccountPatch, AccountSignIn, AccountSignInRequest, AccountsResponse
} from '../../../../shared/types';

/** While Claude's page is open in a browser the server learns the outcome on its own, and the card should show it soon after. */
const SIGN_IN_POLL_MS = 2_000;
/** How many of those polls wait for a login that came back to be read: a source that hangs would keep the server at it. */
const READ_POLLS = 15;
const COLORS: readonly AccountColor[] = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6'];

/** One write under `/api/accounts/`; null when it went through, else why it did not. */
type Send = (path: string, body: object) => Promise<string | null>;

/** A login that is here and no longer works, as far as the last read of it tells. */
const loginEnded = (a: AccountInfo): boolean => a.signedIn && (a.usageStatus === 'token-expired' || a.usageStatus === 'signed-out');

/** Settings › Shared › Accounts: which account new sessions run on, what each is called, and signing one in. See docs/subsystems/accounts.md. */
export function AccountsCard() {
  const { data, apply, reload } = useAccounts();
  const [token] = useAnswerToken();
  const send: Send = async (path, body) => {
    const r = await postWrite(`/api/accounts/${path}`, { token, body });
    if (r.ok) { apply(r.body as AccountsResponse); return null; }
    if (r.refusal) return r.refusal === 'token' ? needsTokenText('Accounts', 'need') : READ_ONLY_TEXT;
    return r.status === 0 ? NETWORK_TEXT : replyError(r.body) ?? `The server answered ${r.status}.`;
  };
  return data && <Card data={data} send={send} reload={reload} />;
}

function Card({ data, send, reload }: { data: AccountsResponse; send: Send; reload: () => void }) {
  const { accounts, editable, signIn } = data;
  const several = accounts.length > 1;
  const waiting = signIn?.state === 'waiting' ? signIn : null;
  const [adding, setAdding] = useState(false);
  const [signInError, setSignInError] = useState<string | null>(null);
  const [defaultError, setDefaultError] = useState<string | null>(null);
  // The server keeps the last outcome, so only a card that saw the sign-in open says how it ended.
  const [watched, setWatched] = useState<{ asked: string | null } | null>(null);
  const [gaveUp, setGaveUp] = useState(false);
  // The server's word, not `watched`: the login may have come back while Settings was closed.
  const back = signIn?.state === 'done' && signIn.reading ? accounts.find(a => a.accountUuid === signIn.accountUuid) : undefined;
  const reading = !!back && loginEnded(back) && !gaveUp;
  // State alone lets a second click through before the first one has rendered.
  const sending = useRef(false);
  const nameInputs = useRef(new Map<string, HTMLInputElement>());

  useEffect(() => {
    if (!waiting) return;
    setWatched(w => w ?? { asked: waiting.accountUuid });
    setGaveUp(false);
    setAdding(false);
    const stop = startVisiblePoll({ ...documentVisibility(), poll: reload, intervalMs: SIGN_IN_POLL_MS, pollOnStart: false });
    // Whatever went wrong with a click was about this sign-in, which is over.
    return () => { stop(); setSignInError(null); };
  }, [!!waiting, reload]);

  useEffect(() => {
    if (!reading) return;
    let left = READ_POLLS;
    const poll = () => { if (left-- > 0) reload(); else setGaveUp(true); };
    return startVisiblePoll({ ...documentVisibility(), poll, intervalMs: SIGN_IN_POLL_MS, pollOnStart: false });
  }, [reading, reload]);

  useEffect(() => {
    if (!watched || watched.asked !== null || signIn?.state !== 'done' || !signIn.accountUuid) return;
    const input = nameInputs.current.get(signIn.accountUuid);
    if (!input) return; // its row comes with a later answer
    input.focus();
    input.select();
    setWatched(null);
  }, [watched, signIn, accounts]);

  async function startSignIn(accountUuid?: string) {
    if (sending.current) return;
    sending.current = true;
    setWatched(null);
    setSignInError(await send('sign-in', (accountUuid ? { accountUuid } : {}) satisfies AccountSignInRequest));
    sending.current = false;
  }

  return (
    <SettingsGroup className="accts" title="Accounts" sub={`Claude logins on this ${data.mac ? 'Mac' : 'machine'}`}>
      {several && (
        <SettingsRow name="New sessions run on" hint="Also used by routines, backlog-manager and audit-manager">
          <DefaultSelect data={data} onPick={async uuid => setDefaultError(await send('default', { accountUuid: uuid } satisfies AccountDefaultRequest))} />
        </SettingsRow>
      )}
      {defaultError && <div className="sacc-err" role="alert">{defaultError}</div>}
      {!editable && <div className="sacc-note">Accounts cannot be edited here.</div>}
      {accounts.map(a => (
        <AccountRow
          key={a.accountUuid}
          a={a}
          editable={editable}
          usageShown={data.usageShown}
          onPatch={patch => send(encodeURIComponent(a.accountUuid), patch)}
          onSignIn={waiting || (reading && a === back) ? null : () => void startSignIn(a.accountUuid)}
          nameRef={el => { if (el) nameInputs.current.set(a.accountUuid, el); else nameInputs.current.delete(a.accountUuid); }}
        />
      ))}
      {several && (
        <>
          <p className="sacc-note">Connectors from claude.ai belong to one account. Connect them once on each.</p>
          <p className="sacc-note">Sessions you move between accounts in a terminal are counted for the first account.</p>
        </>
      )}
      {watched && !waiting && signIn && <Ended signIn={signIn} asked={accounts.find(a => a.accountUuid === watched.asked)?.name} />}
      {waiting || adding ? (
        <Steps
          machine={data.machine}
          waiting={!!waiting}
          // Signing in again brings back an account that has its name.
          naming={waiting ? waiting.accountUuid === null : true}
          error={signInError}
          onSignIn={() => void startSignIn()}
          onClose={async () => {
            if (waiting) setSignInError(await send('sign-in/cancel', {}));
            else { setAdding(false); setSignInError(null); }
          }}
        />
      ) : (
        <>
          {signInError && <div className="sacc-err" role="alert">{signInError}</div>}
          <button type="button" className="addb" disabled={!editable} onClick={() => { setAdding(true); setWatched(null); setSignInError(null); }}>Add account</button>
        </>
      )}
    </SettingsGroup>
  );
}

function DefaultSelect({ data, onPick }: { data: AccountsResponse; onPick: (uuid: string) => void }) {
  const options = data.accounts.filter(hasLogin);
  const current = data.accounts.find(a => a.accountUuid === data.defaultAccountUuid);
  const usable = !!current && options.includes(current);
  return (
    <Select aria-label="New sessions run on" value={usable ? current.accountUuid : ''} disabled={!data.editable} onChange={e => onPick(e.currentTarget.value)}>
      {!usable && <option value="" disabled>{current ? `${current.name} is not signed in` : 'Pick an account'}</option>}
      {options.map(a => <option key={a.accountUuid} value={a.accountUuid}>{a.name}</option>)}
    </Select>
  );
}

function AccountRow({ a, editable, usageShown, onPatch, onSignIn, nameRef }: {
  a: AccountInfo; editable: boolean; usageShown: boolean;
  onPatch: (patch: AccountPatch) => Promise<string | null>;
  /** null while a sign-in is open, or this one's login is still to be read: one runs at a time. */
  onSignIn: (() => void) | null;
  nameRef: (el: HTMLInputElement | null) => void;
}) {
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // With usage off no login is read, so a dead one looks like any other.
  const again = loginEnded(a) || (a.signedIn && !usageShown);
  const save = async (patch: AccountPatch): Promise<boolean> => {
    const why = await onPatch(patch);
    setError(why);
    return why === null;
  };
  return (
    <div className="sacc">
      <button
        type="button" className="sacc-av" style={{ background: accountFill(a.color) }} disabled={!editable}
        aria-label={`Change colour of ${a.name}`} aria-expanded={picking} onClick={() => setPicking(!picking)}
      >
        {a.badge}
      </button>
      <TextField label="Name" value={a.name} isSet={a.nameSet} disabled={!editable} inputRef={nameRef} onSave={name => save({ name })} onEdit={() => setError(null)} />
      <TextField label="Badge" value={a.badge} isSet={a.badgeSet} disabled={!editable} onSave={badge => save({ badge })} onEdit={() => setError(null)} />
      <span className="inf">
        {a.signedIn ? (
          <>
            {a.plan && <b>{a.plan}</b>}
            {!usageShown ? 'Limits are turned off' : a.readAtMs === null ? 'Limits not read yet' : `Limits read ${formatAgo(a.readAtMs)} ago`}
          </>
        ) : 'Not signed in here'}
      </span>
      {(again || !a.signedIn) && (
        <button type="button" className="addb sacc-in" disabled={!onSignIn} onClick={() => onSignIn?.()}>{again ? 'Sign in again' : 'Sign in'}</button>
      )}
      {picking && editable && (
        <div className="swatches" role="group" aria-label={`Colour of ${a.name}`}>
          {COLORS.map((c, i) => (
            <button
              key={c} type="button" className="swatch" style={{ background: accountFill(c) }} aria-label={`Colour ${i + 1}`} aria-pressed={c === a.color}
              onClick={() => { setPicking(false); void save({ color: c }); }}
            />
          ))}
        </div>
      )}
      {error && <div className="sacc-err" role="alert">{error}</div>}
      {a.ownItems.map(item => <p key={item} className="sacc-own">{item} is this account's own copy. Changes to your main setup do not reach it.</p>)}
    </div>
  );
}

/** Saves on blur and on Enter; emptied, it returns to the account's default. What a refusal turned away stays in the box, to be corrected. */
function TextField({ label, value, isSet, disabled, inputRef, onSave, onEdit }: {
  label: string; value: string; isSet: boolean; disabled: boolean;
  inputRef?: (el: HTMLInputElement | null) => void;
  onSave: (v: string | null) => Promise<boolean>;
  onEdit: () => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [refused, setRefused] = useState(false);
  // The text last sent: Enter and the blur after it are one save.
  const sent = useRef<string | null>(null);

  async function commit() {
    if (draft === null || draft === sent.current) return;
    const text = draft.trim();
    if (text === value || (text === '' && !isSet)) { setDraft(null); return; }
    sent.current = draft;
    const ok = await onSave(text === '' ? null : text);
    setRefused(!ok);
    if (!ok) return;
    sent.current = null;
    // Typing may have gone on while the save was out.
    setDraft(cur => (cur === draft ? null : cur));
  }

  return (
    <label className="sacc-f">
      {label}
      <input
        ref={inputRef} value={draft ?? value} disabled={disabled} aria-invalid={refused || undefined}
        onChange={e => { setDraft(e.currentTarget.value); setRefused(false); sent.current = null; onEdit(); }}
        onBlur={() => void commit()}
        onKeyDown={e => {
          if (e.key !== 'Enter') return;
          if (refused) sent.current = null; // the same text may be tried again
          void commit();
        }}
      />
    </label>
  );
}

function Steps({ machine, waiting, naming, error, onSignIn, onClose }: {
  machine: string; waiting: boolean; naming: boolean; error: string | null; onSignIn: () => void; onClose: () => void;
}) {
  return (
    <div className="steps">
      <ol>
        <li>
          <i aria-hidden="true">1</i>
          <span><b>Sign in</b>A Claude sign-in page opens in the browser on {machine}. Check that it shows the right account.</span>
          {!waiting && <button type="button" className="addb" onClick={onSignIn}>Sign in</button>}
        </li>
        {naming && <li><i aria-hidden="true">2</i><span><b>Name it</b>The account appears in this list, with its limits.</span></li>}
      </ol>
      {error && <div className="sacc-err" role="alert">{error}</div>}
      <div className="steps-wait"><span role="status">Not signed in yet</span><button type="button" className="addb" onClick={onClose}>{waiting ? 'Cancel' : 'Close'}</button></div>
    </div>
  );
}

function Ended({ signIn, asked }: { signIn: AccountSignIn; asked: string | undefined }) {
  const text = signIn.state === 'already' ? `${signIn.name} is already signed in here.`
    : signIn.state === 'changed' ? `This login now belongs to ${signIn.name}.`
    : signIn.state === 'other' ? `${signIn.name} was signed in, not ${asked ?? 'the account you picked'}. The browser may be signed in to that account.`
    : signIn.state === 'unfinished' ? 'Sign-in was not finished.' : null;
  return text && <p className="sacc-said" role="status">{text}</p>;
}
