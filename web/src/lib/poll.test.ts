import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, MIN_POLL_MS, poll } from './api';

function setHidden(hidden: boolean) {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => (hidden ? 'hidden' : 'visible'),
  });
  document.dispatchEvent(new Event('visibilitychange'));
}

beforeEach(() => {
  vi.useFakeTimers();
  setHidden(false);
});
afterEach(() => {
  vi.useRealTimers();
  setHidden(false);
});

describe('poll', () => {
  it('fires immediately, then never faster than the 30s floor', async () => {
    const fn = vi.fn().mockResolvedValue('ok');
    const onResult = vi.fn();
    const h = poll(fn, onResult, vi.fn(), 1_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(onResult).toHaveBeenCalledWith('ok');

    await vi.advanceTimersByTimeAsync(MIN_POLL_MS - 1);
    expect(fn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fn).toHaveBeenCalledTimes(2);
    h.stop();
  });

  it('re-reads a getter interval before every wait (minPollIntervalSec changes)', async () => {
    let interval = 60_000;
    const fn = vi.fn().mockResolvedValue(1);
    const h = poll(fn, vi.fn(), vi.fn(), () => interval);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fn).toHaveBeenCalledTimes(1); // 60s floor, not 30s
    interval = 90_000; // e.g. Settings saved a new floor
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fn).toHaveBeenCalledTimes(2); // the wait already scheduled
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fn).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fn).toHaveBeenCalledTimes(3); // new 90s interval applied
    h.stop();
  });

  it('never overlaps requests: the next wait starts after the slow one finishes', async () => {
    let resolveSlow!: (v: string) => void;
    const fn = vi
      .fn()
      .mockImplementationOnce(() => new Promise<string>((r) => (resolveSlow = r)))
      .mockResolvedValue('fast');
    const h = poll(fn, vi.fn(), vi.fn());
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fn).toHaveBeenCalledTimes(1);
    resolveSlow('slow');
    await vi.advanceTimersByTimeAsync(MIN_POLL_MS);
    expect(fn).toHaveBeenCalledTimes(2);
    h.stop();
  });

  it('stop() aborts the in-flight request and ignores its result', async () => {
    let signal!: AbortSignal;
    const onResult = vi.fn();
    const fn = vi.fn((s: AbortSignal) => {
      signal = s;
      return new Promise<string>(() => undefined);
    });
    const h = poll(fn, onResult, vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    h.stop();
    expect(signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(onResult).not.toHaveBeenCalled();
  });

  it('backs off for Retry-After on 429 before polling again', async () => {
    const fn = vi
      .fn()
      .mockRejectedValueOnce(new ApiError('rate_limited', 'slow', 429, undefined, 120))
      .mockResolvedValue('ok');
    const onError = vi.fn();
    const h = poll(fn, vi.fn(), onError);
    await vi.advanceTimersByTimeAsync(0);
    expect(onError).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(119_000);
    expect(fn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fn).toHaveBeenCalledTimes(2);
    h.stop();
  });

  it('refresh() fetches now, and queues behind an in-flight request instead of overlapping', async () => {
    let release!: () => void;
    const fn = vi
      .fn()
      .mockResolvedValueOnce('first')
      .mockImplementationOnce(() => new Promise<string>((r) => (release = () => r('second'))))
      .mockResolvedValue('third');
    const h = poll(fn, vi.fn(), vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    h.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(fn).toHaveBeenCalledTimes(2);
    h.refresh(); // in flight → queued, not a parallel request
    await vi.advanceTimersByTimeAsync(0);
    expect(fn).toHaveBeenCalledTimes(2);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(fn).toHaveBeenCalledTimes(3);
    h.stop();
  });

  it('pauses while the tab is hidden and catches up when it is shown', async () => {
    const fn = vi.fn().mockResolvedValue('ok');
    const h = poll(fn, vi.fn(), vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    setHidden(true);
    await vi.advanceTimersByTimeAsync(10 * MIN_POLL_MS);
    expect(fn).toHaveBeenCalledTimes(1);
    setHidden(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(fn).toHaveBeenCalledTimes(2);
    h.stop();
  });
});
