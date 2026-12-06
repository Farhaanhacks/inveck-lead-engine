import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { and, eq, isNull } from 'drizzle-orm';
import { getDb, resetDbForTests, type Db } from '@/lib/db';
import { clients, leads, tasks, users } from '@/lib/db/schema';
import { allocateCompanies, COMPANIES_PER_DAY, COMPANY_SHEET_SOURCE, importCompanySheet, parseCompanySheet, readSheetFile, segmentFor, sheetStats, type SheetCompany } from '@/lib/company-sheet';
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
  const team = async () => (await db.select().from(users).where(and(eq(users.role, 'bda'), eq(users.active, true)))).map((u) => u.id);

  it('gives every associate 50 on a working day, a mix of the sheet, and the rest waits', async () => {
    const people = await team();
    expect(people.length).toBeGreaterThan(1);
    await importCompanySheet(db, Array.from({ length: people.length * COMPANIES_PER_DAY + 30 }, (_, i) => company(i + 1)));
    const done = await allocateCompanies(db, monday);
    expect(done).toMatchObject({ day: '2026-12-07', given: people.length * COMPANIES_PER_DAY, left: 30 });
    for (const id of people) {
      const mine = await db.select().from(leads).where(eq(leads.ownerId, id));
      expect(mine).toHaveLength(COMPANIES_PER_DAY);
      expect(mine.every((l) => l.drawnOn === '2026-12-07')).toBe(true);
    }
    expect((await sheetStats(db)).left).toBe(30);
    // The sheet's own order: the 30 left are the last 30 of it.
    const waiting = await db.select().from(leads).where(isNull(leads.ownerId)).orderBy(leads.id);
    expect(waiting.map((l) => l.company)).toEqual(Array.from({ length: 30 }, (_, i) => name(people.length * COMPANIES_PER_DAY + i + 1)));
  });

  it('is safe to run again the same day, carries on the next working day, and gives nothing at the weekend', async () => {
    const people = await team();
    await importCompanySheet(db, Array.from({ length: people.length * COMPANIES_PER_DAY * 2 }, (_, i) => company(i + 1)));
    await allocateCompanies(db, monday);
    expect((await allocateCompanies(db, monday))!.given).toBe(0);
    expect(await allocateCompanies(db, saturday)).toBeNull();
    expect(await allocateCompanies(db, tuesday)).toMatchObject({ given: people.length * COMPANIES_PER_DAY, left: 0 });
    for (const id of people) expect(await db.select().from(leads).where(eq(leads.ownerId, id))).toHaveLength(COMPANIES_PER_DAY * 2);
  });

  it('gives less when the sheet runs out, and a company already worked is never taken back', async () => {
    const people = await team();
    await importCompanySheet(db, Array.from({ length: 10 }, (_, i) => company(i + 1)));
    expect((await allocateCompanies(db, monday))!.given).toBe(10);
    expect((await db.select().from(leads).where(isNull(leads.ownerId))).length).toBe(0);
    expect(people.length).toBeGreaterThan(0);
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
