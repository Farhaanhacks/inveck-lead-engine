import Link from 'next/link';
import { getDb } from '@/lib/db';
import { adminPage } from '@/lib/access';
import { PERIODS, periodDays, teamReport, type Period } from '@/lib/team-report';
import { formatTime } from '@/lib/dates';
import { PageHeader } from '@/components/page-header';
import { allocateCompanies, COMPANY_SHEET_SOURCE, sheetStats } from '@/lib/company-sheet';
import { leads, users } from '@/lib/db/schema';
import { MANUFACTURING } from '@/lib/db/seed';
import { and, eq, sql } from 'drizzle-orm';
import { istDay } from '@/lib/tasks';
import { CA_PER_ASSOCIATE, caPausedUntil, getCaDraw, runCaDraw } from '@/lib/ca-sheet';
import { googleCredentials } from '@/lib/google-sheet';
import { giveCompaniesNowAction, redistributeTodayAction, saveCompanyQuotaAction, setCaPauseAction } from '@/app/team-actions';

const hours = (m: number) => (m ? `${Math.floor(m / 60)}h ${String(Math.round(m % 60)).padStart(2, '0')}m` : '—');
const rate = (r: number | null) => (r === null ? '—' : `${r}%`);
const dayLabel = (d: string) => new Intl.DateTimeFormat('en-IN', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' }).format(new Date(`${d}T00:00:00Z`));

export default async function TeamPage({ searchParams }: PageProps<'/team'>) {
  await adminPage();
  const sp = await searchParams;
  const period: Period = PERIODS.some((p) => p.key === sp.period) ? (sp.period as Period) : 'today';
  const { from, to } = periodDays(period);
  const db = await getDb();
  await allocateCompanies(db).catch(() => null);
  await runCaDraw(db).catch(() => null);
  const caConfigured = !!googleCredentials();
  const caDraw = await getCaDraw(db);
  const caPause = await caPausedUntil(db);
  const today = istDay();
  const [{ people, attendance }, sheet, givenRows, userRows] = await Promise.all([
    teamReport(db, from, to),
    sheetStats(db),
    db.select({ owner: leads.ownerId, segment: leads.segment, n: sql<number>`count(*)::int` }).from(leads).where(and(eq(leads.source, COMPANY_SHEET_SOURCE), eq(leads.drawnOn, today))).groupBy(leads.ownerId, leads.segment),
    db.select().from(users).where(eq(users.role, 'bda')),
  ]);
  const given = new Map<number, { m: number; l: number }>();
  for (const r of givenRows) {
    const g = given.get(r.owner!) ?? { m: 0, l: 0 };
    if (r.segment === MANUFACTURING) g.m += r.n; else g.l += r.n;
    given.set(r.owner!, g);
  }
  const quotas = new Map(userRows.map((u) => [u.id, u.drawManufacturing == null && u.drawLogistics == null ? { manufacturing: 50, logistics: 0 } : { manufacturing: u.drawManufacturing ?? 0, logistics: u.drawLogistics ?? 0 }]));
  const totals = people.reduce(
    (t, p) => ({ companies: t.companies + p.companiesDone, attempts: t.attempts + p.callAttempts, connected: t.connected + p.connected, meetings: t.meetings + p.meetings, won: t.won + p.won }),
    { companies: 0, attempts: 0, connected: 0, meetings: 0, won: 0 },
  );
  const th = 'px-3 py-2 text-left font-medium whitespace-nowrap';
  const td = 'px-3 py-2.5 whitespace-nowrap tabular-nums';

  return (
    <>
      <PageHeader title="Team" description="Each BDA's attendance, outreach and conversion. Only administrators see this page." />

      <nav className="mb-6 flex flex-wrap gap-1.5" aria-label="Period">
        {PERIODS.map((p) => (
          <Link
            key={p.key}
            href={p.key === 'today' ? '/team' : `/team?period=${p.key}`}
            aria-current={period === p.key ? 'page' : undefined}
            className={`rounded-full border px-3 py-1 text-sm ${period === p.key ? 'border-accent bg-accent-soft font-medium text-accent' : 'border-line text-ink-2 hover:bg-surface-2'}`}
          >
            {p.label}
          </Link>
        ))}
      </nav>

      <div className="mb-6 grid grid-cols-2 gap-4 md:grid-cols-5">
        {(
          [
            ['Companies completed', totals.companies],
            ['Calls attempted', totals.attempts],
            ['Connected calls', `${totals.connected}${totals.attempts ? ` (${Math.round((totals.connected / totals.attempts) * 100)}%)` : ''}`],
            ['Meetings booked', totals.meetings],
            ['Won', totals.won],
          ] as const
        ).map(([label, v]) => (
          <div key={label} className="card p-4">
            <div className="text-xs text-muted">{label}</div>
            <div className="mt-1 text-2xl font-semibold tabular-nums">{v}</div>
          </div>
        ))}
      </div>

      <section className="card mb-6 p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold">Companies from the company sheet</h2>
            <p className="text-xs text-muted">
              Every working day each active associate is given their daily numbers (50 in all: Manufacturing and 3PL & Logistics) from the sheet, in order, when Today is first opened. Companies not given out carry forward to the next working day.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <form action={giveCompaniesNowAction}>
              <button className="btn-secondary px-3 py-1.5 text-sm">Give out today&apos;s companies now</button>
            </form>
            <form action={redistributeTodayAction}>
              <button className="btn-secondary px-3 py-1.5 text-sm" title="Takes back today's companies nobody has started and deals them again by the daily numbers">Redistribute today&apos;s companies</button>
            </form>
          </div>
        </div>
        <p className="mt-3 text-sm text-ink-2">
          <span className="tabular-nums">{sheet.left}</span> of <span className="tabular-nums">{sheet.total}</span> companies still to give out, about <span className="tabular-nums">{sheet.daysLeft}</span> working days at the current team size.
        </p>
        <div className="mt-3 overflow-x-auto">
          <table className="w-full min-w-[640px] text-sm">
            <thead className="text-xs text-ink-2">
              <tr><th className={th}>Associate</th><th className={th}>Given today</th><th className={th}>Daily numbers</th></tr>
            </thead>
            <tbody className="divide-y divide-line">
              {people.map((p) => {
                const q = quotas.get(p.id) ?? { manufacturing: 0, logistics: 0 };
                const g = given.get(p.id) ?? { m: 0, l: 0 };
                return (
                  <tr key={p.id}>
                    <td className={`${td} font-medium`}>{p.name}</td>
                    <td className={td}>
                      {g.m + g.l} <span className="text-xs text-muted">({g.m} of {q.manufacturing} Manufacturing, {g.l} of {q.logistics} 3PL)</span>
                    </td>
                    <td className={td}>
                      <form action={saveCompanyQuotaAction} className="flex items-center gap-1.5">
                        <input type="hidden" name="userId" value={p.id} />
                        <label className="sr-only" htmlFor={`m-${p.id}`}>{p.name}: Manufacturing a day</label>
                        <input id={`m-${p.id}`} name="manufacturing" type="number" min={0} max={200} defaultValue={q.manufacturing} className="field h-8 w-16 py-1 text-sm" />
                        <span className="text-xs text-muted">Mfg +</span>
                        <label className="sr-only" htmlFor={`l-${p.id}`}>{p.name}: 3PL a day</label>
                        <input id={`l-${p.id}`} name="logistics" type="number" min={0} max={200} defaultValue={q.logistics} className="field h-8 w-16 py-1 text-sm" />
                        <span className="text-xs text-muted">3PL</span>
                        <button className="btn-secondary px-2 py-1 text-xs">Save</button>
                      </form>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      <section className="card mb-6 p-4">
        <h2 className="text-sm font-semibold">CA firms from the Google Sheet</h2>
        <p className="text-xs text-muted">
          Every working day Anchal and Puja are each given {CA_PER_ASSOCIATE} CA firms picked at random from the master sheet, {CA_PER_ASSOCIATE * 2} in all, never a firm given before. They are separate from the Manufacturing and 3PL draw above, and never fill it.
        </p>
        <form action={setCaPauseAction} className="mt-3 flex flex-wrap items-center gap-2 text-sm">
          {caPause ? (
            <>
              <span className="font-medium text-warning-ink">{caPause === '9999-12-31' ? 'Paused: no new CA firms are given until you resume.' : `Paused: no new CA firms are given until ${caPause}.`}</span>
              <button className="btn-secondary">Resume now</button>
            </>
          ) : (
            <>
              <label htmlFor="ca-pause" className="text-ink-2">Pause new CA firms until</label>
              <input id="ca-pause" type="date" name="until" required min={istDay()} className="field h-9 w-auto py-1.5" />
              <button className="btn-secondary">Pause</button>
              <button name="indefinitely" value="1" formNoValidate className="btn-secondary">Pause until I resume</button>
              <span className="text-xs text-muted">They are given again from that day. CA firms already given keep their steps.</span>
            </>
          )}
        </form>
        {!caConfigured ? (
          <p className="mt-2 text-xs text-warning-ink">The sheet isn&apos;t connected yet: add the service-account key as GOOGLE_SERVICE_ACCOUNT_JSON on the server (see the README).</p>
        ) : caDraw ? (
          <>
            <p className="mt-3 text-sm">
              Today: <span className="font-medium tabular-nums">{caDraw.drawn}</span> of {caDraw.wanted} given ({caDraw.perAssociate.map((a) => `${a.name} ${a.drawn} of ${a.wanted}`).join(', ')}).{' '}
              {caDraw.remaining !== null && <span className="text-ink-2">Left in the sheet for the next draw: <span className="tabular-nums">{caDraw.remaining}</span>.</span>}
            </p>
            {caDraw.short && !caDraw.problem && (
              <p className="mt-2 text-xs text-warning-ink">
                Shortfall: {caDraw.perAssociate.filter((a) => a.drawn < a.wanted).map((a) => `${a.name} ${a.wanted - a.drawn} short`).join('; ')}. The sheet has no more eligible firms; the draw checks again about every half hour today.
              </p>
            )}
            {caDraw.problem && <p className="mt-2 text-xs text-warning-ink">{caDraw.problem}.</p>}
          </>
        ) : (
          <p className="mt-3 text-sm text-ink-2">Not drawn yet today (it runs from 8:00 am on working days).</p>
        )}
      </section>

      <section className="card mb-6 overflow-x-auto">
        <div className="border-b border-line px-4 py-3">
          <h2 className="text-sm font-semibold">Outreach and conversion</h2>
          <p className="text-xs text-muted">
            A company is completed when every step for it that day (call, WhatsApp, email, LinkedIn) is ticked. Connect rate is connected calls out of calls attempted. Meetings booked counts every call logged as Demo scheduled, plus leads moved to Meeting Booked on the pipeline board. Meeting rate is meetings booked out of connected calls.
          </p>
        </div>
        <table className="w-full min-w-[1100px] text-sm">
          <thead className="bg-surface-2 text-xs text-ink-2">
            <tr>
              <th className={th}>BDA</th>
              <th className={th}>Leads owned</th>
              <th className={th}>Companies completed</th>
              <th className={th}>Calls attempted</th>
              <th className={th}>Connected</th>
              <th className={th}>Connect rate</th>
              <th className={th}>Emails</th>
              <th className={th}>WhatsApp</th>
              <th className={th}>LinkedIn</th>
              <th className={th}>Meetings booked</th>
              <th className={th}>Meeting rate</th>
              <th className={th}>Won</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {people.map((p) => (
              <tr key={p.id}>
                <td className={`${td} font-medium`}><Link href={`/today?user=${p.id}`} className="hover:underline">{p.name}</Link></td>
                <td className={td}>{p.leadsOwned}</td>
                <td className={td}>{p.companiesDone}</td>
                <td className={td}>{p.callAttempts}</td>
                <td className={td}>{p.connected}</td>
                <td className={td}>{rate(p.connectRate)}</td>
                <td className={td}>{p.emails}</td>
                <td className={td}>{p.whatsapp}</td>
                <td className={td}>{p.linkedin}</td>
                <td className={td}>{p.meetings}</td>
                <td className={td}>{rate(p.meetingRate)}</td>
                <td className={td}>{p.won}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section className="card overflow-x-auto">
        <div className="border-b border-line px-4 py-3">
          <h2 className="text-sm font-semibold">Attendance</h2>
          <p className="text-xs text-muted">Clock-in and clock-out times as each person pressed them, plus when they first and last used the app that day. Indian time.</p>
        </div>
        <table className="w-full min-w-[760px] text-sm">
          <thead className="bg-surface-2 text-xs text-ink-2">
            <tr>
              <th className={th}>Day</th>
              <th className={th}>BDA</th>
              <th className={th}>Clocked in</th>
              <th className={th}>Clocked out</th>
              <th className={th}>Time clocked</th>
              <th className={th}>First seen</th>
              <th className={th}>Last seen</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {attendance.map((a) => (
              <tr key={`${a.day}-${a.name}`}>
                <td className={td}>{dayLabel(a.day)}</td>
                <td className={`${td} font-medium`}>{a.name}</td>
                <td className={td}>{a.clockInAt ? formatTime(a.clockInAt) : <span className="text-warning-ink">Did not clock in</span>}</td>
                <td className={td}>{a.clockOutAt ? formatTime(a.clockOutAt) : a.clockInAt ? <span className="text-muted">Still clocked in</span> : '—'}</td>
                <td className={td}>{a.clockInAt && a.clockOutAt ? hours((a.clockOutAt.getTime() - a.clockInAt.getTime()) / 60000) : '—'}</td>
                <td className={td}>{formatTime(a.firstSeenAt)}</td>
                <td className={td}>{formatTime(a.lastSeenAt)}</td>
              </tr>
            ))}
            {!attendance.length && (
              <tr><td colSpan={7} className="px-3 py-6 text-center text-muted">Nobody used the app in this period.</td></tr>
            )}
          </tbody>
        </table>
        {people.some((p) => p.daysPresent === 0) && (
          <p className="border-t border-line px-4 py-3 text-xs text-warning-ink">
            Not seen in this period: {people.filter((p) => p.daysPresent === 0).map((p) => p.name).join(', ')}
          </p>
        )}
      </section>
    </>
  );
}
