'use client';
import { useActionState } from 'react';
import { uploadCompanySheetAction } from '@/app/company-sheet-actions';
import { SubmitButton } from '@/components/submit-button';

export function CompanySheetForm() {
  const [state, upload] = useActionState(uploadCompanySheetAction, undefined);
  return (
    <form action={upload} className="space-y-3">
      <input name="file" type="file" required accept=".xlsx,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" className="field" aria-label="Company sheet" />
      <label className="flex items-start gap-2 text-sm">
        <input type="checkbox" name="replace" defaultChecked className="mt-1" />
        <span>Replace the earlier sheet<span className="block text-xs text-muted">Removes the companies from before that nobody has been given yet. Companies already given out stay with their owners.</span></span>
      </label>
      <div className="flex items-center gap-3">
        <SubmitButton pendingText="Adding the companies…">Add the companies</SubmitButton>
        {state && <p className={`text-sm ${state.ok ? 'text-good-ink' : 'text-critical-ink'}`} role="status">{state.message}</p>}
      </div>
    </form>
  );
}
