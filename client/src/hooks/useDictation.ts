import { useCallback, useEffect, useRef, useState } from 'react';

import { micErrorMessage, pickMimeType, transcribeErrorText } from '../lib/dictation';
import { useAnswerToken } from './useAnswerToken';
import { LONG_WRITE_TIMEOUT_MS, postWrite } from '../lib/postWrite';
import type { TranscribeResponse } from '../../../shared/types';

/** Hard ceiling on one take, so a forgotten recording cannot run to tab death. */
const MAX_SECS = 120;

export type DictationPhase = 'idle' | 'requesting' | 'recording' | 'transcribing';

export interface DictationState {
  phase: DictationPhase;
  /** A take is being recorded or transcribed. Not while the permission prompt is up: nothing has been said yet. */
  live: boolean;
  elapsed: number;
  error: string;
  toggle: () => void;
  clearError: () => void;
}

/**
 * Tap to record, tap to stop, upload, hand the text back.
 *
 * Owns MediaRecorder and nothing else — the transcript leaves through
 * `onText`, so the hook never knows a textarea exists. Called by the component that holds that text, never by a composer: an unmount drops the take, and a
 * composer leaves the screen while its text lives on (#1013). Every exit path stops
 * the MediaStream's tracks: a mic indicator still lit after you stopped reads
 * as a bug, and on iOS it is one.
 */
export function useDictation(onText: (text: string) => void): DictationState {
  const [phase, setPhase] = useState<DictationPhase>('idle');
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState('');
  const [token] = useAnswerToken();
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  // Same liveness idiom as useRemoteAnswer.ts's `let live`, adapted to a ref:
  // `start` is a memoized callback that outlives any one effect run, so the
  // flag has to survive in something a later effect can still flip off.
  const liveRef = useRef(true);
  const uploadRef = useRef<AbortController | null>(null);

  const stopTracks = useCallback(() => {
    streamRef.current?.getTracks().forEach(t => t.stop());
    streamRef.current = null;
  }, []);

  // Elapsed tick + the 120s cap, both driven off one interval.
  useEffect(() => {
    if (phase !== 'recording') return;
    setElapsed(0);
    const started = Date.now();
    const timer = setInterval(() => {
      const secs = Math.floor((Date.now() - started) / 1000);
      setElapsed(secs);
      if (secs >= MAX_SECS) recorderRef.current?.stop();
    }, 1000);
    return () => clearInterval(timer);
  }, [phase]);

  // A drawer that closes mid-take must not leave the mic open, nor the upload
  // running: the server transcribes one clip at a time, and frees that slot
  // when the request goes away (#862). Also flips
  // `liveRef`: this covers a stream already captured in `streamRef`; the flag
  // covers one still resolving (see `start`'s check right after the await).
  useEffect(() => {
    liveRef.current = true;
    return () => {
      liveRef.current = false;
      stopTracks();
      uploadRef.current?.abort();
    };
  }, [stopTracks]);

  const upload = useCallback(async (blob: Blob) => {
    // `rec.onstop` can still call this after the drawer that started the
    // recording is gone: ending a stream's tracks (the unmount cleanup above)
    // makes the stream inactive, which per the MediaStream Recording spec
    // stops the recorder and fires `stop` on its way out. The mic is already
    // released at that point — uploading anyway would just spend the
    // single-flight slot on a transcript nobody is left to receive.
    if (!liveRef.current) return;
    setPhase('transcribing');
    const gone = new AbortController();
    uploadRef.current = gone;
    try {
      // A network failure is status 0, which transcribeErrorText reads as 'transcription failed'.
      const r = await postWrite('/api/transcribe', { token, raw: { body: blob, contentType: blob.type || 'audio/mp4' }, timeoutMs: LONG_WRITE_TIMEOUT_MS, signal: gone.signal });
      if (gone.signal.aborted) return;
      if (!r.ok) {
        setError(transcribeErrorText(r.status, r.body));
        return;
      }
      const text = r.body !== null && typeof r.body === 'object' ? (r.body as Partial<TranscribeResponse>).text : undefined;
      if (typeof text !== 'string') setError('transcription failed');
      else if (!text) setError('nothing heard');
      else onText(text);
    } finally {
      if (!gone.signal.aborted) setPhase('idle');
    }
  }, [token, onText]);

  const start = useCallback(async () => {
    setError('');
    setPhase('requesting');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!liveRef.current) {
        // The drawer closed while the permission prompt was still open — the mount that
        // asked for this stream is gone, so arm nothing and release it now;
        // nothing will ever call stopTracks() for it again otherwise.
        stream.getTracks().forEach(t => t.stop());
        return;
      }
      streamRef.current = stream;
      const mimeType = pickMimeType(t => MediaRecorder.isTypeSupported(t));
      const rec = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      const chunks: Blob[] = [];
      rec.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
      rec.onstop = () => {
        stopTracks();
        void upload(new Blob(chunks, { type: rec.mimeType || mimeType || 'audio/mp4' }));
      };
      recorderRef.current = rec;
      rec.start();
      setPhase('recording');
    } catch (e) {
      stopTracks();
      setError(micErrorMessage(e));
      setPhase('idle');
    }
  }, [stopTracks, upload]);

  const toggle = useCallback(() => {
    if (phase === 'recording') recorderRef.current?.stop();
    else if (phase === 'idle') void start();
  }, [phase, start]);

  const clearError = useCallback(() => setError(''), []);

  return { phase, live: phase === 'recording' || phase === 'transcribing', elapsed, error, toggle, clearError };
}
