import { useEffect, useState } from 'react';
import type { DeployStatus as Status, PublicConfig, PublishResult } from '@shared/types';
import { api } from '../api';
import { fmtWhen } from '../browser/format';

const POLL_MS = 5000;

/** Polls GET /api/deploys/:correlation every 5 s until the run completes. */
function useDeploy(correlation: string | undefined) {
  const [status, setStatus] = useState<Status>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (!correlation) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    let failures = 0;
    const tick = () => {
      api.deploy(correlation).then(
        (s) => {
          if (!live) return;
          failures = 0;
          setError(undefined);
          setStatus(s);
          if (s.status !== 'completed') timer = setTimeout(tick, POLL_MS);
        },
        (e: unknown) => {
          if (!live) return;
          failures++;
          if (failures >= 3) setError(e instanceof Error ? e.message : String(e));
          if (failures < 60) timer = setTimeout(tick, POLL_MS);
        },
      );
    };
    tick();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [correlation]);
  return { status, error };
}

function stepState(s: { status: string; conclusion: string | null }): 'done' | 'failed' | 'running' | 'waiting' | 'skipped' {
  if (s.status === 'completed') {
    if (s.conclusion === 'success') return 'done';
    if (s.conclusion === 'skipped' || s.conclusion === 'neutral') return 'skipped';
    return 'failed';
  }
  return s.status === 'in_progress' ? 'running' : 'waiting';
}

type Step = Status['steps'][number];

/** Consecutive steps of the same job, in order (a run lists build, then deploy). */
export function groupByJob(steps: Step[]): { job?: string; steps: Step[] }[] {
  const out: { job?: string; steps: Step[] }[] = [];
  for (const s of steps) {
    const last = out[out.length - 1];
    if (last && last.job === s.job) last.steps.push(s);
    else out.push({ job: s.job, steps: [s] });
  }
  return out;
}

const STEP_LABEL = { done: 'done', failed: 'failed', running: 'running', waiting: 'waiting', skipped: 'skipped' };

function targetLabel(r: PublishResult, config: PublicConfig | undefined): string {
  if (r.target === 'dev') return 'Published to dev';
  if (config?.siteBranchIsProd ?? r.branch === 'master') return 'Published to jussiroine.com';
  return `Committed to ${r.branch}`;
}

/** The last publish of this note, with its deploy as a live step list. */
export function LastPublish({ result, config }: { result: PublishResult; config: PublicConfig | undefined }) {
  const correlation = result.deploy?.correlation;
  const { status, error } = useDeploy(correlation);
  const done = status?.status === 'completed';
  const ok = done && status?.conclusion === 'success';
  const env = result.deploy?.environment === 'prod' ? 'jussiroine.com' : 'dev';
  const repo = config?.repo;

  let headline: string;
  if (result.deployError) headline = 'Committed, but no deploy started';
  else if (!correlation) headline = result.target === 'site' && (config?.siteBranchIsProd ?? false) ? 'jussiroine.com deploys on push' : 'Committed';
  else if (!status || status.status === 'pending') headline = `Waiting for the ${env} deploy to start…`;
  else if (!done) headline = `Deploying to ${env}…`;
  else if (ok) headline = `Live on ${env}`;
  else headline = `The ${env} deploy ${status?.conclusion === 'cancelled' ? 'was cancelled' : 'failed'}`;

  return (
    <section className={`publish-card${(done && !ok) || result.deployError ? ' publish-card-failed' : ''}`} aria-label="Last publish" aria-live="polite">
      <div className="publish-card-head">
        <strong>{targetLabel(result, config)}</strong>
        <span className="muted">
          {fmtWhen(result.at)} ·{' '}
          {repo ? (
            <a href={`https://github.com/${repo}/commit/${result.commitSha}`} target="_blank" rel="noreferrer">
              <code>{result.commitSha.slice(0, 7)}</code>
            </a>
          ) : (
            <code>{result.commitSha.slice(0, 7)}</code>
          )}{' '}
          on <code>{result.branch}</code>
        </span>
      </div>

      <p className="publish-card-status">
        {correlation && !done && <span className="spinner" aria-hidden="true" />}
        {headline}
        {result.deployError && <>: {result.deployError}. Run the deploy workflow on GitHub, or publish again.</>}
        {!correlation && !result.deployError && (
          <>
            . It should be at{' '}
            <a href={result.liveUrl} target="_blank" rel="noreferrer">
              {result.liveUrl.replace(/^https?:\/\//, '')}
            </a>{' '}
            in a few minutes{result.target === 'site' && !(config?.siteBranchIsProd ?? false) ? ' once the branch is merged to master' : ''}.
          </>
        )}
      </p>

      {status && status.steps.length > 0 && (
        <div className="steps-jobs">
          {groupByJob(status.steps).map((g, gi) => (
            <div key={gi} className="steps-job">
              {g.job && <p className="steps-job-name">{g.job}</p>}
              <ol className="steps">
                {g.steps.map((s, i) => {
                  const st = stepState(s);
                  return (
                    <li key={`${i}-${s.name}`} className={`step step-${st}`}>
                      <span className="step-dot" aria-hidden="true" />
                      <span className="step-name">{s.name}</span>
                      <span className="visually-hidden">{STEP_LABEL[st]}</span>
                    </li>
                  );
                })}
              </ol>
            </div>
          ))}
        </div>
      )}

      {error && <p className="fm-warn">Could not read the deploy status: {error}</p>}

      <p className="publish-card-links">
        {ok && (
          <a className="btn btn-small" href={result.liveUrl} target="_blank" rel="noreferrer">
            Open {result.liveUrl.replace(/^https?:\/\//, '')}
          </a>
        )}
        {status?.runUrl && (
          <a href={status.runUrl} target="_blank" rel="noreferrer">
            Run on GitHub
          </a>
        )}
      </p>
    </section>
  );
}
