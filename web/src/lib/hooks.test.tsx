import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import { useAsync } from './useAsync';
import { deferred } from '../test/utils';
import { REVOKE_DELAY_MS, saveBlob } from './download';

describe('useAsync', () => {
  it('loads data and clears loading', async () => {
    const { result } = renderHook(() => useAsync(() => Promise.resolve(42), []));
    expect(result.current.loading).toBe(true);
    await waitFor(() => expect(result.current.data).toBe(42));
    expect(result.current.loading).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it('aborts the request on unmount and never sets state afterwards', async () => {
    let signal!: AbortSignal;
    const d = deferred<number>();
    const { result, unmount } = renderHook(() =>
      useAsync((s) => {
        signal = s;
        return d.promise;
      }, []),
    );
    unmount();
    expect(signal.aborted).toBe(true);
    d.resolve(1);
    await Promise.resolve();
    expect(result.current.data).toBeNull();
  });

  it('ignores a slow response for previous deps (no stale overwrite)', async () => {
    const pending: Record<string, ReturnType<typeof deferred<string>>> = {
      a: deferred<string>(),
      b: deferred<string>(),
    };
    const { result, rerender } = renderHook(({ id }) => useAsync(() => pending[id]!.promise, [id]), {
      initialProps: { id: 'a' },
    });
    rerender({ id: 'b' });
    await act(async () => pending.b!.resolve('B'));
    expect(result.current.data).toBe('B');
    await act(async () => pending.a!.resolve('A (stale)'));
    expect(result.current.data).toBe('B');
  });

  it('clears data when deps change but keeps it during reload()', async () => {
    let n = 0;
    const gates: Array<ReturnType<typeof deferred<string>>> = [];
    const { result, rerender } = renderHook(
      ({ id }) =>
        useAsync(() => {
          const d = deferred<string>();
          gates.push(d);
          n += 1;
          return d.promise;
        }, [id]),
      { initialProps: { id: 'x' } },
    );
    await act(async () => gates[0]!.resolve('x1'));
    expect(result.current.data).toBe('x1');

    act(() => result.current.reload());
    expect(result.current.loading).toBe(true);
    expect(result.current.data).toBe('x1'); // still shown while refreshing
    await act(async () => gates[1]!.resolve('x2'));
    expect(result.current.data).toBe('x2');

    rerender({ id: 'y' });
    expect(result.current.data).toBeNull(); // belongs to another query
    expect(n).toBe(3);
  });

  it('exposes errors', async () => {
    const { result } = renderHook(() => useAsync(() => Promise.reject(new Error('boom')), []));
    await waitFor(() => expect(result.current.error?.message).toBe('boom'));
    expect(result.current.loading).toBe(false);
  });
});

describe('usePoll', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.doUnmock('./api');
  });

  it('polls at max(30s, minPollIntervalSec) from GET /api/config and stops on unmount', async () => {
    const list = vi.fn().mockResolvedValue(['job']);
    vi.doMock('./api', async (orig) => {
      const actual = await orig<typeof import('./api')>();
      return {
        ...actual,
        config: { get: vi.fn().mockResolvedValue({ minPollIntervalSec: 45 }), update: vi.fn() },
      };
    });
    const { usePoll } = await import('./usePoll');

    function Probe() {
      const s = usePoll((signal) => list(signal));
      return <span>{s.data ? 'loaded' : 'loading'}</span>;
    }
    const { unmount } = render(<Probe />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText('loaded')).toBeInTheDocument();
    expect(list).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(list).toHaveBeenCalledTimes(1); // 45s floor, not 30s
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(list).toHaveBeenCalledTimes(2);

    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300_000);
    });
    expect(list).toHaveBeenCalledTimes(2);
  });
});

describe('saveBlob', () => {
  it('clicks a temporary link and revokes the object URL only after a delay', () => {
    vi.useFakeTimers();
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:x');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);

    saveBlob(new Blob(['a,b']), 'creds.csv');
    expect(create).toHaveBeenCalledTimes(1);
    expect(click).toHaveBeenCalledTimes(1);
    expect(document.querySelector('a[download]')).toBeNull(); // removed from the DOM
    // Revoking synchronously can cancel the download — for the one-time
    // credential CSV that would lose the passwords for good.
    expect(revoke).not.toHaveBeenCalled();
    vi.advanceTimersByTime(REVOKE_DELAY_MS);
    expect(revoke).toHaveBeenCalledWith('blob:x');
    vi.useRealTimers();
  });
});
