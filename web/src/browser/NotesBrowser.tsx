import { useDeferredValue, useMemo, useState } from 'react';
import type { NoteSummary, NotesIndexResponse, TopicInfo } from '@shared/types';
import { linkTo, notePath } from '../route';
import { DraftsSection, useDrafts } from './DraftsSection';
import { fmtDate } from './format';

type SortKey = 'newest' | 'oldest' | 'title' | 'longest';
const SORTS: { key: SortKey; label: string }[] = [
  { key: 'newest', label: 'Newest first' },
  { key: 'oldest', label: 'Oldest first' },
  { key: 'title', label: 'Title A–Z' },
  { key: 'longest', label: 'Longest first' },
];

const COMPARE: Record<SortKey, (a: NoteSummary, b: NoteSummary) => number> = {
  newest: (a, b) => b.date.localeCompare(a.date) || a.title.localeCompare(b.title),
  oldest: (a, b) => a.date.localeCompare(b.date) || a.title.localeCompare(b.title),
  title: (a, b) => a.title.localeCompare(b.title, 'en'),
  longest: (a, b) => b.words - a.words,
};

/** Filter state lives in the query string, so it survives opening a note and coming back. */
function useQueryState(key: string, fallback: string): [string, (v: string) => void] {
  const [value, setValue] = useState(() => new URLSearchParams(location.search).get(key) ?? fallback);
  const set = (v: string) => {
    setValue(v);
    const params = new URLSearchParams(location.search);
    if (v === fallback) params.delete(key);
    else params.set(key, v);
    const qs = params.toString();
    history.replaceState(null, '', `${location.pathname}${qs ? `?${qs}` : ''}`);
  };
  return [value, set];
}

export function NotesBrowser({
  index,
  topics,
  onRefresh,
}: {
  index: NotesIndexResponse;
  topics: TopicInfo[];
  onRefresh: () => void;
}) {
  const [query, setQuery] = useQueryState('q', '');
  const [topic, setTopic] = useQueryState('topic', '');
  const [year, setYear] = useQueryState('year', '');
  const [sort, setSort] = useQueryState('sort', 'newest');
  const deferredQuery = useDeferredValue(query);

  const labels = useMemo(() => new Map(topics.map((t) => [t.slug, t.label])), [topics]);
  const years = useMemo(
    () => [...new Set(index.notes.map((n) => n.date.slice(0, 4)).filter(Boolean))].sort().reverse(),
    [index.notes],
  );
  const topicCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const n of index.notes) for (const t of n.tags) counts.set(t, (counts.get(t) ?? 0) + 1);
    return counts;
  }, [index.notes]);

  const visible = useMemo(() => {
    const words = deferredQuery.toLowerCase().split(/\s+/).filter(Boolean);
    const compare = COMPARE[sort as SortKey] ?? COMPARE.newest;
    return index.notes
      .filter((n) => !topic || n.tags.includes(topic))
      .filter((n) => !year || n.date.startsWith(year))
      .filter((n) => {
        if (!words.length) return true;
        const hay = `${n.title} ${n.line} ${n.id}`.toLowerCase();
        return words.every((w) => hay.includes(w));
      })
      .sort(compare);
  }, [index.notes, deferredQuery, topic, year, sort]);

  const drafts = index.notes.filter((n) => n.draft).length;
  const editing = useDrafts();
  const edited = useMemo(() => new Set((editing.drafts ?? []).filter((d) => !d.isNew).map((d) => d.path)), [editing.drafts]);

  return (
    <section aria-labelledby="notes-h" className="browser">
      <div className="browser-head">
        <h1 id="notes-h">Notes</h1>
        <span className="muted">
          {visible.length === index.notes.length ? `${index.notes.length} notes` : `${visible.length} of ${index.notes.length}`}
          {drafts > 0 && ` · ${drafts} drafts`} · <code title={index.headSha}>{index.headSha.slice(0, 7)}</code>
        </span>
        <span className="browser-actions">
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => {
              onRefresh();
              editing.reload();
            }}
          >
            Refresh
          </button>
          <a className="btn" href="/new" onClick={linkTo('/new')}>
            New note
          </a>
        </span>
      </div>

      <DraftsSection
        index={index}
        drafts={editing.drafts}
        error={editing.error}
        onDeleted={(id) => editing.setDrafts((cur) => cur?.filter((d) => d.id !== id))}
      />

      <div className="filters">
        <input
          type="search"
          className="field search"
          placeholder="Search titles and summaries"
          aria-label="Search notes"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          autoFocus
        />
        <select className="field" aria-label="Year" value={year} onChange={(e) => setYear(e.target.value)}>
          <option value="">All years</option>
          {years.map((y) => (
            <option key={y} value={y}>
              {y}
            </option>
          ))}
        </select>
        <select className="field" aria-label="Sort" value={sort} onChange={(e) => setSort(e.target.value)}>
          {SORTS.map((s) => (
            <option key={s.key} value={s.key}>
              {s.label}
            </option>
          ))}
        </select>
      </div>

      <div className="pills" role="group" aria-label="Topic">
        <button type="button" className="pill" aria-pressed={!topic} onClick={() => setTopic('')}>
          All
        </button>
        {topics.map((t) => (
          <button
            key={t.slug}
            type="button"
            className="pill"
            aria-pressed={topic === t.slug}
            onClick={() => setTopic(topic === t.slug ? '' : t.slug)}
          >
            {t.label} <span className="pill-count">{topicCounts.get(t.slug) ?? 0}</span>
          </button>
        ))}
      </div>

      {visible.length === 0 ? (
        <p className="muted">No notes match.</p>
      ) : (
        <ul className="notes" role="list">
          {visible.map((n) => (
            <li key={n.path}>
              <a className="note-row" href={notePath(n.id)} onClick={linkTo(notePath(n.id))}>
                <span className="note-title">
                  {n.title}
                  {n.draft && <span className="badge">Draft</span>}
                  {edited.has(n.path) && <span className="badge badge-edit">Edited</span>}
                  {n.issues.length > 0 && (
                    <span className="badge badge-warn" title={n.issues.join('\n')}>
                      {n.issues.length} issue{n.issues.length > 1 ? 's' : ''}
                    </span>
                  )}
                </span>
                {n.line && <span className="note-line">{n.line}</span>}
                <span className="note-meta">
                  <time dateTime={n.date}>{fmtDate(n.date)}</time>
                  {n.tags.map((t) => (
                    <span key={t}>{labels.get(t) ?? t}</span>
                  ))}
                  <span>{n.minutes} min</span>
                  <span>.{n.ext}</span>
                </span>
              </a>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
