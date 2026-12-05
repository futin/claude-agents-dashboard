import { useCallback, useEffect, useRef, useState } from 'react';

import { useAnswerToken } from './useAnswerToken';
import { boundedFetch } from '../lib/pollSeq';
import { postWrite } from '../lib/postWrite';
import { acceptSnapshot, addSavingKeys, removeSavingKeys, settingsSaveOutcome } from '../lib/serverSettingsSave';
import type { NotifyPatch, ServerSettings, ServerSettingsPatch } from '../../../shared/types';

/** What a caller can ask about: any key a save can carry, the notify policy included. */
export type SavingKey = keyof ServerSettingsPatch;

export interface ServerSettingsControl {
  state: ServerSettings | null;
  /**
   * The one GET threw, timed out or answered without a snapshot, and no save has filled `state` since. False while the GET is in flight, so it tells
   * "could not read" apart from "still loading" — both read `state === null`.
   */
  loadFailed: boolean;
  /**
   * Is *this* setting the one currently in flight?
   *
   * Keyed rather than a single boolean because every control on the page shares
   * one `save`, so a plain flag made a push toggle light up the `saving…` next to
   * `Away after` and `Answer window` — two rows the user did not touch, which
   * flicker as the span mounts and unmounts inside their flex control.
   */
  isSaving: (key: SavingKey) => boolean;
  /** Set when the server refused the token. */
  needsToken: boolean;
  /** Set when the server says this network is read-only: no token can help, so the surface says so instead of prompting. */
  readOnly: boolean;
  /** Why the last save did not land — a 400, a 500, no answer — or null. A 403 is `needsToken` / `readOnly` instead. */
  saveError: string | null;
  save: (patch: ServerSettingsPatch) => Promise<void>;
  /** Patch one or more notify keys. Merged server-side, so send only what changed. */
  saveNotify: (patch: NotifyPatch) => Promise<void>;
}

/**
 * The handful of settings that can't be per-device, over `GET/POST
 * /api/settings`. Today that is the idle threshold, the answer window, the
 * push-notification policy, the usage-recording switch and the tailnet-trust switch — see
 * `server/lib/settings.ts` for why they can't live in localStorage with the
 * rest. (Recording is the clearest case: a per-device toggle cannot start a
 * server-side timer.)
 *
 * Fetched once when the Settings page opens rather than polled: unlike the
 * remote-answer switch, nothing else in the app flips this behind your back.
 */
export function useServerSettings(): ServerSettingsControl {
  const [state, setState] = useState<ServerSettings | null>(null);
  /** The keys of every save still in flight, as a multiset (`addSavingKeys`). */
  const [savingKeys, setSavingKeys] = useState<readonly string[]>([]);
  const [needsToken, setNeedsToken] = useState(false);
  const [readOnly, setReadOnly] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [token] = useAnswerToken();
  /** Send order of the saves (`issued`) and of the snapshot on screen (`applied`), so an older answer arriving last cannot overwrite a newer one. */
  const issued = useRef(0);
  const applied = useRef(0);

  useEffect(() => {
    let live = true;
    // Numbered from the saves' counter: a save sent after this GET answers with a newer snapshot, so a slow GET landing last must not overwrite it.
    const seq = ++issued.current;
    void (async () => {
      try {
        const res = await boundedFetch('/api/settings');
        const body = (await res.json()) as ServerSettings;
        if (!live) return;
        if (typeof body?.idleSecs !== 'number') {
          // A 500's `{error}` included: no snapshot. A save that already answered has one on screen, so only an empty page reports the failure.
          if (applied.current === 0) setLoadFailed(true);
        } else if (acceptSnapshot(applied.current, seq)) {
          applied.current = seq;
          setState(body);
          setLoadFailed(false);
        }
      } catch {
        // Leave state null — the page hides the server-backed controls rather than showing a wrong value, and says why.
        if (live && applied.current === 0) setLoadFailed(true);
      }
    })();
    return () => { live = false; };
  }, []);

  const save = useCallback(async (patch: ServerSettingsPatch) => {
    // The patch names what is being saved, so the rows don't have to be told.
    const keys = Object.keys(patch);
    const seq = ++issued.current;
    setSavingKeys(prev => addSavingKeys(prev, keys));
    try {
      const result = await postWrite('/api/settings', { token, body: patch });
      // A network failure is status 0: the row keeps the server's last number, and the page says why.
      const outcome = settingsSaveOutcome(result);
      setSaveError(outcome.saveError);
      if (outcome.flags) {
        setReadOnly(outcome.flags.readOnly);
        setNeedsToken(outcome.flags.needsToken);
      }
      if (outcome.state && acceptSnapshot(applied.current, seq)) {
        applied.current = seq;
        setState(outcome.state);
        setLoadFailed(false);
      }
    } finally {
      setSavingKeys(prev => removeSavingKeys(prev, keys));
    }
  }, [token]);

  const isSaving = useCallback((key: SavingKey) => savingKeys.includes(key), [savingKeys]);

  // The server merges a partial `notify` block, so a single flipped checkbox is
  // the whole request — no need to round-trip the rest of the policy.
  const saveNotify = useCallback(
    (patch: NotifyPatch) => save({ notify: patch }),
    [save]
  );

  return { state, loadFailed, isSaving, needsToken, readOnly, saveError, save, saveNotify };
}
