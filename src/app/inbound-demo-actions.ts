'use server';

import { revalidatePath } from 'next/cache';
import { getDb } from '@/lib/db';
import { requireAdmin } from '@/lib/access';
import { syncInboundDemos } from '@/lib/inbound-demo';
import { createTimerKey } from '@/lib/timer-key';

/** "Sync now" on Settings: reads the inbound demo sheet (read-only) and brings the CRM up to date. Administrators only. */
export async function syncInboundDemosAction() {
  await requireAdmin();
  await syncInboundDemos(await getDb());
  revalidatePath('/settings');
  revalidatePath('/today');
}

/** Makes the key the outside timer sends to sync the sheet (replacing the one before) and returns the header value, once. Administrators only. */
export async function createTimerKeyAction(): Promise<string> {
  await requireAdmin();
  const header = await createTimerKey(await getDb());
  revalidatePath('/settings');
  return header;
}
