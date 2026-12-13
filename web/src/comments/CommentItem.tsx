import { useId, useState, type Ref } from 'react';
import { LIMITS, SPAM_REASONS, type CommentStatus, type ModerationComment } from '@shared/comments';
import { fullTime, relTime } from './format';

/** Comments link to the note on the live site. */
const SITE = 'https://jussiroine.com';

const STATUS_LABEL: Record<CommentStatus, string> = { pending: 'Waiting', approved: 'Approved', rejected: 'Rejected', spam: 'Spam' };

function When({ iso }: { iso: string }) {
  return (
    <time dateTime={iso} title={fullTime(iso)}>
      {relTime(iso)}
    </time>
  );
}

export function CommentItem({
  ref,
  item,
  listStatus,
  focused,
  selected,
  replying,
  onFocus,
  onSelect,
  onStatus,
  onReplyOpen,
  onReply,
  onDelete,
  onDeleteReply,
  onBlock,
}: {
  ref?: Ref<HTMLElement>;
  item: ModerationComment;
  /** The tab the item is listed in; a differing status (approved by a reply) is shown as a badge. */
  listStatus: CommentStatus;
  focused: boolean;
  selected: boolean;
  replying: boolean;
  onFocus(): void;
  onSelect(on: boolean): void;
  onStatus(to: CommentStatus): void;
  onReplyOpen(open: boolean): void;
  onReply(body: string): Promise<void>;
  onDelete(): void;
  onDeleteReply(reply: ModerationComment): void;
  onBlock(kind: 'ip' | 'email'): void;
}) {
  const id = useId();
  const s = item.status;
  const canReply = s === 'pending' || s === 'approved';

  return (
    <article
      ref={ref}
      tabIndex={-1}
      className={`c-item${focused ? ' is-focused' : ''}${selected ? ' is-selected' : ''}`}
      aria-labelledby={`${id}-name`}
      onFocus={onFocus}
    >
      <input
        type="checkbox"
        className="c-check"
        checked={selected}
        onChange={(e) => onSelect(e.target.checked)}
        aria-label={`Select the comment by ${item.name}`}
      />
      <div className="c-main">
        <header className="c-head">
          <span className="c-name" id={`${id}-name`}>
            {item.name}
          </span>
          {item.senderBlocked && <span className="badge badge-warn">Blocked sender</span>}
          {s !== listStatus && <span className="badge">{STATUS_LABEL[s]}</span>}
        </header>
        <div className="c-meta">
          <span>
            on{' '}
            <a href={`${SITE}${item.notePath}`} target="_blank" rel="noopener noreferrer">
              {item.noteTitle || item.noteId}
            </a>
          </span>
          <When iso={item.createdAt} />
          {item.email && <a href={`mailto:${item.email}`}>{item.email}</a>}
        </div>
        {item.spamReasons.length > 0 && (
          <ul className="c-reasons" aria-label="Spam signals">
            {item.spamReasons.map((r) => (
              <li key={r} className="c-reason">
                {SPAM_REASONS[r]}
              </li>
            ))}
          </ul>
        )}
        <p className="c-body">{item.body}</p>

        {item.replies && item.replies.length > 0 && (
          <ul className="c-replies" aria-label="Your replies">
            {item.replies.map((r) => (
              <li key={r.id} className="c-reply">
                <div className="c-head">
                  <span className="c-name">{r.name}</span>
                  <span className="badge">You</span>
                  <span className="c-meta">
                    <When iso={r.createdAt} />
                  </span>
                  <button type="button" className="c-link" onClick={() => onDeleteReply(r)}>
                    Delete
                  </button>
                </div>
                <p className="c-body">{r.body}</p>
              </li>
            ))}
          </ul>
        )}

        {replying && <ReplyForm pending={s === 'pending'} name={item.name} onCancel={() => onReplyOpen(false)} onSubmit={onReply} />}

        <div className="c-actions">
          <span className="c-actions-main">
            {s !== 'approved' && (
              <button type="button" className="btn btn-small" onClick={() => onStatus('approved')}>
                Approve
              </button>
            )}
            {canReply && !replying && (
              <button type="button" className="btn btn-ghost btn-small" onClick={() => onReplyOpen(true)}>
                Reply
              </button>
            )}
            {s !== 'rejected' && (
              <button type="button" className="btn btn-ghost btn-small" onClick={() => onStatus('rejected')}>
                Reject
              </button>
            )}
            {s !== 'spam' && (
              <button type="button" className="btn btn-ghost btn-small" onClick={() => onStatus('spam')}>
                Spam
              </button>
            )}
          </span>
          <span className="c-actions-side">
            {!item.senderBlocked && (
              <button type="button" className="c-link" onClick={() => onBlock('ip')}>
                Block sender
              </button>
            )}
            {item.email && (
              <button type="button" className="c-link" onClick={() => onBlock('email')}>
                Block email
              </button>
            )}
            <button type="button" className="c-link" onClick={onDelete}>
              Delete
            </button>
          </span>
        </div>
      </div>
    </article>
  );
}

function ReplyForm({
  pending,
  name,
  onCancel,
  onSubmit,
}: {
  pending: boolean;
  name: string;
  onCancel(): void;
  onSubmit(body: string): Promise<void>;
}) {
  const id = useId();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const length = text.trim().length;
  const over = length > LIMITS.replyMax;

  async function submit() {
    if (!length || over || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await onSubmit(text);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  return (
    <form
      className="c-reply-form"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <label htmlFor={id} className="visually-hidden">
        Reply to {name}
      </label>
      <textarea
        id={id}
        className="field"
        rows={4}
        value={text}
        placeholder={`Reply to ${name}`}
        autoFocus
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') onCancel();
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            void submit();
          }
        }}
      />
      {error && (
        <p className="fm-error" role="alert">
          {error}
        </p>
      )}
      <div className="c-reply-bar">
        <span className={`c-count${over ? ' count-over' : ''}`}>
          {length} / {LIMITS.replyMax}
        </span>
        {pending && <span className="muted c-hint">Replying also approves the comment.</span>}
        <span className="c-reply-buttons">
          <button type="button" className="btn btn-ghost btn-small" onClick={onCancel}>
            Cancel
          </button>
          <button type="submit" className="btn btn-small" disabled={!length || over || busy}>
            {busy ? 'Posting…' : pending ? 'Approve and reply' : 'Post reply'}
          </button>
        </span>
      </div>
    </form>
  );
}
