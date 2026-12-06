import { getDb } from '@/lib/db';
import { getCurrentUser } from '@/lib/users';
import { assignUnowned } from '@/lib/assign';
import { allocateCompanies } from '@/lib/company-sheet';
import { ownerScope } from '@/lib/access';
import { CALL_FEEDBACK, CALL_STATUSES, cleanDay, cleanMedium, cleanOutcome, CONTACT_CHANNELS, DATE_FILTERS, inDayRange, LINKEDIN_OUTCOMES, loadTracker, MAIL_OUTCOMES, matchesOutcome, trackerCells } from '@/lib/tracker';
import { OutcomeFilter } from './outcome-filter';
import { PageHeader } from '@/components/page-header';
import { AutoFilterForm } from '@/components/auto-filter-form';
import { TrackerTable, type TrackerViewRow } from './tracker-table';
import { icps } from '@/lib/db/schema';
import { cleanOrigin, ORIGINS, originOf } from '@/lib/lead-origin';

const PAGE_SIZE = 25;

export default async function TrackerPage({ searchParams }: PageProps<'/tracker'>) {
  const me = (await getCurrentUser())!;
  const db = await getDb();
  await assignUnowned(db);
  await allocateCompanies(db).catch(() => null);
  const sp = await searchParams;
  const q = typeof sp.q === 'string' ? sp.q.trim().toLowerCase() : '';
  // Medium and its outcome. An old link with ?feedback=… still works: it is a call outcome.
  const legacyCall = typeof sp.feedback === 'string' && sp.feedback !== '';
  const medium = legacyCall ? 'call' : cleanMedium(sp.medium);
  const outcome = cleanOutcome(medium, legacyCall ? sp.feedback : sp.outcome);
  // A date, or a range of dates (start and end), on the day the lead was added or last called.
  const dateBy = DATE_FILTERS.some((d) => d.value === sp.dateBy) ? (sp.dateBy as 'added' | 'call') : 'added';
  // The ICP (a lead's segment, as on Today) and where the data came from: Manual research, System data or Inbound.
  const segment = typeof sp.segment === 'string' ? sp.segment : '';
  const origin = cleanOrigin(sp.origin);
  const from = cleanDay(sp.from);
  const to = cleanDay(sp.to);
  const backwards = !!from && !!to && from > to;
  const [all, segmentRows] = await Promise.all([loadTracker(db, ownerScope(me)), db.select({ segment: icps.segment, active: icps.active }).from(icps)]);
  const segments = segmentRows.filter((r) => r.active).map((r) => r.segment);
  const rows = all.filter(
    (r) =>
      (!q || [r.lead.company, r.lead.contactName, r.lead.city].some((v) => v.toLowerCase().includes(q))) &&
      (!segment || r.lead.segment === segment) &&
      (!origin || originOf(r.lead) === origin) &&
      matchesOutcome(r, medium, outcome) &&
      (backwards || inDayRange(dateBy === 'call' ? r.lastCallAt : r.lead.createdAt, from, to)),
  );
  // One page of leads at a time: the table and every save redraw only these.
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const page = Math.min(Math.max(1, Math.floor(Number(sp.page)) || 1), pages);
  const view: TrackerViewRow[] = rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map((r) => {
    const c = trackerCells(r);
    return {
      id: r.lead.id,
      cells: {
        company: c[0],
        location: c[1],
        name: c[3],
        title: c[4],
        phone: c[6],
        email: r.lead.contactEmail,
        callStatus: c[7],
        callRemark: c[9],
        callsDone: c[10],
        callDate: c[11],
        status: c[14],
        segment: c[16],
        poc: c[17],
        date: c[18],
        owner: c[19],
      },
      callStatus: r.lead.callStatus,
      autoCallStatus: r.autoCallStatus,
      callFeedback: r.lead.callFeedback,
      contactChannel: r.lead.contactChannel,
      autoChannel: r.autoChannel,
      mailOutcome: r.mailOutcome,
      linkedinOutcome: r.linkedinOutcome,
      remark: r.lead.remark,
      linkedin: r.lead.contactLinkedin,
      website: r.lead.website,
      origin: originOf(r.lead),
      contacts: r.contacts.map((p) => ({
        id: p.id, name: p.name, title: p.title, phone: p.phone, email: p.email, linkedin: p.linkedin,
        callStatus: p.callStatus, callFeedback: p.callFeedback, callRemark: p.callRemark, mailOutcome: p.mailOutcome, linkedinOutcome: p.linkedinOutcome, remark: p.remark,
      })),
    };
  });

  const pageLink = (n: number) => `/tracker?${new URLSearchParams({ ...(q ? { q } : {}), ...(segment ? { segment } : {}), ...(origin ? { origin } : {}), ...(medium ? { medium } : {}), ...(outcome ? { outcome } : {}), ...(from || to ? { dateBy, ...(from ? { from } : {}), ...(to ? { to } : {}) } : {}), page: String(n) })}`;

  return (
    <>
      <PageHeader title="Tracker" description="Every lead in one table, with the columns INVECK asked for plus mail and LinkedIn outcomes. Outcomes and remarks save as you change them.">
        <a href="/api/tracker/csv" download className="btn-secondary">Download CSV</a>
      </PageHeader>
      <AutoFilterForm className="mb-4 flex flex-wrap items-center gap-3 text-sm">
        <input type="search" name="q" defaultValue={q} aria-label="Search company, person or city" placeholder="Search company, person or city" className="field h-9 max-w-xs py-1.5" />
        <select name="segment" defaultValue={segment} aria-label="ICP" className="field h-9 w-auto py-1.5">
          <option value="">All ICPs</option>
          {segments.map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
        <select name="origin" defaultValue={origin} aria-label="Where the data came from" className="field h-9 w-auto py-1.5">
          <option value="">All data</option>
          {ORIGINS.map((o) => <option key={o} value={o}>{o}</option>)}
        </select>
        <OutcomeFilter medium={medium} outcome={outcome} />
        <fieldset className="flex flex-wrap items-center gap-2">
          <legend className="sr-only">Filter by date</legend>
          <select name="dateBy" defaultValue={dateBy} aria-label="Which date to filter on" className="field h-9 w-auto py-1.5">
            {DATE_FILTERS.map((d) => <option key={d.value} value={d.value}>{d.label}</option>)}
          </select>
          <label className="flex items-center gap-1 text-muted">
            From
            <input type="date" name="from" defaultValue={from} max={to || undefined} aria-label="From date" className="field h-9 w-auto py-1.5" />
          </label>
          <label className="flex items-center gap-1 text-muted">
            To
            <input type="date" name="to" defaultValue={to} min={from || undefined} aria-label="To date" className="field h-9 w-auto py-1.5" />
          </label>
          {(from || to) && (
            <a href={`/tracker?${new URLSearchParams({ ...(q ? { q } : {}), ...(segment ? { segment } : {}), ...(origin ? { origin } : {}), ...(medium ? { medium } : {}), ...(outcome ? { outcome } : {}) })}`} className="text-xs font-medium text-accent hover:underline">Clear dates</a>
          )}
        </fieldset>
        <span className="ml-auto text-xs text-muted tabular-nums">{rows.length} of {all.length} leads</span>
      </AutoFilterForm>
      {backwards && <p role="alert" className="mb-3 text-xs text-critical-ink">The start date is after the end date, so the dates are not being used. Pick a start on or before the end.</p>}
      {(from || to) && !backwards && (
        <p className="mb-3 text-xs text-muted">
          {DATE_FILTERS.find((d) => d.value === dateBy)!.label}: {from && to ? (from === to ? from : `${from} to ${to}`) : from ? `from ${from}` : `up to ${to}`}.
          {dateBy === 'call' ? ' Leads not called yet are left out.' : ''}
        </p>
      )}
      {pages > 1 && (
        <nav aria-label="Pages of leads" className="mb-3 flex items-center gap-4 text-sm">
          {page > 1 ? <a href={pageLink(page - 1)} className="font-medium text-accent hover:underline">← Previous</a> : <span className="text-muted">← Previous</span>}
          <span className="text-xs text-muted tabular-nums">Page {page} of {pages}</span>
          {page < pages ? <a href={pageLink(page + 1)} className="font-medium text-accent hover:underline">Next →</a> : <span className="text-muted">Next →</span>}
        </nav>
      )}
      <TrackerTable rows={view} options={{ contactChannel: CONTACT_CHANNELS, callStatus: CALL_STATUSES, callFeedback: CALL_FEEDBACK, mailOutcome: MAIL_OUTCOMES, linkedinOutcome: LINKEDIN_OUTCOMES }} showOwner={me.role === 'admin'} segments={segments} />
    </>
  );
}
