import { useId, useMemo, useState } from 'react';
import type { PublicConfig, PublishConflict, PublishResult, PublishTarget } from '@shared/types';
import { api, ApiError } from '../api';
import { Dialog } from '../Dialog';
import { fileName, hunks, lineDiff, type Issue } from './model';

export interface PublishInput {
  draftId: string;
  noteId: string;
  path: string;
  baseSha: string | null;
  text: string;
  title: string;
  isNew: boolean;
  /** Canonical /yyyy/mm/id. */
  urlPath: string;
  issues: Issue[];
}

type Step =
  | { kind: 'idle' }
  | { kind: 'confirm'; target: PublishTarget }
  | { kind: 'issues'; target: PublishTarget }
  | { kind: 'working'; target: PublishTarget }
  | { kind: 'conflict'; target: PublishTarget; conflict: PublishConflict }
  | { kind: 'invalid'; target: PublishTarget; message: string }
  | { kind: 'error'; target: PublishTarget; message: string };

/** The site publish's button label and the sentence that explains it. */
export function siteTarget(config: PublicConfig | undefined) {
  const prod = config?.siteBranchIsProd ?? false;
  const branch = config?.branch ?? 'the site branch';
  return prod
    ? { label: 'Publish to jussiroine.com', title: 'Publish to jussiroine.com', explain: `Commits to ${branch}; the push deploys jussiroine.com.`, siteUrl: config?.prodSiteUrl ?? 'https://jussiroine.com' }
    : {
        label: `Commit to ${branch}`,
        title: `Commit to ${branch}`,
        explain: `Commits to ${branch}, which is not master: dev (blackhole-dev) is redeployed from ${branch}, and jussiroine.com follows when ${branch} is merged to master.`,
        siteUrl: config?.devSiteUrl ?? '',
      };
}

export function PublishActions({
  input,
  config,
  beforePublish,
  onPublished,
  onUseTheirs,
}: {
  input: PublishInput;
  config: PublicConfig | undefined;
  /** Save the draft first, so the server and the commit agree. */
  beforePublish(): Promise<void>;
  onPublished(result: PublishResult): void;
  onUseTheirs(current: { sha: string; text: string }): void;
}) {
  const [step, setStep] = useState<Step>({ kind: 'idle' });
  const site = siteTarget(config);
  const defaultMessage = `${input.isNew ? 'Note' : 'Update'}: ${input.title.trim() || fileName(input.path)}`;
  const [message, setMessage] = useState('');
  const msgId = useId();
  const busy = step.kind === 'working';

  async function run(target: PublishTarget, baseSha: string | null) {
    setStep({ kind: 'working', target });
    try {
      await beforePublish().catch(() => undefined); // the local copy is enough; the commit carries the text
      const result = await api.publish({
        draftId: input.draftId,
        target,
        path: input.path,
        baseSha,
        text: input.text,
        message: target === 'site' ? message.trim() || defaultMessage : undefined,
      });
      setStep({ kind: 'idle' });
      onPublished(result);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && isConflict(e.body)) setStep({ kind: 'conflict', target, conflict: e.body });
      else if (e instanceof ApiError && e.status === 422) setStep({ kind: 'invalid', target, message: e.message });
      else setStep({ kind: 'error', target, message: e instanceof Error ? e.message : String(e) });
    }
  }

  function start(target: PublishTarget) {
    if (input.issues.length) return setStep({ kind: 'issues', target });
    if (target === 'site') {
      setMessage(defaultMessage);
      return setStep({ kind: 'confirm', target });
    }
    void run('dev', input.baseSha);
  }

  const close = () => setStep({ kind: 'idle' });
  const working = (t: PublishTarget) => busy && step.target === t;

  return (
    <>
      <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => start('dev')} title="Commit to a preview branch and deploy blackhole-dev">
        {working('dev') ? 'Publishing…' : 'Publish to dev'}
      </button>
      <button type="button" className="btn" disabled={busy} onClick={() => start('site')}>
        {working('site') ? 'Publishing…' : site.label}
      </button>

      <Dialog
        open={step.kind === 'confirm' || (step.kind === 'working' && step.target === 'site')}
        onClose={() => !busy && close()}
        title={`${site.title}?`}
        footer={
          <>
            <button type="button" className="btn btn-ghost" onClick={close} disabled={busy}>
              Cancel
            </button>
            <button type="button" className="btn" disabled={busy} onClick={() => void run('site', input.baseSha)} autoFocus>
              {busy ? 'Publishing…' : site.label}
            </button>
          </>
        }
      >
        <p>{site.explain}</p>
        <dl className="kv">
          {input.isNew && (
            <>
              <dt>New file</dt>
              <dd>
                <code>{fileName(input.path)}</code>
              </dd>
            </>
          )}
          <dt>Path</dt>
          <dd>
            <code>{input.path}</code>
          </dd>
          <dt>URL</dt>
          <dd>
            <code>
              {site.siteUrl.replace(/^https?:\/\//, '')}
              {input.urlPath}
            </code>
          </dd>
          <dt>
            <label htmlFor={msgId}>Commit message</label>
          </dt>
          <dd>
            <input id={msgId} className="field" value={message} onChange={(e) => setMessage(e.target.value)} disabled={busy} />
          </dd>
        </dl>
        {input.isNew && <p className="fm-hint">The file name and URL are fixed from this publish on.</p>}
      </Dialog>

      <Dialog
        open={step.kind === 'issues' || step.kind === 'invalid'}
        onClose={close}
        title="Fix these before publishing"
        footer={
          <button type="button" className="btn" onClick={close}>
            Back to the note
          </button>
        }
      >
        {step.kind === 'invalid' && <p>The server refused the note: {step.message}</p>}
        {input.issues.length > 0 && (
          <ul className="issues">
            {input.issues.map((i) => (
              <li key={i.field + i.message}>
                {i.field && <code>{i.field === 'path' ? 'file name' : i.field}</code>} {i.message}
              </li>
            ))}
          </ul>
        )}
      </Dialog>

      <Dialog
        open={step.kind === 'error'}
        onClose={close}
        title="Publishing failed"
        footer={
          <>
            <button type="button" className="btn btn-ghost" onClick={close}>
              Close
            </button>
            {step.kind === 'error' && (
              <button type="button" className="btn" onClick={() => void run(step.target, input.baseSha)}>
                Try again
              </button>
            )}
          </>
        }
      >
        <p>{step.kind === 'error' ? step.message : ''}</p>
        <p className="fm-hint">Your changes are saved in the draft and on this device.</p>
      </Dialog>

      {step.kind === 'conflict' && (
        <ConflictDialog
          conflict={step.conflict}
          mine={input.text}
          branch={step.target === 'site' ? (config?.branch ?? 'the site branch') : `editor/${input.noteId}`}
          busy={false}
          onClose={close}
          onOverwrite={() => void run(step.target, step.conflict.current?.sha ?? null)}
          onUseTheirs={(current) => {
            close();
            onUseTheirs(current);
          }}
        />
      )}
    </>
  );
}

function isConflict(body: unknown): body is PublishConflict {
  return typeof body === 'object' && body !== null && (body as { error?: unknown }).error === 'conflict';
}

function ConflictDialog({
  conflict,
  mine,
  branch,
  busy,
  onClose,
  onOverwrite,
  onUseTheirs,
}: {
  conflict: PublishConflict;
  mine: string;
  branch: string;
  busy: boolean;
  onClose(): void;
  onOverwrite(): void;
  onUseTheirs(current: { sha: string; text: string }): void;
}) {
  const current = conflict.current;
  const diff = useMemo(() => (current ? lineDiff(current.text, mine) : []), [current, mine]);
  const parts = useMemo(() => hunks(diff), [diff]);
  const theirs = diff.filter((d) => d.kind === 'theirs').length;
  const yours = diff.filter((d) => d.kind === 'yours').length;

  return (
    <Dialog
      open
      onClose={onClose}
      title="The note changed since you started"
      className="conflict-dialog"
      footer={
        <>
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            Cancel
          </button>
          {current && (
            <button type="button" className="btn btn-ghost" onClick={() => onUseTheirs(current)}>
              Use theirs
            </button>
          )}
          <button type="button" className="btn" disabled={busy} onClick={onOverwrite}>
            Overwrite with mine
          </button>
        </>
      }
    >
      <p>
        {current
          ? `Someone committed a different version to ${branch}. ${theirs} ${theirs === 1 ? 'line' : 'lines'} only in theirs, ${yours} only in yours.`
          : `The file was deleted on ${branch}. Overwriting puts your version back.`}{' '}
        {conflict.message && <span className="muted">({conflict.message})</span>}
      </p>
      {current && (
        <>
          <p className="diff-legend">
            <span className="legend-theirs">Theirs ({branch})</span>
            <span className="legend-yours">Yours</span>
          </p>
          <div className="diff" role="region" aria-label="Differences" tabIndex={0}>
            {parts.length === 0 && <p className="muted">The texts are identical; overwriting changes nothing.</p>}
            {parts.map((h, i) => (
              <div key={i} className="diff-hunk">
                <div className="diff-at">Line {h.start}</div>
                {h.lines.map((l, j) => (
                  <div key={j} className={`diff-line diff-${l.kind}`}>
                    <span className="diff-sign" aria-label={l.kind === 'same' ? undefined : l.kind}>
                      {l.kind === 'theirs' ? '−' : l.kind === 'yours' ? '+' : ' '}
                    </span>
                    {l.text || ' '}
                  </div>
                ))}
              </div>
            ))}
          </div>
        </>
      )}
    </Dialog>
  );
}
