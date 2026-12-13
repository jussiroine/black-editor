import { useCallback, useEffect, useRef, useState } from 'react';
import type { CommentRef, CommentStatus, ModerationComment } from '@shared/comments';
import { api } from '../api';
import { Dialog } from '../Dialog';
import { ErrorPanel } from '../ErrorPanel';
import { CommentItem } from './CommentItem';

const EMPTY: Record<CommentStatus, string> = {
  pending: 'Nothing waiting for approval.',
  spam: 'No likely spam.',
  approved: 'No approved comments yet.',
  rejected: 'No rejected comments.',
};

const BULK: { status: CommentStatus; label: string }[] = [
  { status: 'approved', label: 'Approve selected' },
  { status: 'rejected', label: 'Reject selected' },
  { status: 'spam', label: 'Spam selected' },
];

/** The keyboard hint under the list; a key is left out on the tab where it does nothing. */
const KEYS: { key: string; label: string; skip?: CommentStatus[] }[] = [
  { key: 'j k', label: 'move' },
  { key: 'a', label: 'approve', skip: ['approved'] },
  { key: 'r', label: 'reject', skip: ['rejected'] },
  { key: 's', label: 'spam', skip: ['spam'] },
  { key: 'x', label: 'select' },
  { key: 'Enter', label: 'reply', skip: ['spam', 'rejected'] },
];

const keyOf = (c: CommentRef) => `${c.noteId}/${c.id}`;
const refOf = (c: ModerationComment): CommentRef => ({ noteId: c.noteId, id: c.id });

type Confirm =
  | { kind: 'delete'; item: ModerationComment }
  | { kind: 'delete-reply'; item: ModerationComment; reply: ModerationComment }
  | { kind: 'ip' | 'email'; item: ModerationComment };

/** Typing in a field, or a dialog is open: leave the keys alone. */
function keysBusy(e: KeyboardEvent): boolean {
  if (e.ctrlKey || e.metaKey || e.altKey) return true;
  const t = e.target as HTMLElement | null;
  if (t?.closest('textarea, select, [contenteditable="true"], input:not([type="checkbox"])')) return true;
  return document.querySelector('dialog[open]') !== null;
}

export function CommentList({
  status,
  onChanged,
  onError,
}: {
  status: CommentStatus;
  onChanged(): void;
  onError(e: unknown): void;
}) {
  const [items, setItems] = useState<ModerationComment[]>();
  const [next, setNext] = useState<string>();
  const [loadError, setLoadError] = useState<unknown>();
  const [loadingMore, setLoadingMore] = useState(false);
  const [actionError, setActionError] = useState<unknown>();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [focus, setFocus] = useState(0);
  const [replying, setReplying] = useState<string>();
  const [confirm, setConfirm] = useState<Confirm>();
  const refs = useRef(new Map<string, HTMLElement>());
  const focusByKey = useRef(false);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const load = useCallback(
    (cursor?: string) => {
      if (cursor) setLoadingMore(true);
      api.comments(status, cursor).then(
        (list) => {
          setItems((cur) => (cursor && cur ? [...cur, ...list.items.filter((i) => !cur.some((c) => keyOf(c) === keyOf(i)))] : list.items));
          setNext(list.next);
          setLoadError(undefined);
          setLoadingMore(false);
        },
        (e: unknown) => {
          onErrorRef.current(e);
          setLoadError(e);
          setLoadingMore(false);
        },
      );
    },
    [status],
  );

  useEffect(() => load(), [load]);

  const count = items?.length ?? 0;
  useEffect(() => {
    if (focus > 0 && focus >= count) setFocus(Math.max(0, count - 1));
  }, [count, focus]);

  /** Optimistic removal; a failed request puts the items back where they were. */
  async function removeWhile(targets: ModerationComment[], run: () => Promise<unknown>): Promise<boolean> {
    const keys = new Set(targets.map(keyOf));
    const positions = new Map(targets.map((t) => [keyOf(t), items?.findIndex((i) => keyOf(i) === keyOf(t)) ?? 0]));
    setItems((cur) => cur?.filter((i) => !keys.has(keyOf(i))));
    setSelected((cur) => new Set([...cur].filter((k) => !keys.has(k))));
    try {
      await run();
      setActionError(undefined);
      onChanged();
      return true;
    } catch (e) {
      setItems((cur) => {
        const out = [...(cur ?? [])];
        for (const t of [...targets].sort((a, b) => positions.get(keyOf(a))! - positions.get(keyOf(b))!)) {
          if (out.some((i) => keyOf(i) === keyOf(t))) continue;
          out.splice(Math.min(Math.max(0, positions.get(keyOf(t))!), out.length), 0, t);
        }
        return out;
      });
      setActionError(e);
      return false;
    }
  }

  const replace = (key: string, f: (c: ModerationComment) => ModerationComment) =>
    setItems((cur) => cur?.map((i) => (keyOf(i) === key ? f(i) : i)));

  function setStatus(item: ModerationComment, to: CommentStatus) {
    if (item.status === to) return;
    if (to !== status) {
      void removeWhile([item], () => api.setCommentStatus(refOf(item), to));
      return;
    }
    // Back to this tab's status (an item kept in place after a reply): update it where it is.
    api.setCommentStatus(refOf(item), to).then(
      (updated) => {
        replace(keyOf(item), (c) => ({ ...c, status: updated.status }));
        onChanged();
      },
      setActionError,
    );
  }

  function bulk(to: CommentStatus) {
    const targets = (items ?? []).filter((i) => selected.has(keyOf(i)) && i.status !== to);
    if (!targets.length) return;
    void removeWhile(targets, () => api.bulkCommentStatus(targets.map(refOf), to));
  }

  async function reply(item: ModerationComment, body: string): Promise<void> {
    const r = await api.replyToComment(refOf(item), body);
    // Kept in place (even in the Inbox, where it is now approved) so the reply can be seen.
    replace(keyOf(item), (c) => ({ ...c, status: c.status === 'pending' ? 'approved' : c.status, replies: [...(c.replies ?? []), r] }));
    setReplying(undefined);
    setActionError(undefined);
    onChanged();
  }

  function runConfirm(c: Confirm) {
    setConfirm(undefined);
    if (c.kind === 'delete') {
      void removeWhile([c.item], () => api.deleteComment(refOf(c.item)));
    } else if (c.kind === 'delete-reply') {
      const key = keyOf(c.item);
      replace(key, (p) => ({ ...p, replies: p.replies?.filter((r) => r.id !== c.reply.id) }));
      api.deleteComment(refOf(c.reply)).then(
        () => setActionError(undefined),
        (e: unknown) => {
          replace(key, (p) => (p.replies?.some((r) => r.id === c.reply.id) ? p : { ...p, replies: [...(p.replies ?? []), c.reply].sort((a, b) => a.id.localeCompare(b.id)) }));
          setActionError(e);
        },
      );
    } else {
      // Blocking marks the comment spam.
      const run = () => api.blockFrom(c.kind as 'ip' | 'email', refOf(c.item));
      if (status !== 'spam') void removeWhile([c.item], run);
      else {
        run().then(
          () => {
            if (c.kind === 'ip') replace(keyOf(c.item), (p) => ({ ...p, senderBlocked: true }));
            setActionError(undefined);
            onChanged();
          },
          setActionError,
        );
      }
    }
  }

  // Keyboard: j/k move, a/r/s act, x selects, Enter opens the reply box.
  const focused = items?.[focus];
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (keysBusy(e) || !items?.length) return;
      const item = items[Math.min(focus, items.length - 1)];
      if (!item) return;
      const move = (to: number) => {
        focusByKey.current = true;
        setFocus(Math.max(0, Math.min(items.length - 1, to)));
      };
      switch (e.key) {
        case 'j':
          move(focus + 1);
          break;
        case 'k':
          move(focus - 1);
          break;
        case 'a':
          setStatus(item, 'approved');
          break;
        case 'r':
          setStatus(item, 'rejected');
          break;
        case 's':
          setStatus(item, 'spam');
          break;
        case 'x':
          setSelected((cur) => {
            const n = new Set(cur);
            if (n.has(keyOf(item))) n.delete(keyOf(item));
            else n.add(keyOf(item));
            return n;
          });
          break;
        case 'Enter':
          if ((e.target as HTMLElement | null)?.closest('button, a')) return;
          if (item.status !== 'pending' && item.status !== 'approved') return;
          setReplying(keyOf(item));
          break;
        default:
          return;
      }
      e.preventDefault();
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  });

  useEffect(() => {
    if (!focusByKey.current || !focused) return;
    focusByKey.current = false;
    const el = refs.current.get(keyOf(focused));
    el?.focus({ preventScroll: true });
    el?.scrollIntoView({ block: 'nearest' });
  }, [focused]);

  if (loadError && !items) {
    return <ErrorPanel error={loadError} onRetry={() => load()} />;
  }
  if (!items) return <p className="muted c-loading">Loading comments…</p>;

  const allSelected = items.length > 0 && items.every((i) => selected.has(keyOf(i)));
  const someSelected = items.some((i) => selected.has(keyOf(i)));
  const nSelected = items.filter((i) => selected.has(keyOf(i))).length;

  return (
    <div className="c-list-wrap">
      {actionError !== undefined && <ErrorPanel error={actionError} />}

      {items.length === 0 ? (
        <p className="muted c-empty">{EMPTY[status]}</p>
      ) : (
        <>
          <div className="c-bulk">
            <label className="c-check-all">
              <input
                type="checkbox"
                checked={allSelected}
                ref={(el) => {
                  if (el) el.indeterminate = someSelected && !allSelected;
                }}
                onChange={() => setSelected(allSelected ? new Set() : new Set(items.map(keyOf)))}
              />
              <span>{nSelected ? `${nSelected} selected` : 'Select all'}</span>
            </label>
            <span className="c-bulk-actions">
              {BULK.filter((b) => b.status !== status).map((b) => (
                <button key={b.status} type="button" className="btn btn-ghost btn-small" disabled={!nSelected} onClick={() => bulk(b.status)}>
                  {b.label}
                </button>
              ))}
            </span>
          </div>

          <ul className="c-list" role="list">
            {items.map((item, i) => {
              const key = keyOf(item);
              return (
                <li key={key}>
                  <CommentItem
                    ref={(el) => {
                      if (el) refs.current.set(key, el);
                      else refs.current.delete(key);
                    }}
                    item={item}
                    listStatus={status}
                    focused={i === focus}
                    selected={selected.has(key)}
                    replying={replying === key}
                    onFocus={() => setFocus(i)}
                    onSelect={(on) =>
                      setSelected((cur) => {
                        const n = new Set(cur);
                        if (on) n.add(key);
                        else n.delete(key);
                        return n;
                      })
                    }
                    onStatus={(to) => setStatus(item, to)}
                    onReplyOpen={(open) => setReplying(open ? key : undefined)}
                    onReply={(body) => reply(item, body)}
                    onDelete={() => setConfirm({ kind: 'delete', item })}
                    onDeleteReply={(r) => setConfirm({ kind: 'delete-reply', item, reply: r })}
                    onBlock={(kind) => setConfirm({ kind, item })}
                  />
                </li>
              );
            })}
          </ul>

          <p className="c-keys muted" aria-hidden="true">
            {KEYS.filter((k) => !k.skip?.includes(status)).map((k, i) => (
              <span key={k.key}>
                {i > 0 && ' · '}
                <kbd>{k.key}</kbd> {k.label}
              </span>
            ))}
          </p>

          {next && (
            <button type="button" className="btn btn-ghost c-more" disabled={loadingMore} onClick={() => load(next)}>
              {loadingMore ? 'Loading…' : 'Load more'}
            </button>
          )}
          {loadError !== undefined && items.length > 0 && <ErrorPanel error={loadError} onRetry={() => load(next)} />}
        </>
      )}

      <ConfirmDialog confirm={confirm} onCancel={() => setConfirm(undefined)} onConfirm={runConfirm} />
    </div>
  );
}

function ConfirmDialog({ confirm, onCancel, onConfirm }: { confirm?: Confirm; onCancel(): void; onConfirm(c: Confirm): void }) {
  const c = confirm;
  const name = c?.item.name ?? '';
  const copy: Record<Confirm['kind'], { title: string; body: string; action: string }> = {
    delete: {
      title: 'Delete this comment?',
      body: `The comment by ${name}${c?.item.replies?.length ? ' and your replies to it are' : ' is'} removed for good. This can't be undone.`,
      action: 'Delete comment',
    },
    'delete-reply': {
      title: 'Delete your reply?',
      body: `Your reply to ${name} is removed from the site. This can't be undone.`,
      action: 'Delete reply',
    },
    ip: {
      title: 'Block this sender?',
      body: `New comments from the same address as ${name} are dropped without telling them. This comment moves to Likely spam. Only a one-way hash of the address is kept, never the address itself.`,
      action: 'Block sender',
    },
    email: {
      title: `Block ${c?.item.email || 'this email'}?`,
      body: `New comments that give this email address are dropped without telling the sender. This comment moves to Likely spam.`,
      action: 'Block email',
    },
  };
  const text = c ? copy[c.kind] : undefined;
  return (
    <Dialog
      open={confirm !== undefined}
      onClose={onCancel}
      title={text?.title ?? ''}
      footer={
        <>
          <button type="button" className="btn btn-ghost" onClick={onCancel}>
            Cancel
          </button>
          <button type="button" className="btn btn-danger" onClick={() => confirm && onConfirm(confirm)} autoFocus>
            {text?.action}
          </button>
        </>
      }
    >
      <p>{text?.body}</p>
    </Dialog>
  );
}
