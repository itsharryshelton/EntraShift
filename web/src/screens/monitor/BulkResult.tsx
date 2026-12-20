/**
 * Per-item result of a bulk Retry / Cancel. Shown once, under the toolbar, as
 * the result of the engineer's own action (so it is a polite live region),
 * and dismissable. Lists every job that did not go through, with the reason.
 */
import { Banner, type BannerTone } from '../../components';
import { plural, type BulkOutcome } from './jobModel';

const VERB = { retry: 'Retried', cancel: 'Cancellation requested for' } as const;
const FAIL = { retry: 'could not be retried', cancel: 'could not be cancelled' } as const;

export function bulkSummaryTitle(o: BulkOutcome): string {
  const attempted = o.succeeded.length + o.failed.length + o.skipped.length;
  if (o.succeeded.length === attempted) return `${VERB[o.kind]} ${plural(attempted, 'job')}`;
  if (o.succeeded.length === 0) return `No jobs ${o.kind === 'retry' ? 'retried' : 'cancelled'}`;
  return `${VERB[o.kind]} ${o.succeeded.length} of ${plural(attempted, 'job')}`;
}

export function BulkResult({ outcome, onClose }: { outcome: BulkOutcome; onClose: () => void }) {
  const ok = outcome.succeeded.length;
  const bad = outcome.failed.length + outcome.skipped.length;
  const tone: BannerTone = bad === 0 ? 'success' : ok === 0 ? 'error' : 'warning';
  return (
    <Banner tone={tone} title={bulkSummaryTitle(outcome)} live="polite" onClose={onClose}>
      {bad === 0 ? (
        outcome.kind === 'retry' ? (
          'Each job resumes from its last checkpoint.'
        ) : (
          'Each job stops at the engine’s next check. Items already copied stay in the destination.'
        )
      ) : (
        <>
          {outcome.failed.length > 0 && (
            <>
              {plural(outcome.failed.length, 'job')} {FAIL[outcome.kind]}:
              <ul className="monitor-bulk-result__list">
                {outcome.failed.map(({ job, message }) => (
                  <li key={job.id}>
                    <span className="monitor-bulk-result__user">{job.sourceEmail}</span> ({job.workload}):{' '}
                    {message}
                  </li>
                ))}
              </ul>
            </>
          )}
          {outcome.skipped.length > 0 && (
            <p className="monitor-bulk-result__skipped">
              Stopped early; {plural(outcome.skipped.length, 'job')} not attempted
              {outcome.stoppedReason ? `. ${outcome.stoppedReason}` : '.'} Jobs that did not go
              through stay selected.
            </p>
          )}
        </>
      )}
    </Banner>
  );
}
