import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { proxy } from '@/proxy';
import { getDb, resetDbForTests } from '@/lib/db';
import { settings } from '@/lib/db/schema';
import { createTimerKey, timerKeyMadeAt } from '@/lib/timer-key';
import { GET } from '@/app/api/cron/inbound-demos/route';

vi.mock('@/lib/inbound-demo', () => ({ syncInboundDemos: async () => ({ read: 3, created: 1, meetings: 0, merged: 0, skipped: [], noMeeting: [], blocked: [], mismatches: [], error: '' }) }));

beforeEach(() => {
  vi.stubEnv('DATABASE_URL', 'memory://');
  resetDbForTests();
  vi.stubEnv('APP_PASSWORD', 'a-test-password');
  vi.stubEnv('CRON_SECRET', 'vercel-test-secret');
  vi.stubEnv('INBOUND_SYNC_SECRET', 'outside-timer-test-secret-123');
});
afterEach(() => vi.unstubAllEnvs());

const req = (path: string) => new NextRequest(`https://app.test${path}`);

it('every scheduled job in vercel.json gets past the login gate (each checks its own secret); other API routes do not', async () => {
  const { crons } = JSON.parse(readFileSync('vercel.json', 'utf8')) as { crons: { path: string }[] };
  expect(crons.map((c) => c.path)).toContain('/api/cron/inbound-demos');
  for (const path of new Set(crons.map((c) => c.path))) expect((await proxy(req(path))).headers.get('x-middleware-next'), path).toBe('1');
  expect((await proxy(req('/api/tracker/csv'))).status).toBe(401);
});

const call = (auth?: string) => GET(new Request('https://app.test/api/cron/inbound-demos', { headers: auth ? { authorization: auth } : {} }));

it('the inbound sync runs for the outside timer and for Vercel, and refuses anyone else', async () => {
  expect((await call()).status).toBe(403);
  expect((await call('Bearer wrong')).status).toBe(403);
  for (const secret of ['outside-timer-test-secret-123', 'vercel-test-secret']) {
    const r = await call(`Bearer ${secret}`);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ read: 3, created: 1 });
  }
});

it('a key made on Settings starts the sync; only its fingerprint is kept, and a new one replaces it', async () => {
  vi.stubEnv('INBOUND_SYNC_SECRET', '');
  const db = await getDb();
  expect(await timerKeyMadeAt(db)).toBeNull();
  expect((await call('Bearer inveck_timer_guess')).status).toBe(403);
  const first = await createTimerKey(db);
  expect(first).toMatch(/^Bearer inveck_timer_[0-9a-f]{64}$/);
  expect((await call(first)).status).toBe(200);
  expect((await call(`${first}0`)).status).toBe(403);
  expect(JSON.stringify(await db.select().from(settings))).not.toContain(first.slice('Bearer '.length));
  expect(await timerKeyMadeAt(db)).toBeInstanceOf(Date);
  const second = await createTimerKey(db);
  expect((await call(first)).status).toBe(403);
  expect((await call(second)).status).toBe(200);
});
