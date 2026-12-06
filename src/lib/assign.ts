import { and, eq, inArray, isNull, ne, or } from 'drizzle-orm';
import type { Db } from './db';
import { leads, settings, users } from './db/schema';
import { ADDED_BY_HAND } from './lead-origin';
import { IMPORTED_SOURCE } from './contact-import';
import { COMPANY_SHEET_SOURCE } from './company-sheet';

/** A team member can hand over their own leads, or take one nobody owns; only an administrator can move someone else's. */
export function canReassign(user: { id: number; role: 'admin' | 'bda' }, lead: { ownerId: number | null }): boolean {
  return user.role === 'admin' || lead.ownerId === null || lead.ownerId === user.id;
}

/**
 * Gives inbound leads, and companies an administrator added or uploaded by hand, that have no owner to the
 * team in turn as soon as they arrive. Companies from the company sheet are never dealt here: they go out
 * 50 per person per working day (see ./company-sheet.ts). `everything` hands out the rest of the list too.
 */
export async function assignUnowned(db: Db, opts: { everything?: boolean } = {}): Promise<number> {
  const team = await db.select({ id: users.id }).from(users).where(and(eq(users.role, 'bda'), eq(users.active, true))).orderBy(users.id);
  if (!team.length) return 0;
  const waiting = await db
    .select({ id: leads.id })
    .from(leads)
    .where(and(isNull(leads.ownerId), ne(leads.source, COMPANY_SHEET_SOURCE), opts.everything ? undefined : or(eq(leads.inbound, true), eq(leads.source, ADDED_BY_HAND), eq(leads.source, IMPORTED_SOURCE))))
    .orderBy(leads.id)
    .limit(2000);
  if (!waiting.length) return 0;

  const [pointer] = await db.select().from(settings).where(eq(settings.key, 'rrNext'));
  let n = Number((pointer?.value as { n?: number } | undefined)?.n ?? 0) || 0;
  const byOwner = new Map<number, number[]>();
  for (const lead of waiting) {
    const owner = team[n % team.length].id;
    n++;
    byOwner.set(owner, [...(byOwner.get(owner) ?? []), lead.id]);
  }
  // Only leads still without an owner: a second call at the same moment can't take them back.
  for (const [owner, ids] of byOwner) await db.update(leads).set({ ownerId: owner }).where(and(inArray(leads.id, ids), isNull(leads.ownerId)));
  const value = { n: n % team.length };
  await db.insert(settings).values({ key: 'rrNext', value }).onConflictDoUpdate({ target: settings.key, set: { value } });
  return waiting.length;
}
