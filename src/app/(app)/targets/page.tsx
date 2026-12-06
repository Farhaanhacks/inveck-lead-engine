import { asc, sql } from 'drizzle-orm';
import { getDb } from '@/lib/db';
import { clients, knownCompanies } from '@/lib/db/schema';
import { PageHeader } from '@/components/page-header';
import { ClientsGrid } from './clients-grid';
import { KnownCompanies } from './known-companies';
import { adminPage } from '@/lib/access';

export default async function TargetsPage() {
  await adminPage();
  const db = await getDb();
  const [clientList, [{ knownCount }], knownSample] = await Promise.all([
    db.select().from(clients).orderBy(asc(clients.id)),
    db.select({ knownCount: sql<number>`count(*)::int` }).from(knownCompanies),
    db.select({ company: knownCompanies.company, location: knownCompanies.location }).from(knownCompanies).orderBy(asc(knownCompanies.id)).limit(8),
  ]);

  return (
    <>
      <PageHeader
        title="Clients"
        description="Current clients and the leads INVECK already has. ICPs are edited under Configuration."
      />

      <h2 id="clients" className="mb-1 scroll-mt-6 text-sm font-semibold">Current clients</h2>
      <p className="mb-3 text-sm text-ink-2">
        Clients are never contacted again. Leads marked Won are added here automatically.
      </p>
      <ClientsGrid clients={clientList} />

      <h2 id="own-leads" className="mt-10 mb-1 scroll-mt-6 text-sm font-semibold">Leads INVECK already has</h2>
      <p className="mb-3 text-sm text-ink-2">
        Companies already in the team&apos;s own lead lists, each at its location. A company on this list is not given out again from the company sheet.
      </p>
      <KnownCompanies count={knownCount} sample={knownSample.map((k) => (k.location ? `${k.company} (${k.location})` : k.company))} />
    </>
  );
}
