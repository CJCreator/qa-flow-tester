// Shared by the wizard's click tests (files that start with `// @vitest-environment happy-dom`).
// Renders into a real DOM with React's own `act`, and fakes the network only: `fetch` and `EventSource`.
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { vi } from 'vitest';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

export interface Call {
  method: string;
  path: string;
  body: string | undefined;
}

/** What a fake route answers: a status code and a JSON body. */
export type Reply = { status?: number; body?: unknown };
export type Route = (call: Call) => Reply | Promise<Reply>;

/**
 * A fake runner behind `fetch`. Routes are keyed `METHOD path`; anything else answers 404 and is still recorded,
 * so a failing test can print what the screen asked for.
 */
export function fakeRunner(routes: Record<string, Route>) {
  const calls: Call[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      'http://localhost'
    );
    const call: Call = {
      method: (init.method || 'GET').toUpperCase(),
      path: url.pathname,
      body: typeof init.body === 'string' ? init.body : undefined,
    };
    calls.push(call);
    const route = routes[`${call.method} ${call.path}`];
    const reply = route ? await route(call) : { status: 404, body: { error: 'Not found' } };
    return new Response(JSON.stringify(reply.body ?? {}), {
      status: reply.status ?? 200,
      headers: { 'Content-Type': 'application/json' },
    });
  });
  vi.stubGlobal('fetch', fetchMock);
  // The runner's live events: a stream that stays open and never sends anything.
  vi.stubGlobal(
    'EventSource',
    class {
      onopen: (() => void) | null = null;
      onmessage: ((e: MessageEvent) => void) | null = null;
      onerror: (() => void) | null = null;
      readyState = 0;
      addEventListener() {}
      removeEventListener() {}
      close() {
        this.readyState = 2;
      }
    }
  );
  return {
    calls,
    /** The calls to one path, optionally of one method. */
    to: (path: string, method?: string) => calls.filter((c) => c.path === path && (!method || c.method === method)),
    /** Every path asked for, for a failure message. */
    paths: () => calls.map((c) => `${c.method} ${c.path}`).join('\n'),
  };
}

/** Renders into a fresh container on document.body. */
export function render(element: ReactElement): { container: HTMLElement; unmount: () => void } {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement('div');
  document.body.appendChild(container);
  let root: Root;
  act(() => {
    root = createRoot(container);
    root.render(element);
  });
  return {
    container,
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

/** Lets timers, fetches and React updates run until `check` returns something truthy, or throws after `timeoutMs`. */
export async function waitFor<T>(
  check: () => T,
  what: string | (() => string),
  timeoutMs = 4000
): Promise<NonNullable<T>> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value) return value as NonNullable<T>;
    if (Date.now() > until) throw new Error(`Timed out waiting for: ${typeof what === 'function' ? what() : what}`);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 25));
    });
  }
}

/** The first button whose visible text contains `text`. */
export function buttonWithText(text: string): HTMLButtonElement | null {
  return (
    (Array.from(document.querySelectorAll('button')).find((b) => (b.textContent || '').includes(text)) as
      HTMLButtonElement | undefined) ?? null
  );
}

/** Whether the page shows `text` anywhere. */
export function shows(text: string): boolean {
  return (document.body.textContent || '').includes(text);
}

export async function click(el: HTMLElement): Promise<void> {
  await act(async () => {
    el.click();
  });
}
