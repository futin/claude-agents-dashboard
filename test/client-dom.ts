/**
 * A browser for client hook and component tests: a happy-dom window installed as the globals the client reads (`window`, `document`, `localStorage`, …),
 * a `fetch` stub that answers from a handler and records every call, intervals that run only when a test says so, `renderHook`, which mounts a hook
 * through react-dom inside `act`, and `render` with `click` / `typeInto` / `keyDown` / `blur` for a component tree, queried by its CSS class names.
 *
 * The globals exist only between `installDom()` and its `restore()`, both inside one suite's `run()`: `test/run-all.ts` imports every suite before the
 * first `run()`, and runs them one at a time, so a `window` set at module level would change what every later-imported module sees. For the same reason
 * react-dom is imported inside `renderHook`, after the globals are in: it reads `window` once, when it loads.
 */
import { Window } from 'happy-dom';
import { act, createElement, type ReactElement, type ReactNode } from 'react';

/** One recorded `fetch` call: the URL as a string and the init the hook passed. */
export interface FetchCall { url: string; init: RequestInit | undefined }

/** What a fetch handler returns: a `Response`, or a value that is sent as a 200 JSON body. Throwing rejects the fetch, as a network failure does. */
export type FetchHandler = (url: string, init: RequestInit | undefined) => Response | unknown | Promise<Response | unknown>;

export interface Dom {
  window: Window;
  /** Every `fetch` since install or the last `calls.length = 0`, in order. */
  calls: FetchCall[];
  /** Replace the handler `fetch` answers from. The default answers 404 with `{}`. */
  onFetch(handler: FetchHandler): void;
  /** Run every live interval's callback once, in the order they were set, then let the promises they started settle (inside `act`). With `ms`, only the
   * intervals of that delay. */
  tick(ms?: number): Promise<void>;
  /** How many intervals are set and not yet cleared. */
  intervals(): number;
  restore(): Promise<void>;
}

/** A JSON `Response` with the given status. */
export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** Let pending promise chains and the fetch stub's microtasks finish, inside `act` so React applies the state they set. */
export async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 5; i++) await new Promise<void>(r => setImmediate(r));
  });
}

const GLOBALS = [
  'window', 'document', 'navigator', 'localStorage', 'sessionStorage', 'location', 'history', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement',
  'Element', 'Node', 'Text', 'Event', 'CustomEvent', 'KeyboardEvent', 'MouseEvent', 'FocusEvent', 'PointerEvent', 'StorageEvent', 'MutationObserver',
  'ResizeObserver', 'IntersectionObserver', 'getComputedStyle', 'matchMedia', 'requestAnimationFrame', 'cancelAnimationFrame', 'DOMParser'
] as const;

export function installDom(url = 'http://localhost:5174/'): Dom {
  const window = new Window({ url, settings: { disableCSSFileLoading: true, disableJavaScriptFileLoading: true } });
  const g = globalThis as Record<string, unknown>;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const put = (name: string, value: unknown) => {
    if (!saved.has(name)) saved.set(name, Object.getOwnPropertyDescriptor(g, name));
    Object.defineProperty(g, name, { value, configurable: true, writable: true, enumerable: true });
  };
  for (const name of GLOBALS) {
    const value = name === 'window' ? window : (window as unknown as Record<string, unknown>)[name];
    put(name, typeof value === 'function' && /^[a-z]/.test(name) ? (value as (...a: unknown[]) => unknown).bind(window) : value);
  }
  put('IS_REACT_ACT_ENVIRONMENT', true);

  const calls: FetchCall[] = [];
  let handler: FetchHandler = () => json({}, 404);
  const fetchStub = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url: u, init });
    const out = await handler(u, init);
    return out instanceof Response ? out : json(out);
  };
  put('fetch', fetchStub);
  (window as unknown as Record<string, unknown>).fetch = fetchStub;

  // Intervals never fire on their own: a poll under test runs once on mount, and again only when the test calls tick().
  const live = new Map<number, { fn: () => void; ms: number | undefined }>();
  let nextId = 1;
  const setIntervalFake = (fn: () => void, ms?: number) => { const id = nextId++; live.set(id, { fn, ms }); return id; };
  const clearIntervalFake = (id: number | undefined) => { if (id !== undefined) live.delete(id); };
  put('setInterval', setIntervalFake);
  put('clearInterval', clearIntervalFake);
  const w = window as unknown as Record<string, unknown>;
  const windowTimers = { setInterval: w.setInterval, clearInterval: w.clearInterval };
  w.setInterval = setIntervalFake;
  w.clearInterval = clearIntervalFake;

  return {
    window,
    calls,
    onFetch(h) { handler = h; },
    async tick(ms) {
      await act(async () => { for (const i of [...live.values()]) if (ms === undefined || i.ms === ms) i.fn(); });
      await settle();
    },
    intervals: () => live.size,
    async restore() {
      w.setInterval = windowTimers.setInterval;
      w.clearInterval = windowTimers.clearInterval;
      for (const [name, desc] of saved) {
        if (desc) Object.defineProperty(g, name, desc);
        else delete g[name];
      }
      await window.happyDOM.close();
    }
  };
}

export interface Rendered<P, R> {
  /** The hook's latest return value. */
  result: { current: R };
  /** How many times the probe rendered. */
  renders: () => number;
  rerender(props: P): Promise<void>;
  unmount(): Promise<void>;
}

/**
 * Mount `hook(props)` in a probe component under `installDom()`'s window, optionally inside `wrap` (a provider), and let its first effects and fetches
 * settle. `result.current` is what the hook returned on its latest render.
 */
export async function renderHook<P, R>(hook: (props: P) => R, props: NoInfer<P>, wrap?: (children: ReactNode) => ReactElement): Promise<Rendered<P, R>> {
  const { createRoot } = await import('react-dom/client');
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const result = { current: undefined as R };
  let count = 0;
  function Probe({ p }: { p: P }): null {
    count++;
    result.current = hook(p);
    return null;
  }
  const element = (p: P): ReactElement => (wrap ? wrap(createElement(Probe, { p })) : createElement(Probe, { p }));
  await act(async () => { root.render(element(props)); });
  await settle();
  return {
    result,
    renders: () => count,
    async rerender(p) {
      await act(async () => { root.render(element(p)); });
      await settle();
    },
    async unmount() {
      await act(async () => { root.unmount(); });
      container.remove();
    }
  };
}

export interface Mounted {
  /** The div the element rendered into, attached to `document.body`. Query it by the stable CSS class names (`.qp-send`), as the visual suite does. */
  container: HTMLElement;
  rerender(element: ReactElement): Promise<void>;
  unmount(): Promise<void>;
}

/** Mount a component tree under `installDom()`'s window and let its first effects and fetches settle — `renderHook`'s counterpart for components. */
export async function render(element: ReactElement): Promise<Mounted> {
  const { createRoot } = await import('react-dom/client');
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(element); });
  await settle();
  return {
    container,
    async rerender(next) {
      await act(async () => { root.render(next); });
      await settle();
    },
    async unmount() {
      await act(async () => { root.unmount(); });
      container.remove();
    }
  };
}

/** `root.querySelector(selector)`, failing the case with the selector when nothing matches rather than handing back null. */
export function $<E extends Element = HTMLElement>(root: ParentNode, selector: string): E {
  const el = root.querySelector<E>(selector);
  if (!el) throw new Error(`no element matches ${selector}`);
  return el;
}

/** Click `el` the way a user does — a bubbling click event React's root listener sees — then let what it started settle. */
export async function click(el: Element): Promise<void> {
  await act(async () => { el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); });
  await settle();
}

/**
 * Put `text` in an input or textarea as typing would end up: the value set through the element prototype's own setter (React's value tracker would
 * swallow a plain assignment as its own write) and one bubbling `input` event, which is what React's `onChange` listens to.
 */
export async function typeInto(el: HTMLInputElement | HTMLTextAreaElement, text: string): Promise<void> {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, text);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await settle();
}

/** Dispatch a bubbling `keydown` for `key` on `el` (Enter, Escape, …). */
export async function keyDown(el: Element, key: string): Promise<void> {
  await act(async () => { el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); });
  await settle();
}

/** Move focus off `el` as React sees it: its `onBlur` listens to the bubbling `focusout`, which is sent whether or not `el` held focus. */
export async function blur(el: HTMLElement): Promise<void> {
  await act(async () => { el.dispatchEvent(new FocusEvent('focusout', { bubbles: true })); });
  await settle();
}

/** The pass/fail wrapper every suite here uses, async so a case can await the hook. */
export async function test(name: string, fn: () => Promise<void> | void): Promise<boolean> {
  try { await fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}
