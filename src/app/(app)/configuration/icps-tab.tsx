import type { Product } from '@/lib/db/schema';
import { saveIcpAction, toggleIcpAction } from '@/app/configuration-actions';
import { listIcps } from '@/lib/config';
import { getDb } from '@/lib/db';

const AREA = 'field font-[inherit] leading-snug';

/** ICPs: the product's customer profiles. A lead's segment is its ICP's name; the P1, P2 and P3 titles tell which tier a point of contact is. */
export async function IcpsTab({ product }: { product: Product }) {
  const db = await getDb();
  const icps = await listIcps(db, product.id);
  return (
    <div className="space-y-6">
      <section className="card p-5">
        <h2 className="text-sm font-semibold">ICPs</h2>
        <p className="mb-3 text-xs text-muted">Add or edit ICPs for {product.name}. An ICP is available in Templates and Follow-up rules as soon as it exists. A lead&apos;s segment is its ICP&apos;s name.</p>
        <ul className="divide-y divide-line">
          {icps.map((i) => (
            <li key={i.id} className="py-3">
              <details>
                <summary className="flex cursor-pointer flex-wrap items-center gap-2 text-sm font-medium">
                  {i.segment}
                  <span className={`rounded-full px-2 py-0.5 text-xs ${i.active ? 'bg-good-soft text-good-ink' : 'bg-neutral-soft text-ink-2'}`}>{i.active ? 'Active' : 'Inactive'}</span>
                </summary>
                <IcpForm productId={product.id} icp={i} />
                <form action={toggleIcpAction} className="mt-2">
                  <input type="hidden" name="productId" value={product.id} />
                  <input type="hidden" name="id" value={i.id} />
                  <input type="hidden" name="active" value={i.active ? '0' : '1'} />
                  <button className="btn-secondary px-3 py-1 text-sm">{i.active ? 'Deactivate this ICP' : 'Activate this ICP'}</button>
                </form>
              </details>
            </li>
          ))}
          {icps.length === 0 && <li className="py-3 text-sm text-muted">No ICPs yet for this product. Add the first one below.</li>}
        </ul>
      </section>

      <section className="card p-5">
        <h2 className="text-sm font-semibold">Add an ICP to {product.name}</h2>
        <IcpForm productId={product.id} />
      </section>
    </div>
  );
}

type IcpFormValue = { id: number; segment: string; description: string; industries: string; geography: string; companySize: string; mustHaves: string; dealBreakers: string; searchInstructions: string; targetTitles: string; p2Titles: string; p3Titles: string; avoidTitles: string; pitchAngle: string };

function IcpForm({ productId, icp }: { productId: number; icp?: IcpFormValue }) {
  const k = icp?.id ?? 'new';
  const t = (name: keyof IcpFormValue, label: string, rows = 2) => (
    <div>
      <label htmlFor={`${name}-${k}`} className="label">{label}</label>
      <textarea id={`${name}-${k}`} name={name} defaultValue={icp ? String(icp[name]) : ''} rows={rows} className={AREA} />
    </div>
  );
  return (
    <form action={saveIcpAction} className="mt-3 space-y-3">
      <input type="hidden" name="productId" value={productId} />
      {icp && <input type="hidden" name="id" value={icp.id} />}
      <div className="max-w-sm">
        <label htmlFor={`segment-${k}`} className="label">ICP name</label>
        <input id={`segment-${k}`} name="segment" defaultValue={icp?.segment ?? ''} required className="field" />
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        {t('industries', 'Industries')}
        {t('geography', 'Locations')}
        {t('companySize', 'Company size', 1)}
        {t('dealBreakers', 'Exclusions (what rules a company out)')}
      </div>
      {t('description', 'Description')}
      {t('mustHaves', 'Must-haves')}
      <div className="grid gap-3 sm:grid-cols-2">
        {t('targetTitles', 'P1 titles (approached first)')}
        {t('p2Titles', 'P2 titles')}
        {t('p3Titles', 'P3 titles')}
        {t('avoidTitles', 'Titles to avoid')}
      </div>
      {t('pitchAngle', 'Pitch angle', 2)}
      <button className="btn-primary">{icp ? 'Save ICP' : 'Add ICP'}</button>
    </form>
  );
}
