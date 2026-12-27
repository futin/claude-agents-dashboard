/** Why a usage page gets nothing new: which of the two recording gates is shut. Every notice about it asks here (`test/guards/recording-gate.test.ts`). */
import type { UsageRecording } from '../../../shared/types';

/** What every usage page says with `SHOW_USAGE=false`. It does not point at Settings: the switch there cannot start recording on such a server. */
export const USAGE_OFF_TEXT = 'Usage is turned off on this server (SHOW_USAGE=false), so nothing is being recorded.';

/** `setting`: Record usage history is off, and the page advises turning it on in its own words. `usage-off`: the page prints {@link USAGE_OFF_TEXT}. */
export function notRecording(body: UsageRecording): null | 'setting' | 'usage-off' {
  if (body.usageOff) return 'usage-off';
  return body.recording ? null : 'setting';
}
