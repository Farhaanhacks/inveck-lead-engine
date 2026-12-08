import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { and, eq, isNull } from 'drizzle-orm';
import { getDb, resetDbForTests, type Db } from '@/lib/db';
import { clients, leads, tasks, users } from '@/lib/db/schema';
import { allocateCompanies, clearWaitingCompanies, COMPANY_SHEET_SOURCE, headcountOf, importCompanySheet, parseCompanySheet, readSheetFile, redistributeToday, segmentFor, sheetStats, type SheetCompany } from '@/lib/company-sheet';
import { ensureSequences } from '@/lib/tasks';

let db: Db;
beforeEach(async () => {
  process.env.DATABASE_URL = 'memory://';
  resetDbForTests();
  db = await getDb();
});

/** Names that are really different from each other ("Kaba Works", "Kabb Works"...): no digits, which a company name check might ignore. */
const name = (n: number) => `K${[...n.toString(26)].map((d) => String.fromCharCode(97 + parseInt(d, 26))).join('')} Works`;
const company = (n: number, category = n % 4 ? 'Manufacturing' : '3PL'): SheetCompany => ({ company: name(n), category, website: `site${n}.in`, city: 'Pune', headcount: 100 + n });
const monday = new Date('2026-12-07T04:00:00Z'); // 9:30 am in India
const tuesday = new Date('2026-12-08T04:00:00Z');
const saturday = new Date('2026-12-12T04:00:00Z');

describe('reading the sheet', () => {
  it('reads an Excel file and a CSV, by their headers', () => {
    const fromXlsx = parseCompanySheet(readSheetFile('companies.xlsx', readFileSync('tests/fixtures/companies-sample.xlsx')));
    expect(fromXlsx.error).toBe('');
    expect(fromXlsx.companies).toEqual([
      { company: '20Cube Logistics', category: '3PL', website: '20cube.com', city: 'Mumbai', headcount: 725 },
      { company: '3T Logistics - Time. Trust. Tech.', category: '3PL', website: '', city: '', headcount: null },
      { company: 'Hosur Gears Pvt Ltd', category: 'Manufacturing', website: 'hosurgears.in', city: 'Hosur', headcount: 1200 },
      { company: 'Ace & Sons', category: 'Manufacturing', website: '', city: 'Pune', headcount: null },
      { company: 'Sample Forge', category: 'Manufacturing', website: 'sampleforge.com', city: '', headcount: 80 },
    ]);
    const csv = 'Company,Category,Website,Location,Headcount\nAcme,Manufacturing,acme.in,"Pune, India",50\nAcme,Manufacturing,,,\n';
    expect(parseCompanySheet(readSheetFile('c.csv', new TextEncoder().encode(csv))).companies).toHaveLength(1);
  });

  it('says what is missing instead of guessing', () => {
    expect(parseCompanySheet([['Name of firm', 'Category']]).error).toMatch(/Company/);
    expect(parseCompanySheet([['Company', 'Website']]).error).toMatch(/Category/);
    expect(parseCompanySheet([['Company', 'Category']]).error).toMatch(/No companies/);
  });

  it('puts a category on its ICP', () => {
    expect(segmentFor('3PL', ['Manufacturing', '3PL & Logistics'])).toBe('3PL & Logistics');
    expect(segmentFor('Manufacturing', ['Manufacturing', '3PL & Logistics'])).toBe('Manufacturing');
    expect(segmentFor('Pharma', ['Manufacturing'])).toBe('Pharma');
  });
});

describe('the Zintlr export format', () => {
  it('takes the category from the first column with no heading, and reads headcount ranges', () => {
    const r = parseCompanySheet([[' ', 'Company', 'Website', 'Location', 'Industry', 'Employees'], ['Manufacturing', 'Wonder Cement Ltd.', 'wondercement.com', 'Udaipur, Rajasthan', 'x', '1k-5k'], ['Manufacturing', 'Small Co', '', 'Pune, Maharashtra', 'x', '201-500']]);
    expect(r.error).toBe('');
    expect(r.companies.map((c) => [c.company, c.category, c.city, c.headcount])).toEqual([['Wonder Cement Ltd.', 'Manufacturing', 'Udaipur', 1000], ['Small Co', 'Manufacturing', 'Pune', 201]]);
    expect(['725', '1,200', '10k+', '5k-10k', '', 'n/a'].map((t) => headcountOf(t))).toEqual([725, 1200, 10000, 5000, NaN, NaN]);
  });

  it('replacing the sheet removes only the companies nobody has been given', async () => {
    await importCompanySheet(db, [company(1, 'Manufacturing'), company(2, 'Manufacturing')]);
    const [first] = await db.select().from(leads).orderBy(leads.id);
    const [u] = await db.select().from(users);
    await db.update(leads).set({ ownerId: u.id }).where(eq(leads.id, first.id));
    expect(await clearWaitingCompanies(db)).toBe(1);
    expect(await importCompanySheet(db, [company(1, 'Manufacturing'), company(3, 'Manufacturing')])).toEqual({ added: 1, skipped: 1 });
  });
});

describe('importing', () => {
  it('adds each company once, in the sheet order, for nobody yet; a company the CRM already has is skipped', async () => {
    await db.insert(leads).values({ company: `${name(2)} Pvt Ltd`, segment: 'Manufacturing', status: 'Contacted' });
    await db.insert(clients).values({ company: name(3) });
    const first = await importCompanySheet(db, [1, 2, 3, 4].map((n) => company(n)));
    expect(first).toEqual({ added: 2, skipped: 2 });
    expect(await importCompanySheet(db, [1, 2, 3, 4].map((n) => company(n)))).toEqual({ added: 0, skipped: 4 });
    const added = await db.select().from(leads).where(eq(leads.source, COMPANY_SHEET_SOURCE)).orderBy(leads.id);
    expect(added.map((l) => l.company)).toEqual([name(1), name(4)]);
    expect(added[0]).toMatchObject({ status: 'Approved', ownerId: null, segment: 'Manufacturing', city: 'Pune', website: 'site1.in', headcount: 101, qualified: true });
    expect(added[1].segment).toBe('3PL & Logistics');
  });
});

describe('giving out the companies', () => {
  const team = async () => (await db.select().from(users).where(and(eq(users.role, 'bda'), eq(users.active, true))).orderBy(users.id));
  /** Everyone's own numbers: the first two 50 Manufacturing, the rest 35 Manufacturing + 15 3PL. */
  const setNumbers = async () => {
    const people = await team();
    for (const [i, u] of people.entries()) await db.update(users).set(i < 2 ? { drawManufacturing: 50, drawLogistics: 0 } : { drawManufacturing: 35, drawLogistics: 15 }).where(eq(users.id, u.id));
    return people.map((u) => u.id);
  };
  const sheet = (m: number, l: number) => [...Array.from({ length: m }, (_, i) => company(i + 1, 'Manufacturing')), ...Array.from({ length: l }, (_, i) => company(m + i + 1, '3PL'))];
  const countOf = async (owner: number, segment: string) => (await db.select().from(leads).where(and(eq(leads.ownerId, owner), eq(leads.segment, segment)))).length;

  it('gives each associate their own numbers by segment, in the sheet order, and the rest waits', async () => {
    const people = await setNumbers();
    expect(people.length).toBe(4);
    await importCompanySheet(db, sheet(300, 100));
    const done = await allocateCompanies(db, monday);
    expect(done).toMatchObject({ day: '2026-12-07', given: 200, left: 200 });
    expect([await countOf(people[0], 'Manufacturing'), await countOf(people[0], '3PL & Logistics')]).toEqual([50, 0]);
    expect([await countOf(people[1], 'Manufacturing'), await countOf(people[1], '3PL & Logistics')]).toEqual([50, 0]);
    for (const id of people.slice(2)) expect([await countOf(id, 'Manufacturing'), await countOf(id, '3PL & Logistics')]).toEqual([35, 15]);
    const waiting = await db.select().from(leads).where(isNull(leads.ownerId)).orderBy(leads.id);
    expect(waiting.filter((l) => l.segment === 'Manufacturing')).toHaveLength(300 - 170);
  });

  it('is safe to run again, carries on the next working day, gives nothing at the weekend, and never fills one segment from the other', async () => {
    const people = await setNumbers();
    await importCompanySheet(db, sheet(340, 10));
    await allocateCompanies(db, monday);
    expect((await allocateCompanies(db, monday))!.given).toBe(0);
    expect(await allocateCompanies(db, saturday)).toBeNull();
    // Only 10 companies of 3PL exist for 30 asked: the rest is not made up from Manufacturing.
    expect((await db.select().from(leads).where(and(eq(leads.segment, '3PL & Logistics'), isNull(leads.ownerId)))).length).toBe(0);
    const tue = await allocateCompanies(db, tuesday);
    expect(tue!.given).toBe(170);
    expect(people.length).toBe(4);
  });

  it('takes back today\'s companies nobody has started and deals them again, keeping the ones already worked', async () => {
    const people = await setNumbers();
    await importCompanySheet(db, sheet(300, 100));
    // Today's first deal, by the old even split (everyone the same).
    await db.update(users).set({ drawManufacturing: 25, drawLogistics: 25 });
    await allocateCompanies(db, monday);
    const [worked] = await db.select().from(leads).where(eq(leads.ownerId, people[0])).limit(1);
    await db.insert(tasks).values({ leadId: worked.id, ownerId: people[0], kind: 'call', step: 'Day 1', title: 'Call', dueDate: '2026-12-07', slot: 'day', doneAt: new Date(), outcome: 'connected' });
    await setNumbers();
    const r = await redistributeToday(db, monday);
    expect(r).toMatchObject({ takenBack: 199 });
    expect((await db.select().from(leads).where(eq(leads.id, worked.id)))[0].ownerId).toBe(people[0]);
    // Puja/Anchal-type people end on 50 Manufacturing; the others on 35 + 15 (the worked one keeps its place in its owner's count).
    for (const id of people.slice(1, 2)) expect([await countOf(id, 'Manufacturing'), await countOf(id, '3PL & Logistics')]).toEqual([50, 0]);
    for (const id of people.slice(2)) expect([await countOf(id, 'Manufacturing'), await countOf(id, '3PL & Logistics')]).toEqual([35, 15]);
  });
});

describe('what a given company brings to Today', () => {
  it('three working days of call, WhatsApp and email (no LinkedIn), planned at once, with no contact needed', async () => {
    await importCompanySheet(db, [company(1)]);
    const [owner] = await db.select().from(users).where(eq(users.role, 'bda'));
    await db.update(leads).set({ ownerId: owner.id }).where(eq(leads.source, COMPANY_SHEET_SOURCE));
    expect(await ensureSequences(db, '2026-12-11')).toBe(1); // a Friday
    const plan = (await db.select().from(tasks).orderBy(tasks.id)).map((t) => `${t.dueDate} ${t.step} ${t.kind}`);
    expect(plan).toEqual([
      '2026-12-11 Day 1 call', '2026-12-11 Day 1 whatsapp', '2026-12-11 Day 1 email',
      '2026-12-14 Follow-up 1 call', '2026-12-14 Follow-up 1 whatsapp', '2026-12-14 Follow-up 1 email',
      '2026-12-15 Follow-up 2 call', '2026-12-15 Follow-up 2 whatsapp', '2026-12-15 Follow-up 2 email',
    ]);
    expect((await db.select().from(leads))[0].followUpStartedOn).toBe('2026-12-11');
    expect(await ensureSequences(db, '2026-12-11')).toBe(0);
    expect(await db.select().from(tasks)).toHaveLength(9);
  });
});
