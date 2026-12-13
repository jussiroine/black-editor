import { useEffect, useId, useRef, useState } from 'react';
import type { BlockEntry, BlockKind } from '@shared/comments';
import { api } from '../api';
import { ErrorPanel } from '../ErrorPanel';
import { ConfirmButton } from '../note/fields';
import { shortDate } from './format';

const KIND_LABEL: Record<BlockKind, string> = { ip: 'Sender', email: 'Email', word: 'Word' };

export function BlocksTab({ onError }: { onError(e: unknown): void }) {
  const id = useId();
  const [blocks, setBlocks] = useState<BlockEntry[]>();
  const [loadError, setLoadError] = useState<unknown>();
  const [actionError, setActionError] = useState<unknown>();
  const [word, setWord] = useState('');
  const [adding, setAdding] = useState(false);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const load = () =>
    api.blocks().then(
      (list) => {
        setBlocks(list);
        setLoadError(undefined);
      },
      (e: unknown) => {
        onErrorRef.current(e);
        setLoadError(e);
      },
    );
  useEffect(() => {
    void load();
  }, []);

  async function add() {
    const value = word.trim();
    if (value.length < 2 || adding) return;
    setAdding(true);
    try {
      const entry = await api.blockWord(value);
      setBlocks((cur) => [entry, ...(cur ?? []).filter((b) => b.key !== entry.key)]);
      setWord('');
      setActionError(undefined);
    } catch (e) {
      setActionError(e);
    } finally {
      setAdding(false);
    }
  }

  async function remove(b: BlockEntry) {
    const at = blocks?.indexOf(b) ?? 0;
    setBlocks((cur) => cur?.filter((x) => x.key !== b.key));
    try {
      await api.unblock(b.key);
      setActionError(undefined);
    } catch (e) {
      setBlocks((cur) => {
        const out = [...(cur ?? [])];
        out.splice(Math.min(at, out.length), 0, b);
        return out;
      });
      setActionError(e);
    }
  }

  if (loadError && !blocks) return <ErrorPanel error={loadError} onRetry={() => void load()} />;
  if (!blocks) return <p className="muted c-loading">Loading…</p>;

  return (
    <div className="c-blocks">
      <form
        className="c-add-word"
        onSubmit={(e) => {
          e.preventDefault();
          void add();
        }}
      >
        <label htmlFor={id} className="visually-hidden">
          Blocked word or phrase
        </label>
        <input
          id={id}
          type="text"
          className="field"
          placeholder="Word or phrase"
          maxLength={100}
          value={word}
          onChange={(e) => setWord(e.target.value)}
        />
        <button type="submit" className="btn" disabled={word.trim().length < 2 || adding}>
          Add blocked word
        </button>
      </form>
      <p className="fm-hint c-blocks-hint">
        Comments from a blocked sender or email address are dropped without telling them. A blocked word or phrase sends a
        comment to Likely spam.
      </p>

      {actionError !== undefined && <ErrorPanel error={actionError} />}

      {blocks.length === 0 ? (
        <p className="muted c-empty">Nothing is blocked.</p>
      ) : (
        <ul className="c-block-list" role="list">
          {blocks.map((b) => (
            <li key={b.key} className="c-block-row">
              <span className="badge">{KIND_LABEL[b.kind]}</span>
              <span className="c-block-label">{b.label}</span>
              <span className="c-block-date muted">{shortDate(b.createdAt)}</span>
              <ConfirmButton confirmLabel="Remove block?" onConfirm={() => void remove(b)}>
                Remove
              </ConfirmButton>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
