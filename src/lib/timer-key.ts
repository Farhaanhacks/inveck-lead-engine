import { createHash, randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { Db } from './db';
import { settings } from './db/schema';
import { safeEqual } from './safe-equal';

/**
 * The key an outside timer (cron-job.org) sends to start the inbound demo sync, made on the Settings page. Only its fingerprint is
 * stored, so it can be shown once and never read back; a new key replaces the old one. It opens nothing but that sync.
 */
const KEY = 'inboundTimerKey';
const PREFIX = 'Bearer inveck_timer_';
const fingerprint = (header: string) => createHash('sha256').update(header).digest('hex');

/** Makes a new key and returns the whole header value to paste into the timer. */
export async function createTimerKey(db: Db, now = new Date()): Promise<string> {
  const header = `${PREFIX}${randomBytes(32).toString('hex')}`;
  const value = { hash: fingerprint(header), at: now.toISOString() };
  await db.insert(settings).values({ key: KEY, value }).onConflictDoUpdate({ target: settings.key, set: { value } });
  return header;
}

const stored = async (db: Db) => (await db.select().from(settings).where(eq(settings.key, KEY)))[0]?.value as { hash?: string; at?: string } | undefined;

/** When the current key was made, or null when there is none. */
export async function timerKeyMadeAt(db: Db): Promise<Date | null> {
  const at = (await stored(db))?.at;
  return at ? new Date(at) : null;
}

/** Whether an Authorization header carries the current key. Anything not shaped like one is refused without asking the database. */
export async function isTimerKey(getDb: () => Promise<Db>, header: string): Promise<boolean> {
  if (!header.startsWith(PREFIX)) return false;
  const hash = (await stored(await getDb()))?.hash;
  return !!hash && safeEqual(fingerprint(header), hash);
}
