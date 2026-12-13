import { useState } from 'react';
import { ERR_COMMENTS_NOT_CONFIGURED } from '@shared/api';
import type { CommentStatus, ModerationCounts } from '@shared/comments';
import { ApiError } from '../api';
import { BlocksTab } from './BlocksTab';
import { CommentList } from './CommentList';
import './comments.css';

type Tab = 'inbox' | 'spam' | 'approved' | 'rejected' | 'blocked';
const TABS: { key: Tab; label: string; status?: CommentStatus }[] = [
  { key: 'inbox', label: 'Inbox', status: 'pending' },
  { key: 'spam', label: 'Likely spam', status: 'spam' },
  { key: 'approved', label: 'Approved', status: 'approved' },
  { key: 'rejected', label: 'Rejected', status: 'rejected' },
  { key: 'blocked', label: 'Blocked' },
];

export const isNotConfigured = (e: unknown) => e instanceof ApiError && e.code === ERR_COMMENTS_NOT_CONFIGURED;

function readTab(): Tab {
  const t = new URLSearchParams(location.search).get('tab');
  return TABS.some((x) => x.key === t) ? (t as Tab) : 'inbox';
}

/** /comments: the moderation queue. The ntfy push links straight here. */
export function CommentsPage({ counts, onChanged }: { counts: ModerationCounts | undefined; onChanged(): void }) {
  const [tab, setTabState] = useState<Tab>(readTab);
  const [notConfigured, setNotConfigured] = useState(false);
  const [reload, setReload] = useState(0);

  const setTab = (t: Tab) => {
    setTabState(t);
    history.replaceState(null, '', t === 'inbox' ? location.pathname : `${location.pathname}?tab=${t}`);
  };
  const onError = (e: unknown) => {
    if (isNotConfigured(e)) setNotConfigured(true);
  };
  const current = TABS.find((t) => t.key === tab)!;

  return (
    <section aria-labelledby="comments-h" className="comments">
      <div className="browser-head">
        <h1 id="comments-h">Comments</h1>
        {counts && <span className="muted">{counts.pending === 0 ? 'Nothing waiting' : `${counts.pending} waiting`}</span>}
        {!notConfigured && (
          <span className="browser-actions">
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => {
                setReload((n) => n + 1);
                onChanged();
              }}
            >
              Refresh
            </button>
          </span>
        )}
      </div>

      {notConfigured ? (
        <div className="panel">
          <h2>Comments aren't set up yet</h2>
          <p>
            When the comments service and its tables exist, and <code>COMMENTS_TABLES_URL</code> is set for the editor,
            comments from jussiroine.com show up here for approval.
          </p>
        </div>
      ) : (
        <>
          <div className="c-tabs" role="tablist" aria-label="Comment lists">
            {TABS.map((t) => {
              const n = t.key === 'inbox' ? counts?.pending : t.key === 'spam' ? counts?.spam : undefined;
              return (
                <button
                  key={t.key}
                  id={`ctab-${t.key}`}
                  type="button"
                  role="tab"
                  className="c-tab"
                  aria-selected={tab === t.key}
                  aria-controls="ctab-panel"
                  onClick={() => setTab(t.key)}
                >
                  {t.label}
                  {n !== undefined && n > 0 && <span className="c-tab-count">{n}</span>}
                </button>
              );
            })}
          </div>
          <div id="ctab-panel" role="tabpanel" aria-labelledby={`ctab-${tab}`}>
            {current.status ? (
              <CommentList key={`${tab}:${reload}`} status={current.status} onChanged={onChanged} onError={onError} />
            ) : (
              <BlocksTab key={`blocks:${reload}`} onError={onError} />
            )}
          </div>
        </>
      )}
    </section>
  );
}
