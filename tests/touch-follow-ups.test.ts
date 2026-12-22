import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { getDb, resetDbForTests, type Db } from '@/lib/db';
import { SCHEMA_STATEMENTS } from '@/lib/db/migrate';
import { leads, settings, tasks, users } from '@/lib/db/schema';
import { ensureSequences, istDay, loadTodayTasks } from '@/lib/tasks';
import { followUpPlan, restoreLead } from '@/lib/follow-up-sequence';
import { completeTaskAction, undoTaskAction } from '@/app/team-actions';

const me = { id: 0, role: 'bda' as const, name: 'Puja' };
vi.mock('next/cache', () => ({ revalidatePath: () => {} }));
vi.mock('next/server', () => ({ after: () => {} }));
vi.mock('@/lib/users', async (orig) => ({ ...(await orig<typeof import('@/lib/users')>()), requireUser: async () => me, getCurrentUser: async () => me }));

const MON = '2026-12-07', TUE = '2026-12-08', WED = '2026-12-09', THU = '2026-12-10', FRI = '2026-12-11', NEXT_MON = '2026-12-14';
let db: Db;
let clock = 0;
/** Moves to 10 am in India on that day. */
const on = (day: string) => vi.setSystemTime(new Date(`${day}T04:30:00Z`));
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  on(MON);
  clock = 0;
  process.env.DATABASE_URL = 'memory://';
  resetDbForTests();
  db = await getDb();
  me.id = (await db.select().from(users).where(eq(users.role, 'bda')).limit(1))[0].id;
});
afterEach(() => vi.useRealTimers());

const given = async (company = 'Kaba Works', segment = 'Manufacturing') => {
  const [l] = await db.insert(leads).values({ company, segment, source: 'Company sheet', status: 'Approved', qualified: true, ownerId: me.id, contactPhone: '9800000001' }).returning();
  await ensureSequences(db, istDay());
  return l.id;
};
const lead = async (id: number) => (await db.select().from(leads).where(eq(leads.id, id)))[0];
const all = (id: number) => db.select().from(tasks).where(eq(tasks.leadId, id)).orderBy(asc(tasks.id));
const open = async (id: number) => (await db.select().from(tasks).where(and(eq(tasks.leadId, id), isNull(tasks.doneAt))).orderBy(asc(tasks.id))).map((t) => `${t.dueDate} ${t.step} ${t.kind}`);
const stage = (day: string, step: string) => ['call', 'whatsapp', 'email'].map((k) => `${day} ${step} ${k}`);
/** Presses the button on Today, a second after the last one. */
const log = async (id: number, step: string, kind: string, outcome: string) => {
  vi.setSystemTime(Date.now() + ++clock * 1000);
  const t = (await all(id)).find((x) => x.step === step && x.kind === kind && !x.doneAt)!;
  const f = new FormData();
  f.set('id', String(t.id));
  f.set('outcome', outcome);
  expect(await completeTaskAction(f)).toEqual({ ok: true });
  return t.id;
};
const undo = async (taskId: number) => {
  const f = new FormData();
  f.set('id', String(taskId));
  await undoTaskAction(f);
};
const work = async (id: number, step: string) => {
  await log(id, step, 'call', 'no_answer');
  await log(id, step, 'whatsapp', 'sent');
  await log(id, step, 'email', 'done');
};

describe('a company moves on only when it is worked', () => {
  it('untouched for a week: still on Day 1, on Today, never deleted', async () => {
    const id = await given();
    for (const day of [TUE, WED, THU, FRI, NEXT_MON]) {
      on(day);
      await ensureSequences(db, istDay());
      expect((await loadTodayTasks(db, me.id, istDay())).map((t) => t.task.step)).toEqual(['Day 1', 'Day 1', 'Day 1']);
    }
    expect((await lead(id)).status).toBe('Approved');
  });

  it('each follow-up is dated from the day the one before was worked, and only three worked days finish the company', async () => {
    const id = await given();
    on(WED); // two days late
    await work(id, 'Day 1');
    expect(await open(id)).toEqual(stage(THU, 'Follow-up 1'));
    on(NEXT_MON); // Follow-up 1 missed on Thursday and Friday: it waits
    expect(await open(id)).toEqual(stage(THU, 'Follow-up 1'));
    await work(id, 'Follow-up 1');
    expect(await open(id)).toEqual(stage('2026-12-15', 'Follow-up 2'));
    expect((await lead(id)).status).toBe('Contacted');
    on('2026-12-15');
    await log(id, 'Follow-up 2', 'call', 'no_answer');
    await log(id, 'Follow-up 2', 'whatsapp', 'sent');
    expect((await lead(id)).status).toBe('Contacted');
    const last = await log(id, 'Follow-up 2', 'email', 'done');
    expect(await lead(id)).toMatchObject({ status: 'Deleted', deletedReason: 'Junk/Waste: completed two unanswered follow-up rounds.' });
    await undo(last);
    expect((await lead(id)).status).toBe('Contacted');
    expect(await open(id)).toEqual(['2026-12-15 Follow-up 2 email']);
  });

  it('skipping everything is not working it: the same stage comes back the next working day; undoing the skip takes that back', async () => {
    const id = await given();
    on(FRI);
    await log(id, 'Day 1', 'call', 'skipped');
    await log(id, 'Day 1', 'whatsapp', 'skipped');
    const last = await log(id, 'Day 1', 'email', 'skipped');
    expect(await open(id)).toEqual(stage(NEXT_MON, 'Day 1'));
    await undo(last);
    expect(await open(id)).toEqual([`${MON} Day 1 email`]);
    await log(id, 'Day 1', 'email', 'done');
    expect(await open(id)).toEqual(stage(NEXT_MON, 'Follow-up 1'));
    on(NEXT_MON);
    for (const k of ['call', 'whatsapp', 'email']) await log(id, 'Follow-up 1', k, 'skipped');
    expect(await open(id)).toEqual(stage('2026-12-15', 'Follow-up 1'));
    expect((await lead(id)).status).toBe('Contacted');
  });

  it('undoing the only step worked takes the next follow-up away; with another step worked it stays', async () => {
    const id = await given();
    const call = await log(id, 'Day 1', 'call', 'busy');
    expect(await open(id)).toHaveLength(5);
    await undo(call);
    expect(await open(id)).toEqual(stage(MON, 'Day 1'));
    expect((await lead(id)).followUpStartedOn).toBe('');
    const again = await log(id, 'Day 1', 'call', 'busy');
    await log(id, 'Day 1', 'whatsapp', 'sent');
    await undo(again);
    expect(await open(id)).toEqual([`${MON} Day 1 call`, `${MON} Day 1 email`, ...stage(TUE, 'Follow-up 1')]);
  });

  it('no contact found, or a wrong number, plans no follow-up', async () => {
    const none = await given('No Contact Co');
    await log(none, 'Day 1', 'call', 'no_contact');
    await log(none, 'Day 1', 'email', 'skipped');
    expect(await open(none)).toEqual([]);
    expect((await lead(none)).status).not.toBe('Deleted');
    const wrong = await given('Wrong Number Co');
    await log(wrong, 'Day 1', 'call', 'wrong_number');
    await log(wrong, 'Day 1', 'whatsapp', 'sent');
    expect(await open(wrong)).toEqual([`${MON} Day 1 email`]);
  });
});

it('the one-time step on the live database: untouched companies come back to Day 1, worked ones keep only their next round', async () => {
  const legacy = async (company: string) => {
    const id = await given(company);
    await db.insert(tasks).values(followUpPlan(MON).map((t) => ({ ...t, leadId: id, ownerId: me.id })));
    await db.update(leads).set({ followUpStartedOn: MON }).where(eq(leads.id, id));
    return id;
  };
  const done = (id: number, step: string, outcome: string) => db.update(tasks).set({ doneAt: new Date(), outcome }).where(and(eq(tasks.leadId, id), eq(tasks.step, step)));
  const untouched = await legacy('Untouched Co');
  const skipped = await legacy('Skipped Co');
  await done(skipped, 'Day 1', 'skipped');
  const worked = await legacy('Worked Co');
  await done(worked, 'Day 1', 'sent');
  const half = await legacy('Half Co');
  await done(half, 'Day 1', 'sent');
  await done(half, 'Follow-up 1', 'skipped');
  const remove = async (id: number) => db.update(leads).set({ status: 'Deleted', statusBeforeDelete: 'Approved', deletedReason: 'Junk/Waste: completed two unanswered follow-up rounds.', deletedAt: new Date(Date.now() + 60_000) }).where(eq(leads.id, id));
  const lost = await legacy('Lost Co');
  await done(lost, 'Day 1', 'closed');
  await done(lost, 'Follow-up 1', 'skipped');
  await done(lost, 'Follow-up 2', 'skipped');
  await remove(lost);
  const finished = await legacy('Finished Co');
  for (const s of ['Day 1', 'Follow-up 1', 'Follow-up 2']) await done(finished, s, 'sent');
  await remove(finished);
  const byHand = await legacy('Removed By Hand Co');
  await remove(byHand);
  await db.update(leads).set({ deletedReason: 'Some other reason' }).where(eq(leads.id, byHand));

  await db.delete(settings).where(eq(settings.key, 'touchFollowUpsV1'));
  const run = async () => { for (const s of SCHEMA_STATEMENTS) await db.execute(sql.raw(s)); };
  for (let i = 0; i < 2; i++) {
    await run();
    for (const id of [untouched, skipped, lost]) {
      expect(await open(id)).toEqual(stage(MON, 'Day 1'));
      expect(await lead(id)).toMatchObject({ status: 'Approved', followUpStartedOn: '', deletedReason: '' });
    }
    expect(await open(worked)).toEqual(stage(TUE, 'Follow-up 1'));
    expect(await open(half)).toEqual(stage(WED, 'Follow-up 2'));
    expect((await lead(finished)).status).toBe('Deleted');
    expect((await lead(byHand)).status).toBe('Deleted');
  }
  // And the restored company carries on as a new one does.
  await work(lost, 'Day 1');
  expect(await open(lost)).toEqual(stage(TUE, 'Follow-up 1'));
  expect(await restoreLead(db, lost, 'x')).toBe(false);
});
