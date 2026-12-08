import { and, asc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import type { Db } from './db';
import { activities, clients, icps, leads, people as peopleTable, tasks, users } from './db/schema';
import { KnownBranches } from './branches';
import { defaultProduct, listIcps } from './config';
import { LOGISTICS, MANUFACTURING } from './db/seed';
import { getHolidays } from './holidays';
import { normSegment } from './icp-match';
import { listKnownCompanies } from './known-companies';
import { domainOf } from './pipeline/text';
import { firstWorkingDay, istDay } from './tasks';
import { readXlsx } from './xlsx';
import { parseCsv } from './csv';

/**
 * The company sheet: the list of companies the team calls, uploaded once (an Excel or CSV file with Company, Category, Website, Location
 * and Headcount). Every working day each associate is given the next COMPANIES_PER_DAY of them on Today; what they don't finish carries
 * forward on their list, and what has not been given yet waits for the next working day. Nothing is searched for or found automatically.
 */
export const COMPANY_SHEET_SOURCE = 'Company sheet';
export const COMPANIES_PER_DAY = 50;

export type SheetCompany = { company: string; category: string; website: string; city: string; headcount: number | null };

const clean = (v: string | undefined) => (v ?? '').replace(/\s+/g, ' ').trim();

/** A headcount as a number: "725", or the low end of a range as Zintlr writes it ("201-500" is 201, "1k-5k" is 1000, "10k+" is 10000). */
export function headcountOf(text: string): number {
  const m = text.toLowerCase().replace(/,/g, '').match(/^(\d+(?:\.\d+)?)\s*(k?)/);
  return m ? Math.round(Number(m[1]) * (m[2] ? 1000 : 1)) : NaN;
}

/** The rows of an uploaded file: an Excel workbook (.xlsx) or a CSV. */
export function readSheetFile(name: string, bytes: Uint8Array): string[][] {
  const isZip = bytes[0] === 0x50 && bytes[1] === 0x4b;
  if (isZip || /\.xlsx$/i.test(name)) return readXlsx(bytes);
  if (bytes[0] === 0xd0 && bytes[1] === 0xcf) throw new Error('That is an old Excel (.xls) file. Open it in Excel and save it as .xlsx or CSV.');
  return parseCsv(new TextDecoder().decode(bytes));
}

/** The companies of a sheet, by its header row: Company, Category, Website, Location (the city is the part before the first comma) and Headcount. */
export function parseCompanySheet(rows: string[][]): { companies: SheetCompany[]; error: string } {
  const head = (rows[0] ?? []).map((h) => clean(h).toLowerCase());
  const at = (re: RegExp) => head.findIndex((h) => re.test(h));
  const [company, categoryNamed, website, location, headcount] = [/^(company|firm|company name|name)$/, /^(category|segment|icp|type)$/, /^(website|domain|url)$/, /^(location|city)$/, /^headcount|^employees/].map(at);
  // A first column with no heading (as in the Zintlr export) holds the category.
  const category = categoryNamed >= 0 ? categoryNamed : head[0] === '' ? 0 : -1;
  if (company < 0) return { companies: [], error: 'No "Company" column in the first row.' };
  if (category < 0) return { companies: [], error: 'No "Category" column in the first row (Manufacturing or 3PL).' };
  const seen = new Set<string>();
  const companies: SheetCompany[] = [];
  for (const r of rows.slice(1)) {
    const name = clean(r[company]);
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    const count = headcountOf(clean(r[headcount]));
    companies.push({
      company: name,
      category: clean(r[category]),
      website: domainOf(clean(r[website])),
      city: clean(r[location]).split(',')[0].trim(),
      headcount: Number.isFinite(count) && count > 0 ? Math.round(count) : null,
    });
  }
  return { companies, error: companies.length ? '' : 'No companies found under the header row.' };
}

/** The ICP a category belongs to: 3PL (or logistics, warehousing) is the 3PL ICP, Manufacturing is Manufacturing, any other is kept as it is. */
export function segmentFor(category: string, segments: string[]): string {
  const c = category.toLowerCase();
  const find = (re: RegExp, fallback: string) => segments.find((s) => re.test(s.toLowerCase())) ?? fallback;
  if (/3pl|logistic|warehous/.test(c)) return find(/3pl|logistic/, LOGISTICS);
  if (/manufactur/.test(c)) return find(/manufactur/, MANUFACTURING);
  return segments.find((s) => normSegment(s) === normSegment(category)) ?? category;
}

/** Removes the companies from an earlier sheet that nobody has been given yet (companies already given out stay with their owners). */
export async function clearWaitingCompanies(db: Db): Promise<number> {
  const waiting = await db.select({ id: leads.id }).from(leads).where(and(eq(leads.source, COMPANY_SHEET_SOURCE), isNull(leads.ownerId)));
  const ids = waiting.map((r) => r.id);
  for (let i = 0; i < ids.length; i += 500) {
    const part = ids.slice(i, i + 500);
    await db.delete(peopleTable).where(inArray(peopleTable.leadId, part));
    await db.delete(activities).where(inArray(activities.leadId, part));
    await db.delete(leads).where(inArray(leads.id, part));
  }
  return ids.length;
}

/**
 * Adds the companies to the pool, in the sheet's order, as leads nobody owns yet. A company that is already a lead, a client or on the
 * team's own list is skipped (one company, one lead), so uploading the same sheet again adds nothing twice.
 */
export async function importCompanySheet(db: Db, companies: SheetCompany[]): Promise<{ added: number; skipped: number }> {
  const known = new KnownBranches(
    [...(await db.select({ company: leads.company, website: leads.website, city: leads.city }).from(leads)), ...(await listKnownCompanies(db))],
    await db.select({ company: clients.company, website: clients.website }).from(clients),
  );
  const product = await defaultProduct(db);
  const productIcps = product ? await listIcps(db, product.id) : await db.select().from(icps);
  const segments = productIcps.map((i) => i.segment);
  const rows: (typeof leads.$inferInsert)[] = [];
  let skipped = 0;
  for (const c of companies) {
    if (known.has(c.company, c.website, c.city)) {
      skipped++;
      continue;
    }
    known.add(c.company, c.website, c.city);
    const segment = segmentFor(c.category, segments);
    const icp = productIcps.find((i) => normSegment(i.segment) === normSegment(segment));
    rows.push({
      company: c.company,
      website: c.website,
      city: c.city,
      segment,
      source: COMPANY_SHEET_SOURCE,
      status: 'Approved',
      qualified: true,
      nameEvidence: 'set by the team',
      headcount: c.headcount,
      ...(product ? { productId: product.id, configVersion: product.configVersion } : {}),
      ...(icp ? { icpId: icp.id } : {}),
    });
  }
  for (let i = 0; i < rows.length; i += 500) await db.insert(leads).values(rows.slice(i, i + 500));
  return { added: rows.length, skipped };
}

/** The associates who are given companies, each with their own daily numbers: Manufacturing and 3PL & Logistics. */
async function team(db: Db): Promise<{ id: number; manufacturing: number; logistics: number }[]> {
  const rows = await db.select().from(users).where(and(eq(users.role, 'bda'), eq(users.active, true))).orderBy(asc(users.id));
  return rows.map((u) =>
    u.drawManufacturing == null && u.drawLogistics == null
      ? { id: u.id, manufacturing: COMPANIES_PER_DAY, logistics: 0 }
      : { id: u.id, manufacturing: u.drawManufacturing ?? 0, logistics: u.drawLogistics ?? 0 },
  );
}

const manufacturingSql = sql`${leads.segment} = ${MANUFACTURING}`;

/**
 * On a working day (not a weekend or a holiday set in Settings), gives each associate the next companies from the pool, up to their own
 * daily numbers (Manufacturing and 3PL & Logistics, set on the Team page: 50 in all), in sheet order. A segment that runs short is not
 * filled from the other. Safe to call again: it only tops up what a person is still short of today. Returns what was given, or null on a day off.
 */
export async function allocateCompanies(db: Db, now = new Date()): Promise<{ day: string; given: number; left: number } | null> {
  const day = istDay(now);
  if (firstWorkingDay(day, await getHolidays(db)) !== day) return null;
  const people = await team(db);
  if (!people.length) return { day, given: 0, left: await poolLeft(db) };
  const haveRows = await db
    .select({ ownerId: leads.ownerId, segment: leads.segment, n: sql<number>`count(*)::int` })
    .from(leads)
    .where(and(eq(leads.source, COMPANY_SHEET_SOURCE), eq(leads.drawnOn, day)))
    .groupBy(leads.ownerId, leads.segment);
  const have = (owner: number, m: boolean) => haveRows.filter((r) => r.ownerId === owner && (r.segment === MANUFACTURING) === m).reduce((a, r) => a + Number(r.n), 0);
  let given = 0;
  for (const m of [true, false]) {
    const need = new Map(people.map((u) => [u.id, Math.max(0, (m ? u.manufacturing : u.logistics) - have(u.id, m))] as const));
    const total = [...need.values()].reduce((a, b) => a + b, 0);
    if (!total) continue;
    const pool = await db
      .select({ id: leads.id })
      .from(leads)
      .where(and(eq(leads.source, COMPANY_SHEET_SOURCE), isNull(leads.ownerId), eq(leads.status, 'Approved'), m ? manufacturingSql : sql`NOT (${manufacturingSql})`))
      .orderBy(asc(leads.id))
      .limit(total);
    const mine = new Map<number, number[]>(people.map((u) => [u.id, []]));
    let turn = 0;
    for (const { id } of pool) {
      for (let tries = 0; tries < people.length; tries++) {
        const owner = people[turn++ % people.length].id;
        if (mine.get(owner)!.length < need.get(owner)!) {
          mine.get(owner)!.push(id);
          break;
        }
      }
    }
    for (const [owner, ids] of mine) {
      if (!ids.length) continue;
      const got = await db.update(leads).set({ ownerId: owner, drawnOn: day, updatedAt: now }).where(and(inArray(leads.id, ids), isNull(leads.ownerId))).returning({ id: leads.id });
      given += got.length;
    }
  }
  return { day, given, left: await poolLeft(db) };
}

/**
 * Takes back today's companies that nobody has started on (still Approved, no step done) and gives them out again by each person's
 * numbers. Companies already worked stay where they are and count towards their owner's numbers.
 */
export async function redistributeToday(db: Db, now = new Date()): Promise<{ takenBack: number; given: number } | null> {
  const day = istDay(now);
  const back = await db
    .select({ id: leads.id })
    .from(leads)
    .where(
      and(
        eq(leads.source, COMPANY_SHEET_SOURCE),
        eq(leads.drawnOn, day),
        eq(leads.status, 'Approved'),
        isNotNull(leads.ownerId),
        sql`NOT EXISTS (SELECT 1 FROM tasks t WHERE t.lead_id = ${leads.id} AND t.done_at IS NOT NULL)`,
      ),
    );
  const ids = back.map((r) => r.id);
  for (let i = 0; i < ids.length; i += 500) {
    const part = ids.slice(i, i + 500);
    await db.delete(tasks).where(inArray(tasks.leadId, part));
    await db.update(leads).set({ ownerId: null, drawnOn: '', followUpStartedOn: '', updatedAt: now }).where(inArray(leads.id, part));
  }
  const r = await allocateCompanies(db, now);
  return r ? { takenBack: ids.length, given: r.given } : null;
}

async function poolLeft(db: Db): Promise<number> {
  const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(leads).where(and(eq(leads.source, COMPANY_SHEET_SOURCE), isNull(leads.ownerId), eq(leads.status, 'Approved')));
  return Number(r?.n ?? 0);
}

/** For Settings: how many companies the sheet brought in, how many are given out and how many are left. */
export async function sheetStats(db: Db): Promise<{ total: number; left: number; people: number; daysLeft: number }> {
  const [t] = await db.select({ n: sql<number>`count(*)::int` }).from(leads).where(eq(leads.source, COMPANY_SHEET_SOURCE));
  const left = await poolLeft(db);
  const people = (await team(db)).length;
  return { total: Number(t?.n ?? 0), left, people, daysLeft: people ? Math.ceil(left / (people * COMPANIES_PER_DAY)) : 0 };
}
