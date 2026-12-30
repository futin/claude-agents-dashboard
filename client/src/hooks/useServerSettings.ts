import { useCallback, useEffect, useRef, useState } from 'react';

import { useAnswerToken } from './useAnswerToken';
import { boundedFetch } from '../lib/pollSeq';
import { postWrite } from '../lib/postWrite';
import {
  acceptSnapshot, addSavingKeys, applyRefusal, removeSavingKeys, settingsSaveOutcome, type HeldRefusals, type SaveRefusal
} from '../lib/serverSettingsSave';
import type { NotifyPatch, ServerSettings, ServerSettingsPatch } from '../../../shared/types';

/** What a caller can ask about: any key a save can carry, the notify policy included. */
export type SavingKey = keyof ServerSettingsPatch;

export interface ServerSettingsControl {
  state: ServerSettings | null;
  /**
   * The last GET threw, timed out or answered without a snapshot, and nothing has filled `state` since. False while the first GET is in flight, so it tells
   * "could not read" apart from "still loading" — both read `state === null`. It stays true while `load` tries again.
   */
  loadFailed: boolean;
  /** Read the settings again, for a page that comes back to `state === null`. Does nothing while a read is out. */
  load: () => Promise<void>;
  /**
   * Is *this* setting the one currently in flight?
   *
   * Keyed rather than a single boolean because every control on the page shares
   * one `save`, so a plain flag made a push toggle light up the `saving…` next to
   * `Away after` and `Answer window` — two rows the user did not touch, which
   * flicker as the span mounts and unmounts inside their flex control.
   */
  isSaving: (key: SavingKey) => boolean;
  /**
   * The refusal still held for *this* setting, keyed like `isSaving` so the reason shows in the card that was used; `not-on-disk` is no refusal, the save
   * landed and is gone at a restart. Null means there is nothing to say, and not that its last save landed: an accepted save of another setting clears a 403
   * here too (`applyRefusal`).
   */
  refusalOf: (key: SavingKey) => SaveRefusal | null;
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
 * Shared and Local are one mounted view, so a read that failed is sent again by
 * the view, through `load`, when it comes back to Shared.
 */
export function useServerSettings(): ServerSettingsControl {
  const [state, setState] = useState<ServerSettings | null>(null);
  /** The keys of every save still in flight, as a multiset (`addSavingKeys`). */
  const [savingKeys, setSavingKeys] = useState<readonly string[]>([]);
  const [refusals, setRefusals] = useState<HeldRefusals>({});
  const [loadFailed, setLoadFailed] = useState(false);
  const [token] = useAnswerToken();
  /** Send order of the saves (`issued`) and of the snapshot on screen (`applied`), so an older answer arriving last cannot overwrite a newer one. */
  const issued = useRef(0);
  const applied = useRef(0);
  const reading = useRef(false);
  /** A ref and not a flag in the effect: StrictMode runs the effect twice, and the second run must keep the answer to the read the first one sent. */
  const live = useRef(false);

  const load = useCallback(async () => {
    if (reading.current) return;
    reading.current = true;
    // Numbered from the saves' counter: a save sent after this GET answers with a newer snapshot, so a slow GET landing last must not overwrite it.
    const seq = ++issued.current;
    try {
      const res = await boundedFetch('/api/settings');
      const body = (await res.json()) as ServerSettings;
      if (!live.current) return;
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
      if (live.current && applied.current === 0) setLoadFailed(true);
    } finally {
      reading.current = false;
    }
  }, []);

  useEffect(() => {
    live.current = true;
    void load();
    return () => { live.current = false; };
  }, [load]);

  const save = useCallback(async (patch: ServerSettingsPatch) => {
    // The patch names what is being saved, so the rows don't have to be told.
    const keys = Object.keys(patch);
    const seq = ++issued.current;
    setSavingKeys(prev => addSavingKeys(prev, keys));
    try {
      const result = await postWrite('/api/settings', { token, body: patch });
      // A network failure is status 0: the row keeps the server's last number, and the page says why.
      const outcome = settingsSaveOutcome(result);
      setRefusals(prev => applyRefusal(prev, keys, outcome.refusal));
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
  const refusalOf = useCallback((key: SavingKey) => refusals[key] ?? null, [refusals]);

  // The server merges a partial `notify` block, so a single flipped checkbox is
  // the whole request — no need to round-trip the rest of the policy.
  const saveNotify = useCallback(
    (patch: NotifyPatch) => save({ notify: patch }),
    [save]
  );

  return { state, loadFailed, load, isSaving, refusalOf, save, saveNotify };
}
