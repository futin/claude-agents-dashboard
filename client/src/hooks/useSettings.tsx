import { createContext, useCallback, useContext, useEffect, useMemo, type ReactNode } from 'react';

import { usePersistedState } from './usePersistedState';
import { resetPersisted } from '../lib/persistedReset';
import { clampSettings, DEFAULT_SETTINGS, type Settings } from '../lib/settings';

interface SettingsControl {
  settings: Settings;
  /** Merge a partial change. Always re-clamped, so no caller can store a bad value. */
  update: (patch: Partial<Settings>) => void;
  /** Back to defaults, and clear the other view-state keys with it. */
  reset: () => void;
}

const SettingsContext = createContext<SettingsControl | null>(null);

/**
 * View-state keys the Reset button clears alongside the settings themselves.
 *
 * Every persisted localStorage key in the app except two: `management.syncRuns`,
 * the live Sync runs, since forgetting one would let a second start beside it;
 * and `dashboard.answerToken`, which is a credential rather than a view state: Reset is a "put the board
 * back the way it shipped" button, not a sign-out, and clearing the token would
 * silently disarm every route behind the write gate for a browser that needs the token (see remote-access.md).
 */
export const OWNED_KEYS = [
  // The account picked in the header.
  'dashboard.account',
  'dashboard.view', 'dashboard.layout', 'dashboard.section', 'dashboard.chatFilter',
  'dashboard.analyticsView', 'dashboard.analyticsLayout',
  'configs.scope', 'configs.type', 'configs.item', 'configs.collapsed',
  // The Git sub-view's layout: a live key despite the `management.` prefix the pre-rename keys below share.
  'management.gitLayout',
  // Management › Projects' layout: live, like the Git one above.
  'management.projectsLayout',
  // The Git Inbox tile filter: live, like the layouts above.
  'management.gitInboxFilter',
  // The Git Inspector's picked repo: live, like the Inbox filter above.
  'management.gitInspectorRepo',
  // Usage › History's range.
  'usage.historyDays',
  // The What's new unseen dot: ui-kit's useWhatsNew writes it raw under LAST_SEEN_KEY (lib/releases.ts), and reseeds it without a dot once cleared.
  'dashboard.releases.lastSeen',
  // The pre-rename keys: nothing writes them now (D13, no migration), but Reset still sweeps what an older build left behind.
  'management.scope', 'management.type', 'management.collapsed',
  // The removed CodeGraph sub-view's layout and Inbox filter: nothing writes them now either, but Reset sweeps what a device that used it kept.
  'management.codegraphLayout', 'management.codegraphInboxFilter'
];

/**
 * Per-device settings for the whole app.
 *
 * A context rather than props because the consumers are scattered and deep: four
 * polling hooks want `refreshMs`, the sessions poll wants the scan knobs, and
 * the alert hook wants two booleans. Prop-drilling that through
 * App → SessionsView → ChatDrawer would touch every component in between for no
 * gain.
 *
 * Storage is the existing `usePersistedState`, which already shallow-merges the
 * stored blob over the defaults — so a value written before a field existed
 * still picks that field's default up. `clampSettings` runs on top of the merge
 * to bound anything hand-edited or left over from an older release.
 */
export function SettingsProvider({ children }: { children: ReactNode }) {
  const [stored, setStored] = usePersistedState<Settings>('dashboard.settings', DEFAULT_SETTINGS);
  const settings = useMemo(() => clampSettings(stored), [stored]);

  const update = useCallback(
    (patch: Partial<Settings>) => setStored(clampSettings({ ...settings, ...patch })),
    [settings, setStored]
  );

  const reset = useCallback(() => {
    resetPersisted(OWNED_KEYS);
    setStored(DEFAULT_SETTINGS);
  }, [setStored]);

  // Theme, density and width are pure CSS: everything downstream keys off these
  // attributes, so no component re-renders when they change. The same attributes
  // are stamped pre-paint by the inline script in index.html — this effect keeps
  // them in step afterwards.
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = settings.theme;
    root.dataset.density = settings.density;
    root.dataset.width = settings.contentWidth;
    root.style.setProperty('--font-scale', String(settings.fontScale / 100));
  }, [settings.theme, settings.density, settings.contentWidth, settings.fontScale]);

  const value = useMemo(() => ({ settings, update, reset }), [settings, update, reset]);
  return <SettingsContext.Provider value={value}>{children}</SettingsContext.Provider>;
}

/**
 * The current settings. Falls back to the defaults outside a provider so a
 * component rendered in isolation (or a test) still works — the settings are a
 * preference layer, never a precondition.
 */
export function useSettings(): SettingsControl {
  const ctx = useContext(SettingsContext);
  return ctx ?? { settings: DEFAULT_SETTINGS, update: () => {}, reset: () => {} };
}
