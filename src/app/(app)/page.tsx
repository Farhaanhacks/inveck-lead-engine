import Link from 'next/link';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { getDb } from '@/lib/db';
import { leads } from '@/lib/db/schema';
import { COMPANY_SHEET_SOURCE, COMPANIES_PER_DAY, sheetStats } from '@/lib/company-sheet';
import { getAnalytics, type Best } from '@/lib/analytics';
import { Funnel, WeeklyColumns } from '@/components/charts';
import { roundBadge } from '@/lib/follow-up-sequence';
import { PageHeader } from '@/components/page-header';
import { adminPage } from '@/lib/access';

function StatTile({ label, value, note }: { label: string; value: number | string; note?: string }) {
  return (
    <div className="card p-4">
      <div className="text-xs font-medium text-ink-2">{label}</div>
      <div className="mt-2 text-3xl font-semibold tracking-tight tabular-nums">{value}</div>
      {note && <div className="mt-1 text-xs text-muted">{note}</div>}
    </div>
  );
}

function BestRow({ label, best }: { label: string; best: Best }) {
  return (
    <div>
      <dt className="text-xs text-muted">{label}</dt>
      <dd className="mt-0.5 text-sm">
        {best ? (
          <>
            <span className="font-medium">{best.name}</span>
            <span className="text-ink-2">
              {' '}· {best.hits} of {best.total} {best.metric === 'replied' ? 'replied' : 'qualified'} ({best.rate}%)
            </span>
          </>
        ) : (
          <span className="text-muted">Not enough data yet</span>
        )}
      </dd>
    </div>
  );
}

export default async function Dashboard() {
  await adminPage();
  const db = await getDb();
  const [analytics, [totals], topLeads, stats] = await Promise.all([
    getAnalytics(db),
    db
      .select({
        total: sql<number>`count(*)::int`,
        mine: sql<number>`(count(*) filter (where owner_id is not null))::int`,
        contacts: sql<number>`(count(*) filter (where contact_name <> ''))::int`,
        emails: sql<number>`(count(*) filter (where contact_email <> ''))::int`,
      })
      .from(leads),
    db.select().from(leads).where(and(eq(leads.source, COMPANY_SHEET_SOURCE), isNull(leads.ownerId))).orderBy(leads.id).limit(6),
    sheetStats(db),
  ]);

  return (
    <>
      <PageHeader title="Dashboard" description="Companies from the sheet, who has them, and how the calls and follow-ups are going." />

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
        <StatTile label="Companies in the CRM" value={totals.total} note={`${totals.mine} given to the team`} />
        <StatTile label="Points of contact" value={totals.contacts} note={`${totals.emails} with an email`} />
        <StatTile label="Sheet companies still to give out" value={stats.left} note={`${stats.daysLeft} working days at ${COMPANIES_PER_DAY} each`} />
        <StatTile
          label="Emails sent"
          value={analytics.funnel[2].value}
          note={`${analytics.awaitingReply} awaiting reply · ${analytics.followUpsDue.length} follow-ups due`}
        />
        <StatTile label="Replied" value={analytics.funnel[3].value} note={analytics.replyRate != null ? `${analytics.replyRate}% reply rate` : 'No emails sent yet'} />
      </div>

      <div className="mt-6 grid gap-6 lg:grid-cols-5">
        <section className="card p-5 lg:col-span-3">
          <div className="flex items-baseline justify-between gap-2">
            <h2 className="text-sm font-semibold">Funnel</h2>
            <Link href="/pipeline" className="text-sm text-accent hover:underline">Open pipeline board</Link>
          </div>
          <p className="mb-4 text-xs text-muted">Companies at each step, and how many made it from the step before.</p>
          <Funnel steps={analytics.funnel} />
        </section>

        <div className="space-y-6 lg:col-span-2">
          <section className="card p-5">
            <h2 className="text-sm font-semibold">What’s working</h2>
            <p className="mb-3 text-xs text-muted">
              {analytics.bestSegment?.metric === 'replied' ? 'By reply rate.' : 'By qualification rate, until replies come in.'}
            </p>
            <dl className="space-y-3">
              <BestRow label="Best segment" best={analytics.bestSegment} />
              <BestRow label="Best lead source" best={analytics.bestSource} />
            </dl>
          </section>

          <section className="card p-5">
            <div className="flex items-baseline justify-between gap-2">
              <h2 className="text-sm font-semibold">Follow-ups due</h2>
              <span className="text-xs text-muted tabular-nums">{analytics.followUpsDue.length}</span>
            </div>
            {analytics.followUpsDue.length ? (
              <ul className="mt-2 divide-y divide-line">
                {analytics.followUpsDue.map(({ lead: l, round, dueDate }) => (
                  <li key={l.id} className="flex items-center justify-between gap-3 py-2 text-sm">
                    <Link href={`/leads/${l.id}`} className="min-w-0 truncate font-medium hover:underline">
                      {l.company}
                    </Link>
                    <span className="shrink-0 text-xs text-warning-ink">
                      {roundBadge({ round, dueDate }).label}{l.followUpBody ? ' · draft ready' : ''}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-2 text-sm text-muted">Nothing due. Follow-ups run on the next two working days after the first reach-out.</p>
            )}
          </section>
        </div>
      </div>

      <div className="mt-6 grid gap-6 lg:grid-cols-5">
        <section className="card p-5 lg:col-span-3">
          <h2 className="text-sm font-semibold">Weekly activity</h2>
          <p className="mb-4 text-xs text-muted">Last 8 weeks, Monday to Sunday. Hover a column for its value.</p>
          <div className="grid gap-6 sm:grid-cols-2">
            <WeeklyColumns title="First emails sent" weeks={analytics.weeks} pick={(w) => w.sent} max={Math.max(...analytics.weeks.flatMap((w) => [w.sent, w.replied]))} />
            <WeeklyColumns title="Replies" weeks={analytics.weeks} pick={(w) => w.replied} max={Math.max(...analytics.weeks.flatMap((w) => [w.sent, w.replied]))} />
          </div>
        </section>

        <section className="card overflow-hidden lg:col-span-2">
          <div className="flex items-center justify-between px-5 pt-5 pb-3">
            <h2 className="text-sm font-semibold">Next in the sheet</h2>
            <Link href="/leads" className="text-sm text-accent hover:underline">See all</Link>
          </div>
          {topLeads.length ? (
            <ul>
              {topLeads.map((l) => (
                <li key={l.id} className="flex items-center justify-between gap-3 border-t border-line px-5 py-2.5 text-sm hover:bg-surface-2">
                  <span className="min-w-0">
                    <Link href={`/leads/${l.id}`} className="font-medium hover:underline">{l.company}</Link>
                    <span className="block truncate text-xs text-muted">{[l.contactName, l.contactTitle].filter(Boolean).join(' · ') || l.segment}</span>
                  </span>
                  <span className="shrink-0 text-xs text-ink-2">{l.city}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="px-5 pb-5 text-sm text-muted">The sheet is empty: upload a company sheet in Settings.</p>
          )}
        </section>
      </div>
    </>
  );
}
