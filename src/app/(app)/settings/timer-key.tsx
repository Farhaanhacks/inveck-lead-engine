'use client';
import { useActionState } from 'react';
import { createTimerKeyAction } from '@/app/inbound-demo-actions';
import { SubmitButton } from '@/components/submit-button';

/** Makes the key the outside timer sends, and shows it once. `made` says when the current one was made. */
export function TimerKey({ made }: { made: string }) {
  const [header, create] = useActionState(createTimerKeyAction, '');
  return (
    <form action={create} className="mt-3 border-t border-line pt-3">
      <div className="text-xs font-medium text-ink-2">Automatic sync (cron-job.org)</div>
      <p className="mb-2 mt-1 text-xs text-muted">{made ? `Current key made ${made}.` : 'No key made here yet.'} The timer sends it as its Authorization header; it can only start this sync.</p>
      <SubmitButton
        className="btn-secondary"
        pendingText="Making the key…"
        confirmText={made || header ? 'Make a new key? The timer stops working until the new key is pasted into it.' : undefined}
      >
        {made || header ? 'Make a new timer key' : 'Make a timer key'}
      </SubmitButton>
      {header && (
        <div role="status" className="mt-2">
          <label htmlFor="timer-key" className="text-xs">Shown only once. Copy all of it, including “Bearer”, into the value of the timer&apos;s <code>Authorization</code> header:</label>
          <input id="timer-key" readOnly value={header} onFocus={(e) => e.currentTarget.select()} className="field mt-1 font-mono text-xs" />
        </div>
      )}
    </form>
  );
}
