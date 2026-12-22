import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { proxy } from '@/proxy';
import { GET } from '@/app/api/cron/inbound-demos/route';

vi.mock('@/lib/inbound-demo', () => ({ syncInboundDemos: async () => ({ read: 3, created: 1, meetings: 0, merged: 0, skipped: [], noMeeting: [], blocked: [], mismatches: [], error: '' }) }));
vi.mock('@/lib/db', () => ({ getDb: async () => ({}) }));

beforeEach(() => {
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

it('the inbound sync runs for the outside timer and for Vercel, and refuses anyone else', async () => {
  const call = (auth?: string) => GET(new Request('https://app.test/api/cron/inbound-demos', { headers: auth ? { authorization: auth } : {} }));
  expect((await call()).status).toBe(403);
  expect((await call('Bearer wrong')).status).toBe(403);
  for (const secret of ['outside-timer-test-secret-123', 'vercel-test-secret']) {
    const r = await call(`Bearer ${secret}`);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ read: 3, created: 1 });
  }
});
