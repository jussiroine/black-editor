import { memo, useId, useRef, useState } from 'react';
import type { NoteExt, NoteSummary, TopicInfo } from '@shared/types';
import { IMAGE_TYPES } from '@shared/api';
import type { FrontMatterValue } from '@shared/frontmatter';
import { ConfirmButton, Field, Switch, TextInput } from './fields';
import { isoDay, SUMMARY_MAX, todayUtc, type Issue } from './model';

const KNOWN = new Set([
  'title', 'date', 'updated', 'summary', 'tags', 'description', 'image', 'draft', 'slug',
  'freshness', 'reviewed', 'freshnessNote', 'supersededBy', 'inShort',
]);

/** The site's freshness values (src/content.schema.ts) and how the note page labels them. */
const FRESHNESS = [
  { value: 'current', label: 'Current', hint: 'Shows “Reviewed <month>” in the meta line.' },
  { value: 'partly-outdated', label: 'Partly outdated', hint: 'Shows “Partly outdated:” and the note below under the summary.' },
  { value: 'historical', label: 'Historical', hint: 'Shows “Historical:” and the note below; kept for reference.' },
  { value: 'superseded', label: 'Superseded', hint: 'Links to the newer note and drops this one from related notes.' },
] as const;

export interface FrontMatterPanelProps {
  data: Record<string, unknown>;
  yaml: string;
  /** YAML parse error: the form is read-only until it is fixed in the YAML tab. */
  yamlError?: string;
  issues: Issue[];
  topics: TopicInfo[];
  isNew: boolean;
  /** File name stem and extension (new notes). */
  stem: string;
  ext: NoteExt;
  /** Canonical path /yyyy/mm/id for the current values, and the one the note is live at now. */
  urlPath: string;
  liveUrlPath?: string;
  siteUrl: string;
  /** The sentence the site shows when summary is empty. */
  summaryFallback: string;
  /** Every published note, for “Superseded by”. */
  notes: NoteSummary[];
  /** This note's id, left out of “Superseded by”. */
  noteId: string;
  onField(key: string, value: FrontMatterValue): void;
  onYaml(yaml: string): void;
  onName(stem: string, ext: NoteExt): void;
  onPickImage(): void;
  onUploadImage(file: File): Promise<void>;
  onDiscard?: () => void;
  discardLabel?: string;
}

const str = (v: unknown) => (typeof v === 'string' ? v : v == null ? '' : String(v));

export const FrontMatterPanel = memo(function FrontMatterPanel(p: FrontMatterPanelProps) {
  const [tab, setTab] = useState<'form' | 'yaml'>('form');
  const uid = useId();
  const tabs = [
    { key: 'form' as const, label: 'Details' },
    { key: 'yaml' as const, label: 'YAML' },
  ];
  const errorCount = p.issues.length + (p.yamlError ? 1 : 0);

  return (
    <section className="fm" aria-label="Front matter">
      <div className="fm-tabs" role="tablist" aria-label="Front matter view">
        {tabs.map((t) => (
          <button
            key={t.key}
            id={`${uid}-tab-${t.key}`}
            type="button"
            role="tab"
            aria-selected={tab === t.key}
            aria-controls={`${uid}-panel-${t.key}`}
            tabIndex={tab === t.key ? 0 : -1}
            className="fm-tab"
            onClick={() => setTab(t.key)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
                const next = tab === 'form' ? 'yaml' : 'form';
                setTab(next);
                document.getElementById(`${uid}-tab-${next}`)?.focus();
              }
            }}
          >
            {t.label}
            {t.key === 'yaml' && p.yamlError && <span className="dot-warn" aria-label="has errors" />}
          </button>
        ))}
        {errorCount > 0 && (
          <span className="fm-tabs-note" title={[p.yamlError, ...p.issues.map((i) => i.message)].filter(Boolean).join('\n')}>
            {errorCount} {errorCount === 1 ? 'problem' : 'problems'}
          </span>
        )}
      </div>

      <div id={`${uid}-panel-${tab}`} role="tabpanel" aria-labelledby={`${uid}-tab-${tab}`} className="fm-panel">
        {tab === 'form' ? <Form {...p} /> : <YamlTab yaml={p.yaml} error={p.yamlError} issues={p.issues} onYaml={p.onYaml} />}
      </div>
    </section>
  );
});

function Form(p: FrontMatterPanelProps) {
  const uid = useId();
  const id = (k: string) => `${uid}-${k}`;
  const d = p.data;
  const issue = (field: string) => p.issues.find((i) => i.field === field)?.message;
  const locked = Boolean(p.yamlError);
  const date = isoDay(d.date);
  const updated = isoDay(d.updated);
  const summary = str(d.summary);
  const tags = Array.isArray(d.tags) ? d.tags.map(str) : [];
  const known = new Set(p.topics.map((t) => t.slug));
  const extra = Object.keys(d).filter((k) => !KNOWN.has(k));
  const urlChanged = p.liveUrlPath && p.urlPath && p.urlPath !== p.liveUrlPath;

  if (locked) {
    return (
      <div className="fm-locked" role="alert">
        <p>The front matter has a YAML error, so the fields are paused.</p>
        <p className="fm-error">{p.yamlError}</p>
        <p className="fm-hint">Fix it in the YAML tab.</p>
      </div>
    );
  }

  return (
    <div className="fm-form">
      <Field label="Title" htmlFor={id('title')} error={issue('title')}>
        <TextInput id={id('title')} className="fm-title" value={str(d.title)} invalid={!!issue('title')} placeholder="Title" onValue={(v) => p.onField('title', v)} />
      </Field>

      {p.isNew ? (
        <Field
          label="File name"
          htmlFor={id('name')}
          error={issue('path')}
          hint={
            <>
              URL <span className="url-preview">{p.urlPath || '/yyyy/mm/…'}</span>. Follows the title until you change it; fixed at the first publish.
            </>
          }
        >
          <div className="fm-inline">
            <NameInput id={id('name')} stem={p.stem} onStem={(s) => p.onName(s, p.ext)} invalid={!!issue('path')} />
            <select className="field" aria-label="File type" value={p.ext} onChange={(e) => p.onName(p.stem, e.target.value as NoteExt)}>
              <option value="md">.md</option>
              <option value="mdx">.mdx</option>
            </select>
          </div>
        </Field>
      ) : (
        p.urlPath && (
          <p className="fm-url">
            <a href={p.siteUrl + (p.liveUrlPath || p.urlPath)} target="_blank" rel="noreferrer">
              {p.siteUrl.replace(/^https?:\/\//, '')}
              {p.liveUrlPath || p.urlPath}
            </a>
          </p>
        )
      )}

      <Field
        label="Date"
        htmlFor={id('date')}
        error={issue('date')}
        warn={
          <>
            {date > todayUtc() && <span>This date is in the future. There is no scheduling: a published note shows right away.</span>}
            {urlChanged && (
              <span>
                {' '}
                Changes the URL to <span className="url-preview">{p.urlPath}</span>; links to the old one will break.
              </span>
            )}
          </>
        }
      >
        <input
          id={id('date')}
          type="date"
          className="field fm-date"
          value={date}
          aria-invalid={!!issue('date') || undefined}
          onChange={(e) => e.target.value && p.onField('date', e.target.value)}
        />
      </Field>

      <Field
        label="Updated"
        htmlFor={id('updated')}
        error={issue('updated')}
        hint={!updated ? 'Set when you meaningfully revise the note; leave empty for small fixes. The site shows it as "Updated …".' : undefined}
        warn={
          updated && date && updated <= date
            ? 'Not later than the date, so the site ignores it.'
            : updated > todayUtc()
              ? 'This date is in the future.'
              : undefined
        }
      >
        <div className="fm-inline">
          <input
            id={id('updated')}
            type="date"
            className="field fm-date"
            value={updated}
            aria-invalid={!!issue('updated') || undefined}
            onChange={(e) => p.onField('updated', e.target.value)}
          />
          {updated !== todayUtc() && (
            <button type="button" className="btn btn-ghost btn-small" onClick={() => p.onField('updated', todayUtc())}>
              Today
            </button>
          )}
          {updated && (
            <button type="button" className="btn btn-ghost btn-small" onClick={() => p.onField('updated', '')}>
              Clear
            </button>
          )}
        </div>
      </Field>

      <Field
        label="Summary"
        htmlFor={id('summary')}
        error={issue('summary')}
        aside={
          <span className={summary.length > SUMMARY_MAX ? 'count count-over' : 'count'} aria-live="polite">
            {summary.length}/{SUMMARY_MAX}
          </span>
        }
        warn={summary.length > SUMMARY_MAX ? 'Longer than one line in lists. Aim for 180 characters or fewer.' : undefined}
        hint={!summary && p.summaryFallback ? 'While empty, lists show the grey sentence (from the description or the body).' : undefined}
      >
        <TextInput id={id('summary')} value={summary} placeholder={p.summaryFallback || 'One line for lists'} onValue={(v) => p.onField('summary', v)} />
      </Field>

      <Field
        label="In short"
        htmlFor={id('inShort')}
        error={issue('inShort')}
        hint="Optional, for longer technical notes: two or three factual sentences (the problem, the approach, the outcome). Shown under the summary and given to search and AI tools as the abstract."
      >
        <TextInput id={id('inShort')} multiline value={str(d.inShort)} onValue={(v) => p.onField('inShort', v)} />
      </Field>

      <Field label="Topics" error={issue('tags')}>
        <div className="pills" role="group" aria-label="Topics">
          {p.topics.map((t) => {
            const on = tags.includes(t.slug);
            return (
              <button
                key={t.slug}
                type="button"
                className="pill"
                aria-pressed={on}
                onClick={() => p.onField('tags', on ? tags.filter((x) => x !== t.slug) : [...tags, t.slug])}
              >
                {t.label}
              </button>
            );
          })}
          {tags
            .filter((t) => !known.has(t))
            .map((t) => (
              <button key={t} type="button" className="pill pill-warn" title="Not a site topic: click to remove" onClick={() => p.onField('tags', tags.filter((x) => x !== t))}>
                {t} ×
              </button>
            ))}
        </div>
      </Field>

      <Field label="Visibility" error={issue('draft')}>
        <Switch id={id('draft')} checked={d.draft === true} onChange={(v) => p.onField('draft', v ? true : undefined)}>
          Draft: hidden from the site
        </Switch>
      </Field>

      <Freshness {...p} id={id} issue={issue} />

      <SocialImage {...p} inputId={id('image')} error={issue('image')} />

      <details className="fm-legacy" open={Boolean(issue('description') || issue('slug')) || undefined}>
        <summary>Legacy fields</summary>
        <Field label="Description" htmlFor={id('description')} error={issue('description')} hint="Meta description and the summary fallback on older notes.">
          <TextInput id={id('description')} multiline value={str(d.description)} onValue={(v) => p.onField('description', v)} />
        </Field>
        <Field
          label="Slug"
          htmlFor={id('slug')}
          error={issue('slug')}
          hint={p.isNew ? 'Overrides the file name in the URL. Usually left empty.' : 'Read-only: changing it would break the published URL.'}
        >
          <TextInput id={id('slug')} value={str(d.slug)} readOnly={!p.isNew} onValue={(v) => p.onField('slug', v)} />
        </Field>
        {extra.length > 0 && (
          <p className="fm-hint">
            Also in the front matter, kept as they are: {extra.map((k, i) => [i > 0 && ', ', <code key={k}>{k}</code>])}.
          </p>
        )}
      </details>

      {p.onDiscard && (
        <div className="fm-discard">
          <ConfirmButton confirmLabel={`${p.discardLabel ?? 'Discard'}?`} onConfirm={p.onDiscard}>
            {p.discardLabel ?? 'Discard'}
          </ConfirmButton>
        </div>
      )}
    </div>
  );
}

function NameInput({ id, stem, onStem, invalid }: { id: string; stem: string; onStem(s: string): void; invalid: boolean }) {
  return (
    <input
      id={id}
      type="text"
      className="field fm-name"
      value={stem}
      spellCheck={false}
      autoCapitalize="off"
      aria-invalid={invalid || undefined}
      onChange={(e) => onStem(e.target.value.toLowerCase().replace(/\s+/g, '-'))}
    />
  );
}

function SocialImage(p: FrontMatterPanelProps & { inputId: string; error?: string }) {
  const image = str(p.data.image);
  const file = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();
  const [broken, setBroken] = useState('');

  return (
    <Field label="Social image" htmlFor={p.inputId} error={p.error ?? failed} hint="og:image for link previews; not shown on the page.">
      <TextInput id={p.inputId} value={image} placeholder="https://jussiroineimg.blob.core.windows.net/img/…" onValue={(v) => p.onField('image', v)} />
      <div className="fm-inline">
        <button type="button" className="btn btn-ghost btn-small" onClick={p.onPickImage}>
          Media library
        </button>
        <button type="button" className="btn btn-ghost btn-small" disabled={busy} onClick={() => file.current?.click()}>
          {busy ? 'Uploading…' : 'Upload'}
        </button>
        <input
          ref={file}
          type="file"
          accept={IMAGE_TYPES.join(',')}
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = '';
            if (!f) return;
            setBusy(true);
            setFailed(undefined);
            p.onUploadImage(f).then(
              () => setBusy(false),
              (err: unknown) => {
                setBusy(false);
                setFailed(`Upload failed: ${err instanceof Error ? err.message : String(err)}`);
              },
            );
          }}
        />
        {image && (
          <button type="button" className="btn btn-ghost btn-small" onClick={() => p.onField('image', undefined)}>
            Remove
          </button>
        )}
      </div>
      {image && broken !== image && (
        <div className="share-card" aria-label="Link preview">
          <img src={image} alt="" loading="lazy" onError={() => setBroken(image)} />
          <div className="share-card-text">
            <strong>{str(p.data.title) || 'Untitled'}</strong>
            <span>{str(p.data.summary) || p.summaryFallback}</span>
          </div>
        </div>
      )}
      {image && broken === image && <p className="fm-warn">The image does not load.</p>}
    </Field>
  );
}

function YamlTab({ yaml, error, issues, onYaml }: { yaml: string; error?: string; issues: Issue[]; onYaml(v: string): void }) {
  const uid = useId();
  return (
    <div className="fm-yaml">
      <label htmlFor={uid} className="visually-hidden">
        Front matter YAML
      </label>
      <textarea
        id={uid}
        className="field yaml-text"
        value={yaml}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        rows={Math.min(24, Math.max(8, yaml.split('\n').length + 1))}
        aria-invalid={!!error || undefined}
        aria-describedby={`${uid}-msg`}
        onChange={(e) => onYaml(e.target.value.replace(/\r\n/g, '\n'))}
      />
      <div id={`${uid}-msg`}>
        {error && (
          <p className="fm-error" role="alert">
            {error}
          </p>
        )}
        {!error && issues.length > 0 && (
          <ul className="issues">
            {issues.map((i) => (
              <li key={i.field + i.message}>
                {i.field && <code>{i.field}</code>} {i.message}
              </li>
            ))}
          </ul>
        )}
        {!error && issues.length === 0 && <p className="fm-hint">Valid for the site. Only the keys you change are rewritten.</p>}
      </div>
    </div>
  );
}

/** Freshness after a review: status, review date, a reader-facing line, and the note that supersedes this one. */
function Freshness(p: FrontMatterPanelProps & { id: (k: string) => string; issue: (k: string) => string | undefined }) {
  const d = p.data;
  const status = str(d.freshness);
  const reviewed = isoDay(d.reviewed);
  const by = str(d.supersededBy);
  const date = isoDay(d.date);
  const meta = FRESHNESS.find((f) => f.value === status);
  const newer = p.notes
    .filter((n) => n.id !== p.noteId && (!date || !n.date || n.date >= date))
    .sort((a, b) => b.date.localeCompare(a.date));
  const open = Boolean(status || p.issue('freshness') || p.issue('supersededBy')) || undefined;

  return (
    <details className="fm-legacy" open={open}>
      <summary>Freshness{status && meta ? `: ${meta.label.toLowerCase()}` : ''}</summary>
      <Field label="Status" htmlFor={p.id('freshness')} error={p.issue('freshness')} hint={meta?.hint ?? 'Set after reviewing an older note. Empty: not reviewed, nothing shown.'}>
        <select
          id={p.id('freshness')}
          className="field"
          value={status}
          onChange={(e) => {
            const v = e.target.value;
            p.onField('freshness', v);
            if (v && !reviewed) p.onField('reviewed', todayUtc());
            if (v !== 'superseded' && by) p.onField('supersededBy', '');
          }}
        >
          <option value="">Not reviewed</option>
          {FRESHNESS.map((f) => (
            <option key={f.value} value={f.value}>{f.label}</option>
          ))}
        </select>
      </Field>
      {status && (
        <Field label="Reviewed" htmlFor={p.id('reviewed')} error={p.issue('reviewed')}>
          <div className="fm-inline">
            <input id={p.id('reviewed')} type="date" className="field" value={reviewed} onChange={(e) => p.onField('reviewed', e.target.value)} />
            {reviewed !== todayUtc() && (
              <button type="button" className="btn btn-ghost btn-small" onClick={() => p.onField('reviewed', todayUtc())}>
                Today
              </button>
            )}
          </div>
        </Field>
      )}
      {(status === 'partly-outdated' || status === 'historical' || status === 'superseded') && (
        <Field
          label="Note for readers"
          htmlFor={p.id('freshnessNote')}
          error={p.issue('freshnessNote')}
          hint="One line, starting lower case: “written for SharePoint 2013; SharePoint Online changed the approach”."
        >
          <TextInput id={p.id('freshnessNote')} value={str(d.freshnessNote)} onValue={(v) => p.onField('freshnessNote', v)} />
        </Field>
      )}
      {(status === 'superseded' || by) && (
        <Field label="Superseded by" htmlFor={p.id('supersededBy')} error={p.issue('supersededBy')}>
          <select id={p.id('supersededBy')} className="field" value={by} aria-invalid={!!p.issue('supersededBy') || undefined} onChange={(e) => p.onField('supersededBy', e.target.value)}>
            <option value="">Pick the newer note</option>
            {by && !newer.some((n) => n.id === by) && <option value={by}>{by} (not found)</option>}
            {newer.map((n) => (
              <option key={n.id} value={n.id}>{n.date} · {n.title}</option>
            ))}
          </select>
        </Field>
      )}
    </details>
  );
}
