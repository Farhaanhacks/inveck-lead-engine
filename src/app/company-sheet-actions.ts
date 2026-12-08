'use server';

import { revalidatePath } from 'next/cache';
import { getDb } from '@/lib/db';
import { requireAdmin } from '@/lib/access';
import { allocateCompanies, clearWaitingCompanies, importCompanySheet, parseCompanySheet, readSheetFile } from '@/lib/company-sheet';

const MAX_BYTES = 10_000_000;

/** Settings → Company sheet: adds the companies of an Excel or CSV file to the pool, then gives today's share out. Administrators only. */
export async function uploadCompanySheetAction(_prev: { ok: boolean; message: string } | undefined, form: FormData): Promise<{ ok: boolean; message: string }> {
  await requireAdmin();
  const file = form.get('file');
  if (!(file instanceof File) || !file.size) return { ok: false, message: 'Choose the company sheet (.xlsx or .csv).' };
  if (file.size > MAX_BYTES) return { ok: false, message: 'That file is over 10 MB. Split it into smaller files.' };
  let parsed: ReturnType<typeof parseCompanySheet>;
  try {
    parsed = parseCompanySheet(readSheetFile(file.name, new Uint8Array(await file.arrayBuffer())));
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : 'The file could not be read.' };
  }
  if (parsed.error) return { ok: false, message: parsed.error };
  const db = await getDb();
  // Replacing an earlier sheet: what it still has waiting (never given to anyone) goes first, so the same companies can come in again from this one.
  const removed = form.get('replace') === 'on' ? await clearWaitingCompanies(db) : 0;
  const { added, skipped } = await importCompanySheet(db, parsed.companies);
  const today = await allocateCompanies(db);
  for (const p of ['/settings', '/today', '/leads', '/tracker', '/team']) revalidatePath(p);
  return {
    ok: true,
    message:
      (removed ? `${removed} waiting companies of the earlier sheet removed. ` : '') +
      `${added} ${added === 1 ? 'company' : 'companies'} added${skipped ? `, ${skipped} skipped (already a lead or a client)` : ''}.` +
      (today ? ` ${today.given} given out for today; ${today.left} waiting for the next working days.` : ' Today is not a working day: the first companies are given on the next one.'),
  };
}
