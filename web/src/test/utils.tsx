/** Shared helpers for component/screen tests. */
import type { ReactElement, ReactNode } from 'react';
import { render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ToastProvider } from '../components/Toast';

/** Render inside a router + toast provider (what every screen expects). */
export function renderScreen(ui: ReactElement, { route = '/' }: { route?: string } = {}) {
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <MemoryRouter initialEntries={[route]}>
      <ToastProvider>{children}</ToastProvider>
    </MemoryRouter>
  );
  return render(ui, { wrapper: Wrapper });
}

/** A JSON Response for fetch mocks. */
export function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
    ...init,
  });
}

/** The standard error envelope as a Response. */
export function errorResponse(
  status: number,
  code: string,
  message = 'nope',
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify({ error: { code, message } }), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

/** Deferred promise for controlling async ordering in tests. */
export function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
