import { describe, expect, it } from 'vitest';
import { runScheduledMaintenance } from '../src/scheduled';
import { hourBucket } from '../src/db/throughput';
import { accessKit, call, json, login, mockFetch, seedJob, testEnv, ui, vm } from './helpers';

type Env = ReturnType<typeof testEnv>;

async function buckets(e: Env) {
  return (
    await e.DB.prepare('SELECT hour, workload, items, bytes FROM throughput_hourly ORDER BY hour, workload').all<{
      hour: string;
      workload: string;
      items: number;
      bytes: number;
    }>()
  ).results;
}

/** Record the SQL of every D1 round trip (one entry per batch / single-statement call). */
function recordTrips(e: Env): string[][] {
  const trips: string[][] = [];
  const sqlOf = new WeakMap<object, string>();
  const wrap = (st: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const proxy: D1PreparedStatement = new Proxy(st, {
      get(t, k) {
        const v = (t as any)[k];
        if (k === 'bind') return (...a: unknown[]) => wrap(v.apply(t, a), sql);
        if (k === 'first' || k === 'all' || k === 'run' || k === 'raw') {
          return (...a: unknown[]) => {
            trips.push([sql]);
            return v.apply(t, a);
          };
        }
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });
    sqlOf.set(proxy, sql);
    return proxy;
  };
  const real = e.DB;
  (e as any).DB = new Proxy(real, {
    get(t, k) {
      if (k === 'prepare') return (sql: string) => wrap(t.prepare(sql), sql);
      if (k === 'batch') {
        return (stmts: D1PreparedStatement[]) => {
          trips.push(stmts.map((x) => sqlOf.get(x) ?? '?'));
          return t.batch(stmts);
        };
      }
      const v = (t as any)[k];
      return typeof v === 'function' ? v.bind(t) : v;
    },
  });
  return trips;
}

/** Let the next progress write past the 30 s floor. */
async function openFloor(e: Env, id: string) {
  await e.DB.prepare('UPDATE jobs SET last_progress_at = ? WHERE id = ?').bind(new Date(Date.now() - 60_000).toISOString(), id).run();
}

async function setup() {
  const e = testEnv();
  const fm = mockFetch();
  const kit = await accessKit(fm);
  return { e, kit };
}

describe('throughput rollup on engine writes', () => {
  it('adds the progress delta of each accepted write to the current hour, in the same D1 batch', async () => {
    const { e, kit } = await setup();
    const id = await seedJob(e, { status: 'running', workload: 'onedrive' });
    const progress = (body: Record<string, unknown>) => vm(e, kit, 'POST', `/api/vm/jobs/${id}/progress`, { status: 'running', ...body });

    const trips = recordTrips(e);
    expect((await progress({ progressCurrent: 10, bytesDone: 1000 })).status).toBe(200);
    // Rollup + job update travel together in ONE batch; the rollup never has a round trip of its own.
    const touching = trips.filter((t) => t.some((sql) => sql.includes('throughput_hourly')));
    expect(touching).toHaveLength(1);
    expect(touching[0]).toHaveLength(2);
    expect(touching[0]![1]).toMatch(/UPDATE jobs SET/);
    expect(await buckets(e)).toEqual([{ hour: hourBucket(new Date().toISOString()), workload: 'onedrive', items: 10, bytes: 1000 }]);

    await openFloor(e, id);
    expect((await progress({ progressCurrent: 25, bytesDone: 3000 })).status).toBe(200);
    expect(await buckets(e)).toMatchObject([{ items: 25, bytes: 3000 }]);

    // A write that only changes the phase text adds nothing (and writes no rollup row).
    await openFloor(e, id);
    expect((await progress({ phaseText: 'still going' })).status).toBe(200);
    expect(await buckets(e)).toMatchObject([{ items: 25, bytes: 3000 }]);
  });

  it('ignores negative deltas (engine restarted lower / job reset) and counts only new growth', async () => {
    const { e, kit } = await setup();
    const id = await seedJob(e, { status: 'running' });
    await e.DB.prepare('UPDATE jobs SET progress_current = 100, bytes_done = 5000 WHERE id = ?').bind(id).run();
    const progress = (body: Record<string, unknown>) => vm(e, kit, 'POST', `/api/vm/jobs/${id}/progress`, { status: 'running', ...body });

    expect((await progress({ progressCurrent: 40, bytesDone: 2000 })).status).toBe(200);
    expect(await buckets(e)).toEqual([]);
    await openFloor(e, id);
    expect((await progress({ progressCurrent: 45, bytesDone: 1500 })).status).toBe(200);
    expect(await buckets(e)).toMatchObject([{ workload: 'exchange', items: 5, bytes: 0 }]);
  });

  it('rejected writes (floor, terminal job) record nothing; concurrent writes count once', async () => {
    const { e, kit } = await setup();
    const id = await seedJob(e, { status: 'running' });
    const rs = await Promise.all(
      [1, 2, 3].map((n) => vm(e, kit, 'POST', `/api/vm/jobs/${id}/progress`, { status: 'running', progressCurrent: n * 10 })),
    );
    expect(rs.filter((r) => r.status === 200)).toHaveLength(1);
    const accepted = (await e.DB.prepare('SELECT progress_current FROM jobs WHERE id = ?').bind(id).first<{ progress_current: number }>())!
      .progress_current;
    expect(await buckets(e)).toMatchObject([{ items: accepted }]);

    const done = await seedJob(e, { status: 'cancelled' });
    expect((await vm(e, kit, 'POST', `/api/vm/jobs/${done}/progress`, { status: 'running', progressCurrent: 999 })).status).toBe(409);
    expect((await buckets(e)).reduce((n, b) => n + b.items, 0)).toBe(accepted);
  });

  it('checkpoint writes feed the rollup too, so the following progress write does not lose the delta', async () => {
    const { e, kit } = await setup();
    const id = await seedJob(e, { status: 'running' });
    const cp = { checkpoint: { cursor: {} }, progressCurrent: 30, bytesDone: 3000 };
    expect((await vm(e, kit, 'POST', `/api/vm/jobs/${id}/checkpoint`, cp)).status).toBe(200);
    expect(await buckets(e)).toMatchObject([{ items: 30, bytes: 3000 }]);
    // The engine reports the same counters right after: nothing double-counted.
    expect((await vm(e, kit, 'POST', `/api/vm/jobs/${id}/progress`, { status: 'running', progressCurrent: 30, bytesDone: 3000 })).status).toBe(200);
    expect(await buckets(e)).toMatchObject([{ items: 30, bytes: 3000 }]);
  });

  it('the daily cron prunes buckets older than 8 days', async () => {
    const e = testEnv();
    const old = hourBucket(new Date(Date.now() - 9 * 86_400_000).toISOString());
    const recent = hourBucket(new Date(Date.now() - 6 * 86_400_000).toISOString());
    for (const hour of [old, recent]) {
      await e.DB.prepare("INSERT INTO throughput_hourly (hour, workload, items, bytes) VALUES (?, 'exchange', 1, 1)").bind(hour).run();
    }
    expect((await runScheduledMaintenance(e)).throughputBucketsPruned).toBe(1);
    expect((await buckets(e)).map((b) => b.hour)).toEqual([recent]);
  });
});

describe('GET /api/metrics/throughput', () => {
  async function seed(e: Env, hoursAgo: number, workload: string, items: number, bytes: number) {
    const hour = hourBucket(new Date(Date.now() - hoursAgo * 3_600_000).toISOString());
    await e.DB.prepare(
      `INSERT INTO throughput_hourly (hour, workload, items, bytes) VALUES (?, ?, ?, ?)
       ON CONFLICT (hour, workload) DO UPDATE SET items = items + excluded.items, bytes = bytes + excluded.bytes`,
    )
      .bind(hour, workload, items, bytes)
      .run();
  }

  it('24h: 24 zero-filled hourly points ending with the current hour', async () => {
    const e = testEnv();
    const s = await login(e);
    await seed(e, 0, 'exchange', 5, 500);
    await seed(e, 0, 'onedrive', 1, 4000);
    await seed(e, 3, 'exchange', 2, 200);
    await seed(e, 30, 'exchange', 99, 99_999); // outside the window
    const r = await json(await ui(e, s, 'GET', '/api/metrics/throughput?window=24h'));
    expect(r).toMatchObject({ window: '24h', bucketSeconds: 3600 });
    expect(r.points).toHaveLength(24);
    expect(r.points[23]).toEqual({ start: hourBucket(new Date().toISOString()), items: 6, bytes: 4500 });
    expect(r.points[20]).toMatchObject({ items: 2, bytes: 200 });
    expect(r.points.filter((p: any) => p.items > 0)).toHaveLength(2);
    expect(r.totals).toEqual({ items: 8, bytes: 4700 });
    expect(r.byWorkload).toEqual({ exchange: { items: 7, bytes: 700 }, onedrive: { items: 1, bytes: 4000 } });
    expect(Date.parse(r.to) - Date.parse(r.from)).toBe(24 * 3_600_000);
    expect(r.points[0].start).toBe(r.from);
  });

  it('7d: 28 six-hour points aligned to 00/06/12/18 UTC; defaults to 24h; validates the window', async () => {
    const e = testEnv();
    const s = await login(e);
    await seed(e, 0, 'exchange', 1, 10);
    await seed(e, 24 * 6, 'onedrive', 2, 20);
    await seed(e, 24 * 8, 'onedrive', 50, 5000); // outside
    const r = await json(await ui(e, s, 'GET', '/api/metrics/throughput?window=7d'));
    expect(r).toMatchObject({ window: '7d', bucketSeconds: 21_600 });
    expect(r.points).toHaveLength(28);
    for (const p of r.points) expect(new Date(p.start).getUTCHours() % 6).toBe(0);
    expect(r.totals).toEqual({ items: 3, bytes: 30 });
    expect(r.points[27].items).toBe(1);

    const empty = await json(await ui(e, s, 'GET', '/api/metrics/throughput'));
    expect(empty.window).toBe('24h');
    expect((await ui(e, s, 'GET', '/api/metrics/throughput?window=1y')).status).toBe(400);
  });

  it('requires a session', async () => {
    const e = testEnv();
    expect((await call(e, '/api/metrics/throughput')).status).toBe(401);
  });
});
