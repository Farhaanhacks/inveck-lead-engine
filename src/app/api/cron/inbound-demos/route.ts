import { runSecret } from '@/lib/auth';
import { getDb } from '@/lib/db';
import { syncInboundDemos } from '@/lib/inbound-demo';
import { safeEqual } from '@/lib/safe-equal';
import { isTimerKey } from '@/lib/timer-key';

export const maxDuration = 300;

/**
 * Syncs the inbound demo Google Sheet (a daily safety net, see vercel.json; Today also syncs it every few minutes while
 * someone has it open). Secured like the other scheduled routes: only the Vercel cron secret or the outside timer's key gets in. Safe to run again.
 */
export async function GET(request: Request) {
  // Vercel's own cron sends the run secret. An outside timer (every five minutes, which Vercel's free plan can't schedule) uses its
  // own key instead (made on the Settings page, or INBOUND_SYNC_SECRET in Vercel), so the main secret never leaves Vercel. Either
  // only starts this read-only sync.
  const given = request.headers.get('authorization') ?? '';
  const own = process.env.INBOUND_SYNC_SECRET?.trim() ?? '';
  const fromVercel = given === `Bearer ${await runSecret()}`;
  const allowed = fromVercel || (own.length >= 24 && safeEqual(given, `Bearer ${own}`)) || (await isTimerKey(getDb, given));
  if (!allowed) {
    return Response.json({ error: 'Forbidden' }, { status: 403 });
  }
  const db = await getDb();
  const r = await syncInboundDemos(db);
  return Response.json({ read: r.read, created: r.created, meetings: r.meetings, merged: r.merged, skipped: r.skipped.length, noMeeting: r.noMeeting.length, blocked: r.blocked.length, mismatches: r.mismatches, error: r.error });
}
