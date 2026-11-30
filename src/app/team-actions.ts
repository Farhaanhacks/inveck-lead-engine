'use server';

import { revalidatePath } from 'next/cache';
import { after } from 'next/server';
import { escalate, type Escalation } from '@/lib/escalate';
import { hasScheduledMeeting } from '@/lib/meetings';
import { setTeamQuota } from '@/lib/config';
import { cleanContact, contactFields, saveContactEdit, saveContactEmail, teamEmail } from '@/lib/contact-edit';
import { redraftForContact } from '@/lib/pipeline/redraft';
import { liveServices } from '@/lib/run-driver';
import { and, eq, gt, gte, inArray, isNull, lte, ne, or } from 'drizzle-orm';
import { getDb } from '@/lib/db';
import { attendance, leads, people, sentEmails, tasks, users, type LeadStatus, type Task, type TaskKind } from '@/lib/db/schema';
import { emailedAlready } from '@/lib/mail/plan';
import { getHolidays } from '@/lib/holidays';
import { cancelFollowUpSequence, isJunkReason, isQualifyingOutcome, junkIfComplete, restoreLead, ruleForLeadId, startFollowUpSequence, stopFollowUpsAfterNegativeLinkedin, endSequenceAfterWrongNumber, endFollowUpsAfterPositive } from '@/lib/follow-up-sequence';
import { isLinkedinNegative } from '@/lib/linkedin-outcomes';
import { followUpsEnded, isPositiveLead, POSITIVE_CALL_OUTCOMES } from '@/lib/follow-up-eligibility';
import { moveAfterOutreach, stageAfterOutreach, undoOutreachStage } from '@/lib/stages';
import { logActivity } from '@/lib/activity';
import { clockIn, clockOut } from '@/lib/attendance';
import { canReassign } from '@/lib/assign';
import { runDailyDraw, topUpDraw } from '@/lib/draw';
import { runCaDraw, setCaPause } from '@/lib/ca-sheet';
import { CALL_FEEDBACK, CLIENT_OUTCOMES, cleanDay, cleanPhone, CONTACT_FIELDS, NOT_INTERESTED, validTrackerValue, type TrackerField } from '@/lib/tracker';
import { mayActOn } from '@/lib/access';
import { addPhone, dropFirstPhone, putPhoneBack, waNumber } from '@/lib/phones';
import { ON_A_CALL, recordConsent, undoCallConsent, WA_DETAILS_STEP } from '@/lib/whatsapp/contacts';
import { checkPassword, DEFAULT_PASSWORD, hashPassword, MARKETING_PASSWORD, MIN_PASSWORD_LENGTH, requireSessionUser, requireUser } from '@/lib/users';
import { callAgainAt, CA_AFTER_NOTE, CA_FALLBACK_STEP, CA_WAITING_STEP, dayCounts, DAILY_LINKEDIN_LIMIT, isCaSegment, istDay, markCompanyDay, nextWorkingDay, planCaFallback } from '@/lib/tasks';

const str = (f: FormData, k: string) => String(f.get(k) ?? '').trim();

const OUTCOMES: Record<TaskKind, string[]> = {
  call: ['connected', 'no_answer', 'busy', 'wrong_number', 'no_contact', 'skipped'],
  whatsapp: ['sent', 'skipped'],
  linkedin: ['sent', 'skipped', 'accepted', 'already_sent'],
  email: ['done', 'skipped'],
};

const WRONG_PREFIX = 'Wrong number: ';

const OUTCOME_TEXT: Record<string, string> = {
  connected: 'Call connected',
  no_answer: 'Call: no answer',
  busy: 'Call: busy or voicemail',
  wrong_number: 'Call: wrong number',
  no_contact: 'Call: no contact found',
};

/** A date typed as YYYY-MM-DD that is today or later, else ''. */
function futureDay(value: string): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && value >= istDay() ? value : '';
}

/** Turned away (already logged on a page that was out of date, not theirs): the page still redraws, so it shows what is saved. */
function refreshToday() {
  revalidatePath('/today');
  revalidatePath('/followups');
}

/**
 * What logging a step came to. `already`: it was logged before (a second click, a second tab), so nothing was done again.
 * A refusal always says why, so the button never just sits there.
 */
export type TaskResult = { ok: true; already?: boolean } | { ok: false; error: string };
function refuse(error: string): TaskResult {
  refreshToday();
  return { ok: false, error };
}

/** Logs what happened on a task. A connected call needs a note and ends the rest of the sequence for that lead. */
export async function completeTaskAction(form: FormData): Promise<TaskResult> {
  const user = await requireUser();
  const id = Number(str(form, 'id'));
  const outcome = str(form, 'outcome');
  const note = str(form, 'note').slice(0, 2000);
  const db = await getDb();
  const [task] = await db.select().from(tasks).where(eq(tasks.id, id));
  if (!task) return refuse('This step no longer exists. The list has been refreshed.');
  // Logged already (a repeated click, or another tab): nothing is done a second time.
  if (task.doneAt) {
    refreshToday();
    return { ok: true, already: true };
  }
  // Only the owner logs their own work, so the daily numbers are always theirs.
  if (task.ownerId !== user.id) return refuse('Only the person this company belongs to can log this step.');
  if (!OUTCOMES[task.kind].includes(outcome)) return refuse("That outcome doesn't fit this step.");
  // A CA firm's waiting step is only ever marked accepted; "accepted" fits nothing else.
  if ((task.step === CA_WAITING_STEP) !== (outcome === 'accepted')) return refuse(outcome === 'accepted' ? 'Request accepted only applies to the waiting step.' : 'This step is only marked once the LinkedIn request is accepted.');
  const feedback = str(form, 'feedback');
  // Demo scheduled means a Teams meeting was approved and created first (Approve and Schedule): never by this call alone.
  if (task.kind === 'call' && outcome === 'connected' && feedback === 'Demo scheduled' && !(await hasScheduledMeeting(db, task.leadId))) return refuse('Schedule the Teams meeting first (Approve and Schedule): a call is saved as Demo scheduled only once it exists.');
  if (task.kind === 'call' && outcome === 'connected' && (!note || !(CALL_FEEDBACK as readonly string[]).includes(feedback))) return refuse('Write what was discussed and choose the call outcome before saving the call.');
  if (task.kind === 'linkedin' && outcome === 'sent') {
    if ((await dayCounts(db, task.ownerId)).linkedinSent >= DAILY_LINKEDIN_LIMIT) return refuse(`You have already sent today's limit of ${DAILY_LINKEDIN_LIMIT} LinkedIn requests. Try again tomorrow, or skip this one.`);
  }

  const now = new Date();
  // A wrong number is taken off the lead (and kept on the task, so Undo can put it back).
  const [lead] = await db.select({ phone: leads.contactPhone, segment: leads.segment }).from(leads).where(eq(leads.id, task.leadId));
  const ca = isCaSegment(lead?.segment ?? '');
  // "Already sent a request" is only for a CA firm's first-day LinkedIn step.
  if (outcome === 'already_sent' && (!ca || task.step === CA_WAITING_STEP)) return refuse("'Already sent a request' only applies to a CA firm's first LinkedIn step.");
  // With several numbers, the first is the one dialled: only that one goes; the next is tried after.
  const dropped = dropFirstPhone(lead?.phone ?? '');
  const wrong = task.kind === 'call' && outcome === 'wrong_number' && !!dropped.removed;
  // The claim: only the request that actually marks the step done goes on to do the rest, so two clicks (or two tabs) at
  // once can never log the call twice, plan the follow-ups twice or write the activity twice.
  const claimed = await db
    .update(tasks)
    .set({ doneAt: now, outcome, note: wrong ? `${WRONG_PREFIX}${dropped.removed}` : note || task.note })
    .where(and(eq(tasks.id, id), isNull(tasks.doneAt)))
    .returning({ id: tasks.id });
  if (!claimed.length) {
    refreshToday();
    return { ok: true, already: true };
  }
  if (!task.priority) await catchUp(db, task, now);
  // Keep the tracker's outcome columns in step with what was logged.
  if (task.kind === 'call' && outcome === 'connected') {
    await db
      .update(leads)
      .set({ callRemark: note, ...((CALL_FEEDBACK as readonly string[]).includes(feedback) ? { callFeedback: feedback } : {}) })
      .where(eq(leads.id, task.leadId));
  }
  // Wrong number only once no number is left to try.
  if (task.kind === 'call' && outcome === 'wrong_number' && !dropped.rest) await db.update(leads).set({ callFeedback: 'Wrong number' }).where(eq(leads.id, task.leadId));
  // No contact found: nothing to call or WhatsApp today, so today's WhatsApp is ticked off with the call
  // (Undo brings it back). The tracker's call outcome says so too.
  if (task.kind === 'call' && outcome === 'no_contact') await db.update(leads).set({ callFeedback: 'No contact found' }).where(eq(leads.id, task.leadId));
  if (task.kind === 'call' && outcome === 'no_contact') {
    await db
      .update(tasks)
      .set({ doneAt: now, outcome: 'closed', note: 'No contact found' })
      .where(and(eq(tasks.leadId, task.leadId), eq(tasks.kind, 'whatsapp'), isNull(tasks.doneAt), lte(tasks.dueDate, istDay())));
    // And no follow-ups for the company (INVECK's decision, 27 Oct 2026): every open follow-up round, today's and later,
    // is ticked off with the call (Undo brings them back). It isn't moved to Deleted for it. CA firms keep their own flow.
    if (!ca) await db.update(tasks).set({ doneAt: now, outcome: 'closed' }).where(and(eq(tasks.leadId, task.leadId), isNull(tasks.doneAt), gt(tasks.followUpRound, 0)));
  }
  if (task.kind === 'email' && outcome === 'done') {
    await followUpSentByHand(db, task);
    await db.update(leads).set({ mailOutcome: 'Sent' }).where(and(eq(leads.id, task.leadId), inArray(leads.mailOutcome, ['', 'Not sent'])));
  }
  if (task.kind === 'linkedin' && (outcome === 'sent' || outcome === 'already_sent')) {
    await db.update(leads).set({ linkedinOutcome: 'Request sent' }).where(and(eq(leads.id, task.leadId), inArray(leads.linkedinOutcome, ['', 'Not sent'])));
  }
  if (ca) await caNextSteps(db, task, outcome, now);
  if (wrong) {
    await db.update(leads).set({ contactPhone: dropped.rest }).where(eq(leads.id, task.leadId));
    await db.update(people).set({ phone: dropped.rest }).where(and(eq(people.leadId, task.leadId), eq(people.isPrimary, true)));
    await logActivity(
      db,
      task.leadId,
      'note',
      dropped.rest
        ? `Number ${dropped.removed} marked wrong and removed. Next number to try: ${dropped.rest.split(',')[0]}.`
        : `Number ${dropped.removed} marked wrong and removed. Find the right one with ContactOut.`,
    );
  }

  const what =
    task.kind === 'call'
      ? OUTCOME_TEXT[outcome]
      : task.kind === 'whatsapp'
        ? 'WhatsApp message sent'
        : task.kind === 'linkedin'
          ? outcome === 'already_sent'
            ? 'LinkedIn request had already been sent (no new request)'
            : 'LinkedIn connection request sent'
          : 'Email sent';
  const skipped = outcome === 'skipped';
  await logActivity(db, task.leadId, task.kind === 'call' && !skipped ? 'call' : 'note', skipped ? `${task.title}: skipped` : `${what}${task.step ? ` (${task.step})` : ''}${note ? `. ${note}` : ''}`);

  // The P2 flow: only when a connected call says it is the wrong person. Unanswered calls never switch the contact
  // by themselves: the follow-up sequence runs its five rounds and the lead is then moved to Deleted.
  let escalated: Escalation | null = null;
  if (task.kind === 'call' && ['no_answer', 'busy', 'wrong_number'].includes(outcome)) {
    // A wrong number with another one saved: call that one today (not one of the five follow-up rounds).
    if (wrong && dropped.rest) {
      await db.insert(tasks).values({
        leadId: task.leadId,
        ownerId: task.ownerId,
        kind: 'call',
        step: 'Call again',
        title: 'Call the next number',
        dueDate: istDay(),
        slot: 'day',
        note: `${RETRY_NOTE}${task.id}`,
      });
    }
  }

  if (task.kind === 'call' && outcome === 'connected') {
    // Not interested: nothing more to send, today or later. Otherwise today's WhatsApp, email and LinkedIn
    // still go out, and the later follow-up rounds stop: the conversation has started.
    const dropped = ([...NOT_INTERESTED, ...CLIENT_OUTCOMES] as readonly string[]).includes(feedback);
    await db
      .update(tasks)
      .set({ doneAt: now, outcome: 'closed' })
      .where(and(eq(tasks.leadId, task.leadId), isNull(tasks.doneAt), eq(tasks.priority, false), dropped ? undefined : gt(tasks.dueDate, istDay())));
    // They agreed on the call to hear from INVECK on WhatsApp: kept on record (undoing the call takes it
    // back), and the details go on WhatsApp today.
    const waId = form.get('waConsent') === 'on' && !dropped ? waNumber(lead?.phone ?? '') : '';
    if (waId) {
      await recordConsent(db, { waId, leadId: task.leadId, how: ON_A_CALL, by: { id: user.id, name: user.name }, taskId: task.id, at: now });
      const open = await db.select({ id: tasks.id }).from(tasks).where(and(eq(tasks.leadId, task.leadId), eq(tasks.kind, 'whatsapp'), isNull(tasks.doneAt), lte(tasks.dueDate, istDay()))).limit(1);
      if (!open.length) await db.insert(tasks).values({ leadId: task.leadId, ownerId: task.ownerId, kind: 'whatsapp', step: WA_DETAILS_STEP, title: 'Send the details on WhatsApp', dueDate: istDay(), slot: 'day', createdAt: now });
    }
    const asked = futureDay(str(form, 'callbackDate'));
    // A callback for today isn't due straight away (the call was just made, and the company would stay
    // on top of the list as if nothing was logged): this evening at 5 pm, or from 2 pm the next working morning.
    const callback = asked && asked === istDay(now) ? callAgainAt(now) : asked ? { day: asked, slot: 'day' as const } : null;
    if (callback) {
      await db.insert(tasks).values({
        leadId: task.leadId,
        ownerId: task.ownerId,
        kind: 'call',
        step: 'Promised callback',
        title: 'Promised callback',
        dueDate: callback.day,
        slot: callback.slot,
        priority: true,
        note,
      });
      if (callback.day > istDay(now)) await planAlongside(db, task.leadId, task.ownerId, callback.day, 'Promised callback');
      await logActivity(db, task.leadId, 'note', `Callback promised for ${callback.day}${callback.slot === 'evening' ? ' at 5 pm' : callback.slot === 'morning' ? ' at 9 am' : ''}`);
    }
  }
  if (task.kind === 'call' && outcome === 'connected' && feedback === 'Not the right person') escalated = await escalate(db, task.leadId, 'wrong_person', now);
  if (escalated?.switched) after(async () => redraftForContact(await getDb(), await liveServices(), task.leadId));

  // The pipeline follows what was logged: Contacted, a conversation, a meeting, or lost.
  const [current] = await db.select({ status: leads.status }).from(leads).where(eq(leads.id, task.leadId));
  const target = current && !escalated?.deleted && stageAfterOutreach(current.status, task.kind, outcome, feedback);
  if (target) {
    const from = await moveAfterOutreach(db, task.leadId, target, now);
    if (from) await db.update(tasks).set({ stageFrom: `${from}>${target}` }).where(eq(tasks.id, task.id));
  }
  // The follow-up sequence: a call saved as no answer or busy starts it right away; a
  // connected call stops it (and it never starts for a lead that has had one).
  if (task.kind === 'call' && outcome === 'connected') {
    await cancelFollowUpSequence(db, task.leadId, 'a call connected', { now });
    // A positive result (Interested, a demo, a client) also ends a CA firm's rounds and blocks any later scheduling.
    if ((POSITIVE_CALL_OUTCOMES as readonly string[]).includes(feedback)) await endFollowUpsAfterPositive(db, task.leadId, now);
  }
  // A wrong number with the Configuration box off (the default) starts no sequence and ends a running one: the lead stays a lead. With
  // the box on it is treated like no answer, by the rule below.
  else if (task.kind === 'call' && outcome === 'wrong_number' && !isQualifyingOutcome('wrong_number', (await ruleForLeadId(db, task.leadId)).outcomes)) await endSequenceAfterWrongNumber(db, task.leadId, now);
  else if (task.kind === 'call' && isQualifyingOutcome(outcome, (await ruleForLeadId(db, task.leadId)).outcomes) && !escalated?.switched && !escalated?.deleted) await startFollowUpSequence(db, task.leadId, now);
  // The last round done (every step done or skipped): the lead goes to Deleted as junk.
  if (task.followUpRound > 0) await junkIfComplete(db, task.leadId, now);
  await markCompanyDay(db, task.leadId, task.ownerId);
  revalidatePath('/today');
  revalidatePath('/followups');
  revalidatePath('/team');
  revalidatePath('/pipeline');
  revalidatePath('/leads');
  revalidatePath(`/leads/${task.leadId}`);
  return { ok: true };
}

/**
 * An email step marked sent after the first email had gone was a follow-up, sent by hand: its draft is
 * used up and the count moves on (as sending it from Outlook does), so the next round doesn't offer the
 * same text again. What it replaced is kept on the step for Undo.
 */
async function followUpSentByHand(db: Awaited<ReturnType<typeof getDb>>, task: Task) {
  const [lead] = await db.select().from(leads).where(eq(leads.id, task.leadId));
  if (!lead || !emailedAlready(lead)) return;
  // Sent from Outlook: that already moved the follow-ups on.
  const [fromOutlook] = await db.select({ id: sentEmails.id }).from(sentEmails).where(and(eq(sentEmails.taskId, task.id), eq(sentEmails.status, 'sent')));
  if (fromOutlook) return;
  const step = task.followUpRound > 0 ? task.followUpRound : Math.min(lead.followUpStep + 1, (await ruleForLeadId(db, lead.id)).rounds);
  const was = { subject: lead.followUpSubject, body: lead.followUpBody, step: lead.followUpStep };
  await db.update(tasks).set({ followUpFrom: JSON.stringify(was) }).where(eq(tasks.id, task.id));
  await db
    .update(leads)
    .set({ followUpSubject: '', followUpBody: '', followUpStep: step })
    .where(eq(leads.id, lead.id));
}

/** Undo of an email marked sent: a follow-up's draft and count come back; a first email is not sent after all. */
async function undoEmailSent(db: Awaited<ReturnType<typeof getDb>>, task: Task) {
  const was = (() => {
    try {
      return task.followUpFrom ? (JSON.parse(task.followUpFrom) as { subject: string; body: string; step: number }) : null;
    } catch {
      return null;
    }
  })();
  if (was) {
    // Unless a new follow-up was written since.
    await db
      .update(leads)
      .set({ followUpSubject: was.subject, followUpBody: was.body, followUpStep: was.step })
      .where(and(eq(leads.id, task.leadId), eq(leads.followUpBody, '')));
    await db.update(tasks).set({ followUpFrom: '' }).where(eq(tasks.id, task.id));
    return;
  }
  // The first email, unless another email step was logged or an email went from Outlook.
  const [other] = await db.select({ id: tasks.id }).from(tasks).where(and(eq(tasks.leadId, task.leadId), eq(tasks.kind, 'email'), eq(tasks.outcome, 'done'), ne(tasks.id, task.id))).limit(1);
  const [fromOutlook] = await db.select({ id: sentEmails.id }).from(sentEmails).where(and(eq(sentEmails.leadId, task.leadId), eq(sentEmails.status, 'sent'))).limit(1);
  if (!other && !fromOutlook) await db.update(leads).set({ mailOutcome: '' }).where(and(eq(leads.id, task.leadId), eq(leads.mailOutcome, 'Sent')));
}

/**
 * One message per channel catches the person up: logging a WhatsApp, email or call also ticks off the
 * other ones of that kind still open for the company from earlier rounds, so a missed day never leaves
 * a backlog to send twice. The follow-up rounds (and a CA firm's three rounds) are never ticked off this way: each round is done (or
 * skipped) by a person. This evening's round still comes in the evening.
 */
async function catchUp(db: Awaited<ReturnType<typeof getDb>>, task: typeof tasks.$inferSelect, now: Date) {
  const today = istDay();
  const open = await db
    .select({ id: tasks.id, dueDate: tasks.dueDate, slot: tasks.slot })
    .from(tasks)
    .where(and(eq(tasks.leadId, task.leadId), eq(tasks.kind, task.kind), isNull(tasks.doneAt), eq(tasks.priority, false), eq(tasks.followUpRound, 0), eq(tasks.caRound, 0), lte(tasks.dueDate, today)));
  const laterToday = (t: { dueDate: string; slot: string }) => t.dueDate === today && t.slot === 'evening' && !(task.dueDate === today && task.slot === 'evening');
  const ids = open.filter((t) => t.id !== task.id && !laterToday(t)).map((t) => t.id);
  // Same time as the logged task, so Undo can bring them back together.
  if (ids.length) await db.update(tasks).set({ doneAt: now, outcome: 'closed' }).where(and(inArray(tasks.id, ids), isNull(tasks.doneAt)));
}

/**
 * A CA firm's flow (see planCaSequence):
 * - request sent: wait for it to be accepted from today; not accepted, three rounds of call, WhatsApp
 *   and email, the first on the next working day and the others on the two working days after it;
 * - request already sent earlier ("Already sent a request"): no new request; the wait for acceptance
 *   starts and round 1 is today, so the call, WhatsApp and email show at once;
 * - no request (skipped, no LinkedIn): round 1 today, no wait;
 * - accepted: the firm is done (everything still open is ticked off);
 * - all three rounds logged (every call, WhatsApp and email done or skipped): the firm is done (the wait ends too).
 * Everything ticked off here shares the logged step's time, so Undo brings it back with it.
 */
async function caNextSteps(db: Awaited<ReturnType<typeof getDb>>, task: typeof tasks.$inferSelect, outcome: string, now: Date) {
  if (task.kind === 'linkedin' && task.step !== CA_WAITING_STEP && (outcome === 'sent' || outcome === 'skipped' || outcome === 'already_sent')) {
    const today = istDay();
    // A positive outcome or a negative LinkedIn response ends the follow-ups: no rounds are planned for this firm.
    const [li] = await db.select({ callFeedback: leads.callFeedback, mailOutcome: leads.mailOutcome, linkedinOutcome: leads.linkedinOutcome }).from(leads).where(eq(leads.id, task.leadId));
    if (li && followUpsEnded(li)) return;
    // Never twice, not even on a repeated click: what this step set up is set up once.
    const [already] = await db.select({ id: tasks.id }).from(tasks).where(and(eq(tasks.leadId, task.leadId), eq(tasks.note, `${CA_AFTER_NOTE}${task.id}`))).limit(1);
    if (already) return;
    // A request logged again after an Undo replaces what the first one set up.
    await db.delete(tasks).where(and(eq(tasks.leadId, task.leadId), isNull(tasks.doneAt), inArray(tasks.step, [CA_WAITING_STEP, CA_FALLBACK_STEP])));
    const holidays = await getHolidays(db);
    // Sent now: round 1 on the next working day. Sent earlier, or no LinkedIn: round 1 today.
    const plan = planCaFallback(today, outcome === 'sent' ? nextWorkingDay(today, holidays) : today, outcome !== 'skipped', holidays, await ruleForLeadId(db, task.leadId));
    await db.insert(tasks).values(plan.map((t) => ({ ...t, leadId: task.leadId, ownerId: task.ownerId, note: `${CA_AFTER_NOTE}${task.id}` })));
    return;
  }
  if (outcome === 'accepted') {
    await db.update(tasks).set({ doneAt: now, outcome: 'closed' }).where(and(eq(tasks.leadId, task.leadId), isNull(tasks.doneAt), eq(tasks.priority, false)));
    // Acceptance never overwrites a response already recorded (positive, negative, neutral).
    await db.update(leads).set({ linkedinOutcome: 'Accepted' }).where(and(eq(leads.id, task.leadId), inArray(leads.linkedinOutcome, ['', 'Not sent', 'Request sent'])));
    return;
  }
  if (task.step === CA_FALLBACK_STEP) {
    const left = await db.select({ id: tasks.id }).from(tasks).where(and(eq(tasks.leadId, task.leadId), isNull(tasks.doneAt), eq(tasks.step, CA_FALLBACK_STEP))).limit(1);
    if (!left.length) await db.update(tasks).set({ doneAt: now, outcome: 'closed' }).where(and(eq(tasks.leadId, task.leadId), isNull(tasks.doneAt), eq(tasks.step, CA_WAITING_STEP)));
  }
}

const RETRY_NOTE = 'auto-retry:';

/**
 * Every day a company is on the list it gets the full set: a callback or a call-again day also
 * gets a WhatsApp and an email, unless that day already has them.
 */
async function planAlongside(db: Awaited<ReturnType<typeof getDb>>, leadId: number, ownerId: number, day: string, step: string) {
  const planned = await db.select({ kind: tasks.kind }).from(tasks).where(and(eq(tasks.leadId, leadId), eq(tasks.dueDate, day), isNull(tasks.doneAt)));
  for (const kind of ['whatsapp', 'email'] as const) {
    if (planned.some((p) => p.kind === kind)) continue;
    await db.insert(tasks).values({ leadId, ownerId, kind, step, title: `${step}: ${kind === 'email' ? 'email' : 'WhatsApp'}`, dueDate: day, slot: 'day' });
  }
}

export async function clockInAction() {
  const user = await requireUser();
  if (user.id) await clockIn(await getDb(), user.id);
  revalidatePath('/today');
  revalidatePath('/followups');
}

export async function clockOutAction() {
  const user = await requireUser();
  if (user.id) await clockOut(await getDb(), user.id);
  revalidatePath('/today');
  revalidatePath('/followups');
}

export type PasswordState = { ok: boolean; message: string } | undefined;

export async function changePasswordAction(_prev: PasswordState, form: FormData): Promise<PasswordState> {
  // Every profile changes its own password, the Marketing one included.
  const user = await requireSessionUser();
  if (!user.id) return { ok: false, message: 'The admin password is set in the server settings (APP_PASSWORD), not here.' };
  const current = String(form.get('current') ?? '');
  const next = String(form.get('next') ?? '');
  const confirm = String(form.get('confirm') ?? '');
  const db = await getDb();
  const [row] = await db.select().from(users).where(eq(users.id, user.id));
  if (!row || !(await checkPassword(current, row.passwordHash))) return { ok: false, message: 'Your current password is wrong.' };
  if (next.length < MIN_PASSWORD_LENGTH) return { ok: false, message: `Choose a password of at least ${MIN_PASSWORD_LENGTH} characters.` };
  if (next === DEFAULT_PASSWORD || next === MARKETING_PASSWORD || (row.role === 'blogs' && next === process.env.BLOGS_INITIAL_PASSWORD)) return { ok: false, message: 'Choose a password other than the starting one.' };
  if (next !== confirm) return { ok: false, message: 'The two new passwords are different.' };
  await db.update(users).set({ passwordHash: await hashPassword(next), mustChangePassword: false }).where(eq(users.id, user.id));
  revalidatePath('/', 'layout');
  return { ok: true, message: 'Password changed.' };
}

/** Admin only: puts a team member back on the starting password, to be changed at next login. */
export async function resetPasswordAction(form: FormData) {
  const user = await requireUser();
  if (user.role !== 'admin') return;
  const id = Number(str(form, 'userId'));
  if (!id) return;
  const db = await getDb();
  await db.update(users).set({ passwordHash: await hashPassword(DEFAULT_PASSWORD), mustChangePassword: true }).where(eq(users.id, id));
  revalidatePath('/account');
}

export async function assignOwnerAction(form: FormData) {
  const user = await requireUser();
  const id = Number(str(form, 'id'));
  const ownerId = Number(str(form, 'ownerId'));
  const db = await getDb();
  const [owner] = await db.select().from(users).where(and(eq(users.id, ownerId), eq(users.active, true)));
  const [lead] = id ? await db.select({ ownerId: leads.ownerId }).from(leads).where(eq(leads.id, id)) : [];
  if (!owner || !lead || !canReassign(user, lead)) return;
  await db.update(leads).set({ ownerId }).where(eq(leads.id, id));
  // Open tasks go with the lead.
  await db.update(tasks).set({ ownerId }).where(and(eq(tasks.leadId, id), isNull(tasks.doneAt)));
  await logActivity(db, id, 'note', `Owner changed to ${owner.name}`);
  revalidatePath(`/leads/${id}`);
  revalidatePath('/leads');
  revalidatePath('/today');
  revalidatePath('/followups');
}

/** Admin only: wipes a team member's logged tasks and attendance (testing before go-live). Their sequences are planned again. */
export async function resetTodayLogAction(form: FormData) {
  const user = await requireUser();
  if (user.role !== 'admin') return;
  const id = Number(str(form, 'userId'));
  if (!id) return;
  const db = await getDb();
  // Put back numbers that test clicks marked wrong, before the log that remembers them goes.
  const wrong = await db.select({ leadId: tasks.leadId, note: tasks.note }).from(tasks).where(and(eq(tasks.ownerId, id), eq(tasks.outcome, 'wrong_number')));
  for (const w of wrong) {
    if (w.note.startsWith(WRONG_PREFIX)) {
      const [l] = await db.select({ phone: leads.contactPhone }).from(leads).where(eq(leads.id, w.leadId));
      await db.update(leads).set({ contactPhone: putPhoneBack(l?.phone ?? '', w.note.slice(WRONG_PREFIX.length)) }).where(eq(leads.id, w.leadId));
    }
  }
  // Stages that test clicks moved go back, latest first.
  const moved = await db.select().from(tasks).where(and(eq(tasks.ownerId, id), ne(tasks.stageFrom, '')));
  for (const t of moved.sort((x, y) => (y.doneAt?.getTime() ?? 0) - (x.doneAt?.getTime() ?? 0))) {
    const [from, to] = t.stageFrom.split('>') as [LeadStatus, LeadStatus];
    if (t.doneAt) await undoOutreachStage(db, t.leadId, from, to, t.doneAt);
  }
  await db.delete(tasks).where(eq(tasks.ownerId, id));
  await db.delete(attendance).where(eq(attendance.userId, id));
  // The tracker's outcome columns start empty again too.
  await db.update(leads).set({ callFeedback: '', callStatus: '', callRemark: '', mailOutcome: '', linkedinOutcome: '' }).where(eq(leads.ownerId, id));
  revalidatePath('/today');
  revalidatePath('/followups');
  revalidatePath('/tracker');
}

/**
 * Puts a logged item back on today's list. Works on today's items only. Undoing a connected call
 * also brings back the rest of that lead's sequence and removes the callback it set; undoing a
 * wrong number puts the number back on the lead.
 */
export async function undoTaskAction(form: FormData) {
  const user = await requireUser();
  const id = Number(str(form, 'id'));
  const db = await getDb();
  const [task] = await db.select().from(tasks).where(eq(tasks.id, id));
  if (!task?.doneAt || task.ownerId !== user.id || task.outcome === 'closed') return;
  if (istDay(task.doneAt) !== istDay()) return;
  const wasWrong = task.outcome === 'wrong_number' && task.note.startsWith(WRONG_PREFIX);
  await db
    .update(tasks)
    .set({ doneAt: null, outcome: '', note: wasWrong ? '' : task.note })
    .where(eq(tasks.id, id));
  if (wasWrong) {
    const phone = task.note.slice(WRONG_PREFIX.length);
    const [l] = await db.select({ phone: leads.contactPhone }).from(leads).where(eq(leads.id, task.leadId));
    const back = putPhoneBack(l?.phone ?? '', phone);
    await db.update(leads).set({ contactPhone: back }).where(eq(leads.id, task.leadId));
    await db.update(people).set({ phone: back }).where(and(eq(people.leadId, task.leadId), eq(people.isPrimary, true)));
  }
  if (task.kind === 'call' && (task.outcome === 'no_answer' || task.outcome === 'busy' || task.outcome === 'wrong_number')) {
    await db.delete(tasks).where(and(eq(tasks.note, `${RETRY_NOTE}${task.id}`), isNull(tasks.doneAt)));
    // and the WhatsApp and email planned alongside it
    await db.delete(tasks).where(and(eq(tasks.leadId, task.leadId), eq(tasks.step, 'Call again'), isNull(tasks.doneAt), gte(tasks.createdAt, task.doneAt)));
    // The call that started the follow-up sequence is undone: the sequence goes with it, unless a round has been worked.
    if (task.followUpRound === 0) {
      const [l] = await db.select({ started: leads.followUpStartedOn }).from(leads).where(eq(leads.id, task.leadId));
      const rounds = await db.select({ doneAt: tasks.doneAt }).from(tasks).where(and(eq(tasks.leadId, task.leadId), gt(tasks.followUpRound, 0)));
      if (l?.started === istDay(task.doneAt) && rounds.every((r) => !r.doneAt)) {
        await db.delete(tasks).where(and(eq(tasks.leadId, task.leadId), gt(tasks.followUpRound, 0)));
        await db.update(leads).set({ followUpStartedOn: '' }).where(eq(leads.id, task.leadId));
      }
    }
  }
  // Undoing the step that moved the lead to Deleted (the last follow-up round) brings the lead back.
  if (task.followUpRound > 0) {
    const [l] = await db.select({ status: leads.status, reason: leads.deletedReason }).from(leads).where(eq(leads.id, task.leadId));
    if (l?.status === 'Deleted' && isJunkReason(l.reason)) await restoreLead(db, task.leadId, user.name);
  }
  // A CA firm's request (or skipping it) set up a wait and a call, WhatsApp and email: they go with it.
  if (task.kind === 'linkedin' && (task.outcome === 'sent' || task.outcome === 'skipped' || task.outcome === 'already_sent')) {
    await db.delete(tasks).where(and(eq(tasks.note, `${CA_AFTER_NOTE}${task.id}`), or(isNull(tasks.doneAt), eq(tasks.outcome, 'closed'))));
    if (task.outcome === 'sent' || task.outcome === 'already_sent') await db.update(leads).set({ linkedinOutcome: '' }).where(and(eq(leads.id, task.leadId), eq(leads.linkedinOutcome, 'Request sent')));
  }
  if (task.kind === 'email' && task.outcome === 'done') await undoEmailSent(db, task);
  if (task.outcome === 'accepted') {
    await db.update(leads).set({ linkedinOutcome: 'Request sent' }).where(and(eq(leads.id, task.leadId), eq(leads.linkedinOutcome, 'Accepted')));
  }
  // Whatever was ticked off along with it (the rest of the sequence after a connected call, or earlier rounds caught up) comes back too.
  await db.update(tasks).set({ doneAt: null, outcome: '' }).where(and(eq(tasks.leadId, task.leadId), eq(tasks.outcome, 'closed'), eq(tasks.doneAt, task.doneAt)));
  if (task.kind === 'call' && task.outcome === 'connected') {
    await undoCallConsent(db, task.id);
    await db.delete(tasks).where(and(eq(tasks.leadId, task.leadId), eq(tasks.step, WA_DETAILS_STEP), isNull(tasks.doneAt), gte(tasks.createdAt, task.doneAt)));
    await db.delete(tasks).where(and(eq(tasks.leadId, task.leadId), eq(tasks.priority, true), isNull(tasks.doneAt), gte(tasks.createdAt, task.doneAt)));
    await db.delete(tasks).where(and(eq(tasks.leadId, task.leadId), eq(tasks.step, 'Promised callback'), isNull(tasks.doneAt), gte(tasks.createdAt, task.doneAt)));
  }
  if (task.stageFrom) {
    const [from, to] = task.stageFrom.split('>') as [LeadStatus, LeadStatus];
    await undoOutreachStage(db, task.leadId, from, to, task.doneAt);
    await db.update(tasks).set({ stageFrom: '' }).where(eq(tasks.id, id));
  }
  await markCompanyDay(db, task.leadId, task.ownerId);
  revalidatePath('/pipeline');
  await logActivity(db, task.leadId, 'note', `Undone: ${task.title}${task.step && !task.title.startsWith(task.step) ? ` (${task.step})` : ''}`);
  revalidatePath('/today');
  revalidatePath('/followups');
  revalidatePath(`/leads/${task.leadId}`);
}

/** A cell on the tracker sheet: call status, call outcome, mail outcome, LinkedIn outcome or remark. */
export async function updateTrackerFieldAction(id: number, field: TrackerField, value: string): Promise<{ ok: boolean }> {
  if (!['callFeedback', 'callStatus', 'contactChannel', 'mailOutcome', 'linkedinOutcome', 'remark', 'callRemark'].includes(field)) return { ok: false };
  const clean = String(value ?? '').trim();
  if (!validTrackerValue(field, clean) || !(await mayActOn(id))) return { ok: false };
  const db = await getDb();
  await db.update(leads).set({ [field]: clean, updatedAt: new Date() }).where(eq(leads.id, id));
  // A negative response on LinkedIn ends the follow-ups: its open steps are cancelled and nothing more is scheduled.
  if (field === 'linkedinOutcome' && isLinkedinNegative(clean)) {
    await stopFollowUpsAfterNegativeLinkedin(db, id);
    revalidatePath('/today');
    revalidatePath('/followups');
  }
  // A positive outcome saved for the lead (call, email or LinkedIn) ends its follow-ups the same way, and blocks any later scheduling.
  if (field !== 'remark' && field !== 'callRemark' && clean) {
    const [now] = await db.select({ callFeedback: leads.callFeedback, mailOutcome: leads.mailOutcome, linkedinOutcome: leads.linkedinOutcome }).from(leads).where(eq(leads.id, id));
    if (now && isPositiveLead(now)) {
      await endFollowUpsAfterPositive(db, id);
      revalidatePath('/today');
      revalidatePath('/followups');
    }
  }
  if (field === 'contactChannel') {
    await logActivity(db, id, 'note', clean ? `Point of contact: ${clean}` : 'Point of contact back to automatic (from what was logged)');
  } else if (field !== 'remark' && field !== 'callRemark' && clean) {
    const label = field === 'callStatus' ? 'Call status' : field === 'callFeedback' ? 'Call outcome' : field === 'mailOutcome' ? 'Mail outcome' : 'LinkedIn outcome';
    await logActivity(db, id, 'note', `${label}: ${clean}`);
  }
  revalidatePath('/tracker');
  revalidatePath(`/leads/${id}`);
  return { ok: true };
}

/**
 * A status or remark for one extra contact at a company (a person added beside the main contact). Each contact has their own,
 * so changing one never touches the company's or another contact's. Only the company's owner (or an administrator) can.
 */
export async function updateTrackerContactFieldAction(personId: number, field: TrackerField, value: string): Promise<{ ok: boolean }> {
  const clean = String(value ?? '').trim();
  if (!CONTACT_FIELDS.includes(field) || !validTrackerValue(field, clean)) return { ok: false };
  const db = await getDb();
  const [person] = await db.select().from(people).where(and(eq(people.id, Number(personId)), eq(people.isPrimary, false)));
  if (!person || !(await mayActOn(person.leadId))) return { ok: false };
  await db.update(people).set({ [field]: clean }).where(eq(people.id, person.id));
  if (field !== 'remark' && field !== 'callRemark' && clean) {
    const label = field === 'callStatus' ? 'Call status' : field === 'callFeedback' ? 'Call outcome' : field === 'mailOutcome' ? 'Mail outcome' : 'LinkedIn outcome';
    await logActivity(db, person.leadId, 'note', `${person.name}: ${label}: ${clean}`);
  }
  revalidatePath('/tracker');
  revalidatePath(`/leads/${person.leadId}`);
  return { ok: true };
}

/**
 * The Contact Number cell on the tracker. Only the number changes: the contact's (and their People
 * row's) when the lead has a contact, else the company's own number. It doesn't confirm the contact.
 * Digits, spaces and + - ( ) / , only; empty clears it.
 */
export async function updateTrackerPhoneAction(id: number, value: string): Promise<{ ok: boolean; value?: string }> {
  const phone = cleanPhone(value);
  if (phone === null) return { ok: false };
  if (!(await mayActOn(id))) return { ok: false };
  const db = await getDb();
  const [lead] = await db.select().from(leads).where(eq(leads.id, id));
  if (!lead) return { ok: false };
  const now = new Date();
  if (lead.contactName) {
    if (phone === lead.contactPhone) return { ok: true, value: phone };
    await db.update(leads).set({ contactPhone: phone, updatedAt: now }).where(eq(leads.id, id));
    await db.update(people).set({ phone }).where(and(eq(people.leadId, id), eq(people.isPrimary, true)));
    await logActivity(db, id, 'contact', phone ? `Number for ${lead.contactName} set to ${phone} (tracker)` : `Number for ${lead.contactName} removed (tracker)`);
  } else {
    if (phone === lead.companyPhone) return { ok: true, value: phone };
    await db.update(leads).set({ companyPhone: phone, updatedAt: now }).where(eq(leads.id, id));
    await logActivity(db, id, 'note', phone ? `Company number set to ${phone} (tracker)` : 'Company number removed (tracker)');
  }
  revalidatePath('/tracker');
  revalidatePath('/today');
  revalidatePath('/followups');
  revalidatePath(`/leads/${id}`);
  return { ok: true, value: phone };
}

/** The Email cell on the tracker: the main contact's email only (see saveContactEmail). Empty clears it. */
export async function updateTrackerEmailAction(id: number, value: string): Promise<{ ok: boolean; value?: string }> {
  if (!(await mayActOn(id))) return { ok: false };
  const saved = await saveContactEmail(await getDb(), id, value);
  if (saved === null) return { ok: false };
  revalidatePath('/tracker');
  revalidatePath('/today');
  revalidatePath('/followups');
  revalidatePath(`/leads/${id}`);
  return { ok: true, value: saved };
}

export type ContactFormState = { error: string; saved?: boolean };

/**
 * Corrects the point of contact from Today: name, designation, number, email, LinkedIn. The email is the lead's one contactEmail (kept in
 * step with the contact's People row by saveContactEdit), so every page and the email sender read what is saved here. An email that
 * isn't one is refused with a message; a form without an email field leaves the saved one alone; an emptied field removes it.
 */
async function saveContactFromForm(form: FormData): Promise<ContactFormState> {
  const id = Number(str(form, 'id'));
  if (!id || !(await mayActOn(id))) return { error: 'Only the person this company belongs to can change its contact.' };
  if (!cleanContact(contactFields(form))) return { error: 'That email address is not valid. Use one address like name@company.com, or empty the field to remove it. Nothing was saved.' };
  try {
    const db = await getDb();
    // Saved from the contact form itself: the team vouches for this contact even when nothing changed.
    const saved = await saveContactEdit(db, id, contactFields(form), { force: true });
    // The tier the team chose (P1, P2, P3), or worked out from the title ('').
    if (form.has('contactTier')) {
      const tier = str(form, 'contactTier');
      await db.update(leads).set({ contactTier: ['P1', 'P2', 'P3'].includes(tier) ? tier : '' }).where(eq(leads.id, id));
    }
    // Someone new gets an email written to them.
    if (saved?.newPerson) after(async () => redraftForContact(await getDb(), await liveServices(), id));
  } catch (e) {
    console.error('[contact] save failed:', e);
    return { error: "The contact couldn't be saved. Check the details and try again." };
  }
  revalidatePath('/today');
  revalidatePath('/followups');
  revalidatePath('/tracker');
  revalidatePath(`/leads/${id}`);
  return { error: '', saved: true };
}

export async function updateContactAction(form: FormData) {
  await saveContactFromForm(form);
}

/** The Edit point of contact form on Today: the same save, answering with a message for the form to show. */
export async function saveContactFormAction(_prev: ContactFormState, form: FormData): Promise<ContactFormState> {
  return saveContactFromForm(form);
}

/** Pauses the CA firm draw until a day (it resumes that day), or resumes it now (administrators). */
export async function setCaPauseAction(form: FormData) {
  const user = await requireUser();
  if (user.role !== 'admin') return;
  const day = cleanDay(str(form, 'until'));
  await setCaPause(await getDb(), day > istDay() ? day : '');
  for (const p of ['/team', '/today']) revalidatePath(p);
}

/** Runs today's morning draw straight away (administrators), or tops up a short one from companies added since. */
export async function drawNowAction() {
  const user = await requireUser();
  if (user.role !== 'admin') return;
  const db = await getDb();
  if (!(await runDailyDraw(db, { force: true }))) await topUpDraw(db, { force: true });
  // The CA firms from the Google Sheet: whatever Anchal and Puja are still short of today.
  try {
    await runCaDraw(db, { force: true });
  } catch (e) {
    console.error('[ca-sheet] draw failed:', e instanceof Error ? e.message : e);
  }
  for (const p of ['/team', '/today', '/tracker', '/leads']) revalidatePath(p);
}

/** An associate's own daily list for the morning draw, per segment (Team page). From the next draw (or a top-up today). */
export async function saveDrawQuotaAction(form: FormData) {
  const user = await requireUser();
  if (user.role !== 'admin') return;
  const id = Number(form.get('userId'));
  const count = (name: string) => {
    const n = Math.round(Number(form.get(name)));
    return Number.isFinite(n) ? Math.min(200, Math.max(0, n)) : null;
  };
  const manufacturing = count('manufacturing');
  const logistics = count('logistics');
  if (!id || manufacturing === null || logistics === null) return;
  const db = await getDb();
  await db.update(users).set({ drawManufacturing: manufacturing, drawLogistics: logistics }).where(and(eq(users.id, id), eq(users.role, 'bda')));
  // Allocation (Configuration) is what the draw reads: keep it in step.
  await setTeamQuota(db, id, { manufacturing, logistics });
  for (const p of ['/team', '/today', '/']) revalidatePath(p);
}

const QUICK_FIELDS = { contactPhone: 'number', contactLinkedin: 'LinkedIn', contactEmail: 'email' } as const;
/** An email added when the contact already has one: kept as another point of contact. */
const OTHER_EMAIL = 'Other email';

/** Saves a number, email or LinkedIn link the team member found themselves, straight from a Today row. */
export async function saveFoundDetailAction(form: FormData) {
  const id = Number(str(form, 'id'));
  const field = str(form, 'field') as keyof typeof QUICK_FIELDS;
  if (!(field in QUICK_FIELDS) || !(await mayActOn(id))) return;
  let value = str(form, 'value').slice(0, field === 'contactLinkedin' ? 300 : 200);
  if (field === 'contactPhone' && value.replace(/\D/g, '').length < 6) return;
  if (field === 'contactEmail') {
    value = value.toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return;
  }
  if (field === 'contactLinkedin' && !/^https?:\/\//i.test(value)) value = `https://${value}`;
  if (!value) return;
  const db = await getDb();
  const [lead] = await db.select({ phone: leads.contactPhone, email: leads.contactEmail }).from(leads).where(eq(leads.id, id));
  if (!lead) return;
  if (field === 'contactEmail') {
    // The first email is the contact's (the draft goes to it); any more are kept beside it.
    if (!lead.email) {
      await db.update(leads).set({ contactEmail: value, ...teamEmail(value), updatedAt: new Date() }).where(eq(leads.id, id));
      await db.update(people).set({ email: value, ...teamEmail(value) }).where(and(eq(people.leadId, id), eq(people.isPrimary, true)));
    } else {
      const known = (await db.select({ email: people.email }).from(people).where(eq(people.leadId, id))).map((p) => p.email.toLowerCase());
      if (value === lead.email.toLowerCase() || known.includes(value)) return;
      await db.insert(people).values({ leadId: id, name: OTHER_EMAIL, email: value, source: 'Added by the team', evidence: 'Added by the team' });
    }
  } else {
    // A number is added to the ones already saved (a contact can have several); a LinkedIn replaces.
    const saved = field === 'contactPhone' ? addPhone(lead.phone, value) : value;
    await db.update(leads).set({ [field]: saved, updatedAt: new Date() }).where(eq(leads.id, id));
    const personField = { contactPhone: 'phone', contactLinkedin: 'linkedin' } as const;
    await db.update(people).set({ [personField[field]]: saved }).where(and(eq(people.leadId, id), eq(people.isPrimary, true)));
  }
  await logActivity(db, id, 'contact', `Point of contact's ${QUICK_FIELDS[field]} added by the team: ${value}`);
  revalidatePath('/today');
  revalidatePath('/followups');
  revalidatePath('/tracker');
  revalidatePath(`/leads/${id}`);
}
