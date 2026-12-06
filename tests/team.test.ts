import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, isNull } from 'drizzle-orm';
import { getDb, resetDbForTests } from '@/lib/db';
import { leads, tasks, users, attendance, activities } from '@/lib/db/schema';
import { checkPassword, hashPassword, normaliseUsername } from '@/lib/passwords';
import { verifyLogin } from '@/lib/users';
import { createSession, readSession } from '@/lib/auth';
import { assignUnowned, canReassign } from '@/lib/assign';
import { addWorkingDays, dayCounts, ensureSequences, firstWorkingDay, istDay, loadTodayTasks, planSequence, unattendedInbound } from '@/lib/tasks';
import { clockIn, clockOut, getAttendance, recordPresence } from '@/lib/attendance';
import { callOpener, linkedinNote, whatsappLink } from '@/lib/talk';

// "Today" is a working day mid-morning in India (Thursday 11:30 IST), whenever the tests run: steps
// due today don't exist at a weekend. Only the date is faked; timers run normally.
beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-10-01T06:00:00Z'));
});
afterAll(() => vi.useRealTimers());

beforeEach(async () => {
  resetDbForTests();
  process.env.DATABASE_URL = 'memory://';
  process.env.APP_PASSWORD = 'test-secret';
});

// A researched, qualified lead whose main contact has been confirmed; tests about unconfirmed contacts say so.
const lead = (company: string, extra: Partial<typeof leads.$inferInsert> = {}) => ({
  company, status: 'Approved' as const, contactName: 'Ravi Shah', contactTitle: 'Plant Head', contactEmail: 'ravi@x.com',
  researchSummary: `${company} makes things.`, qualified: true, contactVerifiedAt: new Date(), ...extra,
});

describe('talk tracks', () => {
  const l = { contactName: 'Dr. Anil Kumar', company: 'Acme', segment: 'Manufacturing & 3PL', signals: [{ headline: 'Acme opens a new plant in Chakan.', date: '', url: '', source: '', kind: 'new_facility' }] };
});

describe('contact priority (P1/P2/P3)', async () => {
  const { tierOf, contactPriority } = await import('@/lib/tiers');
  const { DEFAULT_ICPS } = await import('@/lib/db/seed');
  const [man, log] = DEFAULT_ICPS;
});

describe('company done for the day', () => {
  it('counts a company once every step due for it is ticked, and takes it back when one reopens', async () => {
    const db = await getDb();
    const { markCompanyDay, companyProgress } = await import('@/lib/tasks');
    const { teamReport } = await import('@/lib/team-report');
    const day = istDay();
    await db.insert(leads).values([lead('Acme'), lead('Beta')]);
    await assignUnowned(db, { everything: true });
    await ensureSequences(db, day);
    const [a] = await db.select().from(leads).where(eq(leads.company, 'Acme'));
    const owner = a.ownerId!;
    const open = (await db.select().from(tasks).where(eq(tasks.leadId, a.id))).filter((t) => t.dueDate <= day);
    expect(open.map((t) => t.kind).sort()).toEqual(['call', 'email', 'linkedin', 'whatsapp']);
    for (const t of open.slice(0, 3)) await db.update(tasks).set({ doneAt: new Date(), outcome: 'sent' }).where(eq(tasks.id, t.id));
    expect(await markCompanyDay(db, a.id, owner, day)).toBe(false);
    await db.update(tasks).set({ doneAt: new Date(), outcome: 'sent' }).where(eq(tasks.id, open[3].id));
    expect(await markCompanyDay(db, a.id, owner, day)).toBe(true);
    expect((await companyProgress(db, owner, day)).done).toBe(1);
    const report = await teamReport(db, day, day);
    expect(report.people.find((p) => p.id === owner)!.companiesDone).toBe(1);
    await db.update(tasks).set({ doneAt: null, outcome: '' }).where(eq(tasks.id, open[3].id));
    expect(await markCompanyDay(db, a.id, owner, day)).toBe(false);
    expect((await companyProgress(db, owner, day)).done).toBe(0);
  });
});

describe('pipeline follows the calls', () => {
  it('moves a lead forward from what was logged, never back', async () => {
    const { stageAfterOutreach } = await import('@/lib/stages');
    expect(stageAfterOutreach('Approved', 'call', 'no_answer')).toBe('Contacted');
    expect(stageAfterOutreach('Approved', 'whatsapp', 'sent')).toBe('Contacted');
    expect(stageAfterOutreach('Contacted', 'call', 'busy')).toBeNull();
    expect(stageAfterOutreach('Contacted', 'call', 'connected', 'Interested')).toBe('Replied');
    expect(stageAfterOutreach('Approved', 'call', 'connected', 'Demo scheduled')).toBe('Meeting Booked');
    expect(stageAfterOutreach('Meeting Booked', 'call', 'connected', 'Interested')).toBeNull();
    expect(stageAfterOutreach('Replied', 'call', 'connected', 'Not interested')).toBe('Lost');
    expect(stageAfterOutreach('Lost', 'call', 'no_answer')).toBeNull();
    expect(stageAfterOutreach('Lost', 'call', 'connected', 'Demo scheduled')).toBe('Meeting Booked');
    expect(stageAfterOutreach('Won', 'call', 'connected', 'Not interested')).toBeNull();
    expect(stageAfterOutreach('Approved', 'email', 'skipped')).toBeNull();
  });

  it('records the move on the timeline and undoes it exactly', async () => {
    const db = await getDb();
    const { moveAfterOutreach, undoOutreachStage } = await import('@/lib/stages');
    const [l] = await db.insert(leads).values(lead('Acme')).returning();
    const at = new Date();
    expect(await moveAfterOutreach(db, l.id, 'Contacted', at)).toBe('Approved');
    let [now] = await db.select().from(leads).where(eq(leads.id, l.id));
    expect(now.status).toBe('Contacted');
    expect(now.nextFollowUpAt).toBeNull();
    await undoOutreachStage(db, l.id, 'Approved', 'Contacted', at);
    [now] = await db.select().from(leads).where(eq(leads.id, l.id));
    expect(now.status).toBe('Approved');
    expect(now.sentAt).toBeNull();
    const at2 = new Date();
    await moveAfterOutreach(db, l.id, 'Meeting Booked', at2);
    const stages = await db.select().from(activities).where(eq(activities.leadId, l.id));
    expect(stages.some((a) => a.stage === 'Meeting Booked')).toBe(true);
  });
});

describe('meetings on the Team page', () => {
  it('counts a demo scheduled on a call as a meeting booked, and Undo takes it back', async () => {
    const db = await getDb();
    const { moveAfterOutreach, undoOutreachStage } = await import('@/lib/stages');
    const { teamReport } = await import('@/lib/team-report');
    await db.insert(leads).values(lead('Acme'));
    await assignUnowned(db, { everything: true });
    const [l] = await db.select().from(leads);
    const at = new Date();
    await moveAfterOutreach(db, l.id, 'Meeting Booked', at);
    const day = istDay();
    const meetings = async () => (await teamReport(db, day, day)).people.find((p) => p.id === l.ownerId)!.meetings;
    expect(await meetings()).toBe(1);
    await undoOutreachStage(db, l.id, 'Approved', 'Meeting Booked', at);
    expect(await meetings()).toBe(0);
  });
});

describe('point of contact on the tracker', () => {
  it('shows the channel the conversation happened on until someone sets it by hand', async () => {
    const db = await getDb();
    const { loadTracker, validTrackerValue } = await import('@/lib/tracker');
    const [l] = await db.insert(leads).values(lead('Acme', { segment: 'Manufacturing', contactTitle: 'Plant Head' })).returning();
    let [row] = await loadTracker(db, null);
    expect(row.pointOfContact).toBe('');
    await db.insert(tasks).values({ leadId: l.id, ownerId: 1, kind: 'call', title: 'c', dueDate: istDay(), doneAt: new Date(), outcome: 'connected' });
    [row] = await loadTracker(db, null);
    expect(row).toMatchObject({ pointOfContact: 'Phone', autoChannel: 'Phone' });
    await db.update(leads).set({ contactChannel: 'WhatsApp' });
    [row] = await loadTracker(db, null);
    expect(row.pointOfContact).toBe('WhatsApp');
    expect(validTrackerValue('contactChannel', 'LinkedIn')).toBe(true);
    expect(validTrackerValue('contactChannel', 'P1')).toBe(false);
  });
});

describe('callback days get the full set', () => {
  it('adds a WhatsApp and an email beside callbacks planned without them, once', async () => {
    const db = await getDb();
    const { sql } = await import('drizzle-orm');
    const { SCHEMA_STATEMENTS } = await import('@/lib/db/migrate');
    const { settings } = await import('@/lib/db/schema');
    const [l] = await db.insert(leads).values(lead('MAS LLP')).returning();
    await db.insert(tasks).values({ leadId: l.id, ownerId: 1, kind: 'call', step: 'Promised callback', title: 'Promised callback', dueDate: '2026-10-05', priority: true });
    await db.delete(settings).where(eq(settings.key, 'callbackFullSetV1'));
    const repair = SCHEMA_STATEMENTS.filter((s) => s.includes('callbackFullSetV1'));
    for (const s of [...repair, ...repair]) await db.execute(sql.raw(s));
    const made = await db.select().from(tasks).where(eq(tasks.leadId, l.id));
    expect(made.map((t) => `${t.kind}:${t.dueDate}`).sort()).toEqual(['call:2026-10-05', 'email:2026-10-05', 'whatsapp:2026-10-05']);
  });
});

describe('P2 flow', () => {
  const icp = { targetTitles: 'Plant Head, Head of Supply Chain', p2Titles: 'Inventory Manager, Warehouse Head', p3Titles: 'Store Manager', avoidTitles: 'HR, Admin, Quality' };
  const person = (id: number, name: string, title: string, extra: Partial<import('@/lib/db/schema').Person> = {}) =>
    ({ id, leadId: 1, name, title, email: '', emailStatus: '', emailSource: '', emailVerification: '', emailProviderStatus: '', emailRetrievedAt: null as Date | null, phone: '', linkedin: '', source: '', isPrimary: false, passedAt: null as Date | null, passedReason: '', evidence: '', jobLocation: '', responsibility: '', whyNot: '', checkedAt: null as Date | null, location: '', tier: '', callStatus: '', callFeedback: '', callRemark: '', mailOutcome: '', linkedinOutcome: '', remark: '', createdAt: new Date(), ...extra });






});

describe('ICP designations', () => {
  it('reads Chief of Operations as an Operations Head (P1)', async () => {
    const { tierOf } = await import('@/lib/tiers');
    const { DEFAULT_ICPS } = await import('@/lib/db/seed');
    const mfg = DEFAULT_ICPS[0];
    expect(tierOf('Chief of Operations', mfg)).toBe('P1');
    expect(tierOf('Inventory Manager', mfg)).toBe('P2');
    expect(tierOf('Marketing Manager', mfg)).toBe('');
    expect(tierOf('GM - HR', mfg)).toBe('Avoid');
  });
});

describe('who to contact first', () => {
  it('ranks plant heads first, then hands-on heads, process owners, VPs, P3, and the MD last', async () => {
    const { contactPriority } = await import('@/lib/tiers');
    const { DEFAULT_ICPS } = await import('@/lib/db/seed');
    const mfg = DEFAULT_ICPS[0];
    const order = ['Plant Manager', 'Operations Head', 'Inventory Manager', 'VP Supply Chain', 'Store Manager', 'Managing Director'];
    const scores = order.map((t) => contactPriority(t, mfg));
    expect([...scores].sort((a, b) => a - b)).toEqual(scores);
    expect(contactPriority('Factory Manager', mfg)).toBe(contactPriority('Plant Head', mfg));
    // Directors other than the MD aren't contacted (INVECK's instruction).
    expect(contactPriority('Director - Supply Chain', mfg)).toBe(99);
    expect(contactPriority('Marketing Manager', mfg)).toBe(99);
    expect(contactPriority('GM - HR', mfg)).toBe(99);
  });


  // INVECK's live P1 lists (25-27 Oct 2026).
  const MFG_P1 = 'Plant Head, Plant Manager, Head of Manufacturing, Head of Operations, Head of Supply Chain, Supply Chain Manager, General Manager – Operations, General Manager – Supply Chain, Head of Warehouse & Logistics, Director of Operations, Chief Operating Officer (COO), Finance Head, Finance Controller, Head of Procurement & Supply Chain';
  const TPL_P1 = 'National Head – Operations, Regional Head – Operations, Head of Operations, Head of Logistics, Head of Supply Chain, National Operations Manager, Regional Operations Manager, General Manager – Operations, General Manager – Logistics, Chief Operating Officer (COO), Head of Warehouse Operations, Warehouse Manager, Head of Procurement & Supply Chain';





});

describe('branches of one company', () => {
  it('one company is one lead: the same company in another city is a duplicate', async () => {
    const { KnownBranches, sameCity } = await import('@/lib/branches');
    const known = new KnownBranches([{ company: 'Nestle India Ltd', website: 'nestle.in', city: 'Moga' }], [{ company: 'Haldex India', website: 'haldex.com' }]);
    expect(known.has('Nestle India', '', 'Moga, Punjab')).toBe('lead');
    expect(known.has('Nestle India', 'nestle.in', 'Samalkha')).toBe('lead');
    expect(known.has('Nestle India', '', '')).toBe('lead');
    expect(known.has('Haldex India Pvt Ltd', '', 'Pune')).toBe('client');
    expect(sameCity('Pune', 'Pune, Maharashtra')).toBe(true);
    expect(sameCity('Pune', 'Chakan')).toBe(false);
  });
});

describe('real search results (checked live on five companies)', () => {

  it('ranks site and region heads first, drops engineering, sales and CXOs, ignores company words in titles', async () => {
    const { contactPriority, tierOf } = await import('@/lib/tiers');
    const { DEFAULT_ICPS } = await import('@/lib/db/seed');
    const [mfg, tpl] = DEFAULT_ICPS;
    // The plant head is Manufacturing's most wanted contact (28 Oct): ahead of the supply chain head.
    expect(contactPriority('Group Plant Head', mfg)).toBeLessThan(contactPriority('Head of Supply Chain', mfg));
    expect(contactPriority('Head Plant engineering', mfg)).toBe(99);
    expect(contactPriority('General Manager Commercial', mfg)).toBe(99);
    expect(contactPriority('Regional Head - West', tpl)).toBeLessThan(contactPriority('Finance Controller', tpl));
    expect(contactPriority('Director - Strategy & Group CFO', tpl)).toBeGreaterThanOrEqual(50);
    expect(tierOf('Manager at Allcargo Logistics Ltd', tpl)).toBe('');
  });

});

describe('review fixes', () => {
  const ok = (data: unknown) => new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
  const settingsOf = async () => (await import('@/lib/settings')).settingsSchema.parse({});





});

describe('NBC Bearings, Jaipur: a contact set aside as unconfirmed', () => {
  const map: Record<string, [number, number]> = { jaipur: [26.9124, 75.7873] };
  const govind = [{ title: 'Govind Gopalia - Head of Procurement - NBC Bearings', subtitle: 'Jaipur, Rajasthan, India · Head of Procurement · NBC Bearings', link: 'https://in.linkedin.com/in/govindgopalia', snippet: '' }];
  const services = async (found: boolean) => {
    const { settingsSchema } = await import('@/lib/settings');
    const fetch = (async (u: string, init?: RequestInit) => {
      const body = String(init?.body);
      if (String(u).endsWith('/maps')) {
        const at = Object.entries(map).find(([k]) => body.toLowerCase().includes(k))?.[1];
        return new Response(JSON.stringify({ places: at ? [{ title: 'x', latitude: at[0], longitude: at[1] }] : [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ organic: found && body.includes('Govind') ? govind : [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof globalThis.fetch;
    return { fetch, keys: { serper: 'k' } as never, settings: settingsSchema.parse({}) };
  };


});

describe('a company is done only when something was really done', () => {
  it('skipping every step does not count; a real call or message does', async () => {
    const db = await getDb();
    const { markCompanyDay, companyProgress } = await import('@/lib/tasks');
    const day = istDay();
    const [l] = await db.insert(leads).values(lead('Skipped Co', { ownerId: 1 })).returning();
    const kinds = ['call', 'whatsapp', 'email', 'linkedin'] as const;
    const rows = await db.insert(tasks).values(kinds.map((kind) => ({ leadId: l.id, ownerId: 1, kind, title: kind, dueDate: day }))).returning();
    await db.update(tasks).set({ doneAt: new Date(), outcome: 'skipped' }).where(eq(tasks.leadId, l.id));
    expect(await markCompanyDay(db, l.id, 1, day)).toBe(false);
    expect((await companyProgress(db, 1, day)).done).toBe(0);
    // One step really done (the WhatsApp sent) and the rest skipped: done.
    await db.update(tasks).set({ outcome: 'sent' }).where(eq(tasks.id, rows[1].id));
    expect(await markCompanyDay(db, l.id, 1, day)).toBe(true);
    expect((await companyProgress(db, 1, day)).done).toBe(1);
  });
});

describe('emails: only the team\'s, kept; never on the tracker', () => {
  it('startup upkeep never clears a saved email (it once did, on every start), and no tracker column shows one', async () => {
    const db = await getDb();
    const { SCHEMA_STATEMENTS } = await import('@/lib/db/migrate');
    const { people } = await import('@/lib/db/schema');
    const { TRACKER_HEADERS } = await import('@/lib/tracker');
    const { sql } = await import('drizzle-orm');
    const [l] = await db.insert(leads).values(lead('Mojj Engineering', { contactEmail: 'dhirendra@mojj.in', emailStatus: 'entered by the team', emailSource: 'manual' })).returning();
    await db.insert(people).values({ leadId: l.id, name: 'Dhirendra Oke', email: 'dhirendra@mojj.in', emailSource: 'manual', isPrimary: true });
    expect(SCHEMA_STATEMENTS.some((s) => /SET contact_email = ''|SET email = ''/.test(s) && !/NOT EXISTS \(SELECT 1 FROM settings/.test(s) && !/best guess/.test(s))).toBe(false);
    for (const s of SCHEMA_STATEMENTS) await db.execute(sql.raw(s));
    expect((await db.select().from(leads).where(eq(leads.id, l.id)))[0]).toMatchObject({ contactEmail: 'dhirendra@mojj.in', emailSource: 'manual' });
    expect((await db.select().from(people).where(eq(people.leadId, l.id)))[0].email).toBe('dhirendra@mojj.in');
    expect(TRACKER_HEADERS.some((h) => /email id/i.test(h))).toBe(false);
  });
});

describe("INVECK's own lead list", () => {
  it('imports company and location; the same company at another location is a separate entry', async () => {
    const db = await getDb();
    const { importKnownCompanies, listKnownCompanies } = await import('@/lib/known-companies');
    const { parseCsv } = await import('@/lib/csv');
    // As in INVECK's sheet: Company Name, Company Location (often blank).
    const r1 = await importKnownCompanies(db, parseCsv('Company Name,Company Location\nSwastik Pipe Limited,New Delhi\nUKB Electronics Limited,\nSunwoda Electronic India Pvt Ltd,\n'));
    expect(r1).toEqual({ added: 3, skipped: 0 });
    const r2 = await importKnownCompanies(db, parseCsv('Company Name,Company Location\nSWASTIK PIPE LTD,"New Delhi, Delhi"\nSwastik Pipe Limited,Mumbai\nUKB Electronics Limited,\n'));
    expect(r2).toEqual({ added: 1, skipped: 2 });
    const list = await listKnownCompanies(db);
    expect(list.filter((k) => /swastik/i.test(k.company)).map((k) => k.city)).toEqual(['New Delhi', 'Mumbai']);
  });

  it('reads a location row without a company name as another plant of the company above (merged cells)', async () => {
    const { rowsToKnown } = await import('@/lib/known-companies');
    const { parseCsv } = await import('@/lib/csv');
    const rows = rowsToKnown(parseCsv('Company Name ,Company Location \n Sterlite Technologies Limited,"Pune, Maharashtra"\n,"Bangalore, Karnataka"\nBSA Corporation,\n,\n,Lucknow\n', undefined, { keepBlank: true }));
    expect(rows).toEqual([
      { company: 'Sterlite Technologies Limited', website: '', location: 'Pune, Maharashtra' },
      { company: 'Sterlite Technologies Limited', website: '', location: 'Bangalore, Karnataka' },
      { company: 'BSA Corporation', website: '', location: '' },
    ]);
  });

  it('the prospect search skips a company on the list, wherever its plant is', async () => {
    const { KnownBranches } = await import('@/lib/branches');
    const known = new KnownBranches(
      [
        { company: 'Swastik Pipe Limited', website: '', city: 'New Delhi' },
        { company: 'UKB Electronics Limited', website: '', city: '' },
      ],
      [],
    );
    expect(known.has('Swastik Pipe Ltd', '', 'New Delhi')).toBe('lead');
    expect(known.has('Swastik Pipe Ltd', '', 'Mumbai')).toBe('lead');
    // No location given: the company is skipped wherever its plant is.
    expect(known.has('UKB Electronics', '', 'Pune')).toBe('lead');
    // Spelling differences in their sheet still match: brackets, former names, plurals, city names.
    const sheet = new KnownBranches(
      [
        { company: 'OPG Mobility (Formerly known as Okaya EV)', website: '', city: '' },
        { company: 'Deepak Fertilisers and Petrochemicals Corporation Limited (DFPCL)', website: '', city: 'Pune, Maharashtra' },
        { company: 'Pernod Ricard India', website: '', city: 'Gurgaon' },
      ],
      [],
    );
    expect(sheet.has('Okaya EV', '', 'Neemrana')).toBe('lead');
    expect(sheet.has('OPG Mobility', '', 'Faridabad')).toBe('lead');
    expect(sheet.has('Deepak Fertilisers and Petrochemicals', '', 'Pune')).toBe('lead');
    // Another plant of a company on the list is the same company: one company, one lead.
    expect(sheet.has('Deepak Fertilisers and Petrochemicals', '', 'Chakan')).toBe('lead');
    expect(sheet.has('Deepak Fertilisers and Petrochemicals', '', 'Taloja')).toBe('lead');
    expect(sheet.has('Pernod Ricard', '', 'Gurugram')).toBe('lead');
    // "Wadhokar Group Of Company" on their sheet is "Wadhokar Group" in a search result.
    expect(new KnownBranches([{ company: 'Wadhokar Group Of Company', website: '', city: '' }], []).has('Wadhokar Group', '', 'Pune')).toBe('lead');
    expect(known.has('Swastik Pipes Ltd', '', 'New Delhi')).toBe('lead');
    expect(known.has('Swastik Industries', '', 'New Delhi')).toBe('');
  });

  it('clears the current leads once before handover, keeping logins, ICPs, clients and the own-lead list', async () => {
    const db = await getDb();
    const { SCHEMA_STATEMENTS } = await import('@/lib/db/migrate');
    const { clients, knownCompanies, settings } = await import('@/lib/db/schema');
    const { sql } = await import('drizzle-orm');
    // Simulate a database from before the clear: leads, a client, an own-lead entry, no marker yet.
    await db.delete(settings).where(eq(settings.key, 'clearLeadsV2'));
    await db.insert(leads).values(lead('Old Lead Co'));
    await db.insert(clients).values({ company: 'Kept Client' });
    await db.insert(knownCompanies).values({ company: 'Kept Own Lead' });
    for (const s of SCHEMA_STATEMENTS.filter((s) => s.includes('clearLeadsV2'))) await db.execute(sql.raw(s));
    expect(await db.select().from(leads)).toEqual([]);
    expect((await db.select().from(clients)).some((c) => c.company === 'Kept Client')).toBe(true);
    expect((await db.select().from(knownCompanies)).some((k) => k.company === 'Kept Own Lead')).toBe(true);
    expect((await db.select().from(users)).length).toBeGreaterThan(0);
    // Runs once: new leads after it are never cleared again.
    await db.insert(leads).values(lead('New Lead Co'));
    for (const s of SCHEMA_STATEMENTS.filter((s) => s.includes('clearLeadsV2'))) await db.execute(sql.raw(s));
    expect((await db.select().from(leads)).map((l) => l.company)).toEqual(['New Lead Co']);
  });
});

