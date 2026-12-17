import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { firstSentence } from '@vendor/utils/notes-core';
import { TOPICS } from '@vendor/utils/topics';
import { attachmentProblem } from '@shared/api';
import { join, parseYaml, patch, split, withYaml, type FrontMatterParts, type FrontMatterValue } from '@shared/frontmatter';
import type { DraftSaveRequest, NoteExt, NotesIndexResponse, PublicConfig, PublishResult, TopicInfo } from '@shared/types';
import { api, isNotFound } from '../api';
import { fmtWhen } from '../browser/format';
import { MarkdownEditor, type EditorMode, type MarkdownEditorHandle } from '../editor/MarkdownEditor';
import { linkTo, navigate, notePath } from '../route';
import { LastPublish } from './DeployStatus';
import { FrontMatterPanel } from './FrontMatterPanel';
import { handoff } from './handoff';
import { removeLocal } from './localDrafts';
import { MediaLibrary, type MediaMode } from './MediaLibrary';
import {
  extOf,
  isNewDraftId,
  isoDay,
  isValidNotePath,
  noteIdFor,
  pathFor,
  slugify,
  stemOf,
  todayUtc,
  urlPathFor,
  validate,
  type Issue,
} from './model';
import type { Loaded } from './NotePage';
import { PublishActions, siteTarget } from './Publish';
import type { SaveState } from './saver';
import { useSaver } from './useSaver';
import './note.css';

interface Doc {
  parts: FrontMatterParts;
  path: string;
  baseSha: string | null;
}

const titleOf = (data: Record<string, unknown>) => (typeof data.title === 'string' ? data.title : '');
const toRequest = (d: Doc): DraftSaveRequest => ({
  path: d.path,
  baseSha: d.baseSha,
  text: join(d.parts),
  title: titleOf(parseYaml(d.parts.yaml).data).trim(),
});

function SaveIndicator({ state, hasDraft }: { state: SaveState; hasDraft: boolean }) {
  let text: string;
  let cls = 'save-state';
  switch (state.kind) {
    case 'clean':
      text = hasDraft ? `Saved${state.at ? ` · ${fmtWhen(state.at)}` : ''}` : 'No changes';
      break;
    case 'dirty':
    case 'saving':
      text = 'Saving…';
      break;
    case 'saved':
      text = `Saved · ${fmtWhen(state.at)}`;
      break;
    case 'offline':
      text = 'Offline — kept on this device';
      cls += ' save-warn';
      break;
    case 'error':
      text = 'Not saved — kept on this device';
      cls += ' save-warn';
  }
  return (
    <span className={cls} role="status" title={state.kind === 'error' ? state.message : undefined}>
      {text}
    </span>
  );
}

export function NoteEditor({
  loaded,
  routeKind,
  index,
  topics,
  config,
  onIndexChanged,
  onReload,
}: {
  loaded: Loaded;
  routeKind: 'note' | 'draft';
  index: NotesIndexResponse;
  topics: TopicInfo[];
  config: PublicConfig | undefined;
  onIndexChanged(): void;
  onReload(): void;
}) {
  const initial = useMemo<Doc>(() => ({ parts: split(loaded.text), path: loaded.path, baseSha: loaded.baseSha }), [loaded]);
  const [doc, setDoc] = useState<Doc>(initial);
  const [docKey, setDocKey] = useState(0);
  const [mode, setMode] = useState<EditorMode>('live');
  const [lastPublish, setLastPublish] = useState<PublishResult | undefined>(loaded.lastPublish);
  const [media, setMedia] = useState<MediaMode>();
  const [notice, setNotice] = useState<string>();
  const [banner, setBanner] = useState<'draft' | 'restored' | undefined>(() => {
    if (loaded.restoredAt) return 'restored';
    if (loaded.draft && loaded.file && loaded.draft.text !== loaded.file.text) return 'draft';
    return undefined;
  });
  const [panelOpen, setPanelOpen] = useState(loaded.baseSha === null);
  const editor = useRef<MarkdownEditorHandle>(null);
  const publishCard = useRef<HTMLDivElement>(null);

  const draftId = loaded.draftId;
  const { saver, state: saveState } = useSaver(
    draftId,
    loaded.draft ? { kind: 'clean', at: loaded.draft.updatedAt } : { kind: 'clean' },
  );
  /** True once the server has (or is being sent) a draft for this note. */
  const [hasDraft, setHasDraft] = useState(Boolean(loaded.draft));

  // Every edit goes through update(): the new doc and its autosave are one batched render.
  const docRef = useRef<Doc>(initial);
  const update = useCallback(
    (fn: (d: Doc) => Doc, opts: { save?: boolean } = {}) => {
      const prev = docRef.current;
      const next = fn(prev);
      if (next === prev) return;
      docRef.current = next;
      setDoc(next);
      if (opts.save === false) return;
      saver.change(toRequest(next));
      setHasDraft(true);
    },
    [saver],
  );
  // A restored local copy or a brand-new draft goes to the server right away.
  useEffect(() => {
    if (!loaded.dirty) return;
    saver.change(toRequest(initial));
    setHasDraft(true);
    void saver.flush();
  }, [loaded.dirty, initial, saver]);

  // ---------- Derived ----------
  const parsed = useMemo(() => parseYaml(doc.parts.yaml), [doc.parts.yaml]);
  const data = parsed.data;
  const title = titleOf(data);
  const isNew = doc.baseSha === null;
  const ext: NoteExt = extOf(doc.path);
  const stem = stemOf(doc.path);
  const noteId = noteIdFor(doc.path, data);
  const date = isoDay(data.date);
  const urlPath = urlPathFor(date, noteId);
  const indexed = index.notes.find((n) => n.path === (loaded.file?.path ?? doc.path));
  const site = siteTarget(config);
  const body = useDeferredValue(doc.parts.body);
  const description = typeof data.description === 'string' ? data.description : '';
  const summaryFallback = useMemo(() => firstSentence(description) || firstSentence(body), [description, body]);
  const topicList = topics.length ? topics : TOPICS.map((t) => ({ slug: t.slug, label: t.label }));

  const issues = useMemo<Issue[]>(() => {
    const list: Issue[] = parsed.error ? [] : validate(data);
    if (/^---[ \t]*$/m.test(doc.parts.yaml)) list.push({ field: '', message: 'A line with only --- would end the front matter early' });
    if (!isValidNotePath(doc.path)) list.push({ field: 'path', message: 'Use lower-case letters, digits and hyphens' });
    if (isNew) {
      const clash = index.notes.find((n) => n.path !== doc.path && n.id === noteId);
      const sameFile = index.notes.find((n) => n.path === doc.path);
      if (sameFile) list.push({ field: 'path', message: `“${sameFile.title}” already has this file name` });
      else if (clash) list.push({ field: 'path', message: `“${clash.title}” already has this URL` });
    }
    // The site build fails on these, so catch them before publishing.
    const by = typeof data.supersededBy === 'string' ? data.supersededBy.trim() : '';
    if (data.freshness === 'superseded' && !by) list.push({ field: 'supersededBy', message: 'Pick the newer note that replaces this one' });
    if (by && data.freshness !== 'superseded') list.push({ field: 'supersededBy', message: 'Only used when freshness is “Superseded”' });
    if (by && (by === noteId || !index.notes.some((n) => n.id === by))) list.push({ field: 'supersededBy', message: 'Not another published note' });
    return list;
  }, [parsed.error, data, doc.parts.yaml, doc.path, isNew, index.notes, noteId]);
  const allIssues = useMemo(() => (parsed.error ? [{ field: '', message: parsed.error }, ...issues] : issues), [parsed.error, issues]);

  // ---------- Editing ----------
  const nameAuto = useRef(isNew && stem === (slugify(title) || 'untitled'));

  /** For a new note whose file name still follows the title, keep them in step. */
  const follow = (d: Doc): Doc => {
    if (d.baseSha !== null || !nameAuto.current) return d;
    const t = titleOf(parseYaml(d.parts.yaml).data);
    const next = pathFor(slugify(t) || 'untitled', extOf(d.path));
    return next === d.path ? d : { ...d, path: next };
  };

  const onBody = useCallback((b: string) => update((d) => (d.parts.body === b ? d : { ...d, parts: { ...d.parts, body: b } })), [update]);

  const onField = useCallback(
    (key: string, value: FrontMatterValue) =>
      update((d) => {
        try {
          const yaml = patch(d.parts.yaml, key, value);
          return yaml === d.parts.yaml ? d : follow({ ...d, parts: withYaml(d.parts, yaml) });
        } catch {
          return d; // YAML is broken: the form is paused until it is fixed
        }
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [update],
  );

  const onYaml = useCallback(
    (yaml: string) => update((d) => (yaml === d.parts.yaml ? d : follow({ ...d, parts: withYaml(d.parts, yaml) }))),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [update],
  );

  const onName = useCallback(
    (s: string, e: NoteExt) =>
      update((d) => {
        nameAuto.current = s === (slugify(titleOf(parseYaml(d.parts.yaml).data)) || 'untitled');
        const path = pathFor(s, e);
        return path === d.path ? d : { ...d, path };
      }),
    [update],
  );

  /** Replace the whole document from outside (their version, the published file). */
  const replace = (next: Doc, save: boolean) => {
    update(() => next, { save });
    setDocKey((k) => k + 1);
  };

  const uploadDate = date || todayUtc();
  const uploadImage = useCallback(
    (file: File) => api.uploadImage(file, uploadDate).then((r) => ({ url: r.url })),
    [uploadDate],
  );
  const uploadFile = useCallback(
    (file: File) => {
      const problem = attachmentProblem(file);
      if (problem) return Promise.reject(new Error(problem));
      return api.uploadFile(file, uploadDate).then((r) => ({ url: r.url }));
    },
    [uploadDate],
  );

  // ---------- Discard ----------
  async function discard() {
    await saver.flush().catch(() => undefined);
    try {
      await api.deleteDraft(draftId);
    } catch (e) {
      if (!isNotFound(e)) {
        setNotice(`Could not discard the draft: ${e instanceof Error ? e.message : String(e)}`);
        return;
      }
    }
    removeLocal(draftId);
    if (isNewDraftId(draftId) && !loaded.file) {
      navigate('/');
      return;
    }
    if (loaded.file) replace({ parts: split(loaded.file.text), path: loaded.file.path, baseSha: loaded.file.blobSha }, false);
    setHasDraft(false);
    setBanner(undefined);
    onReload();
  }

  // ---------- Publish ----------
  function onPublished(result: PublishResult) {
    setLastPublish(result);
    if (result.target === 'site') {
      // The server moved the draft's baseSha; take it now so the next autosave doesn't write the old one back.
      nameAuto.current = false;
      update((d) => ({ ...d, baseSha: result.blobSha, path: result.path }), { save: hasDraft });
      setBanner(undefined);
      const id = noteIdFor(result.path, data);
      handoff.set(id, { draftId, publish: result });
      onIndexChanged();
      if (routeKind === 'draft' || isNew) navigate(notePath(id), { replace: true });
    }
    requestAnimationFrame(() => publishCard.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
  }

  function onUseTheirs(current: { sha: string; text: string }) {
    replace({ ...doc, parts: split(current.text), baseSha: current.sha }, true);
    setNotice('Loaded the version on the site branch. Your text is replaced; undo is not available.');
  }

  // ---------- Render ----------
  const banners = (
    <>
      {banner === 'draft' && loaded.draft && (
        <div className="banner" role="status">
          <span>Unpublished draft from {fmtWhen(loaded.draft.updatedAt)}.</span>
          {loaded.file && loaded.draft.baseSha !== loaded.file.blobSha && (
            <span className="muted">The note has changed on {config?.branch ?? 'the site branch'} since; publishing will show both versions.</span>
          )}
          <button type="button" className="btn btn-ghost btn-small" onClick={() => void discard()}>
            Discard
          </button>
        </div>
      )}
      {banner === 'restored' && (
        <div className="banner" role="status">
          <span>Restored changes kept on this device from {fmtWhen(loaded.restoredAt)}.</span>
          {loaded.file && (
            <button type="button" className="btn btn-ghost btn-small" onClick={() => void discard()}>
              Discard
            </button>
          )}
          <button type="button" className="btn btn-ghost btn-small" onClick={() => setBanner(undefined)}>
            Keep
          </button>
        </div>
      )}
      {notice && (
        <div className="banner" role="status">
          <span>{notice}</span>
          <button type="button" className="btn btn-ghost btn-small" onClick={() => setNotice(undefined)}>
            Dismiss
          </button>
        </div>
      )}
    </>
  );

  return (
    <div className="note-page">
      <header className="editor-head">
        <a className="back" href="/" onClick={linkTo('/')}>
          ← Notes
        </a>
        <h1 className="editor-title" title={title}>
          {title.trim() || 'Untitled note'}
          {isNew && <span className="badge">New</span>}
          {data.draft === true && <span className="badge">Draft</span>}
        </h1>
        <SaveIndicator state={saveState} hasDraft={hasDraft} />
        <div className="editor-actions">
          <PublishActions
            input={{ draftId, noteId, path: doc.path, baseSha: doc.baseSha, text: join(doc.parts), title, isNew, urlPath, issues: allIssues }}
            config={config}
            beforePublish={() => saver.flush()}
            onPublished={onPublished}
            onUseTheirs={onUseTheirs}
          />
        </div>
      </header>

      {banners}
      {lastPublish && (
        <div ref={publishCard}>
          <LastPublish key={lastPublish.commitSha} result={lastPublish} config={config} />
        </div>
      )}

      <div className="editor-grid">
        <aside className="editor-side" aria-label="Note details">
          <button type="button" className="fm-toggle" aria-expanded={panelOpen} aria-controls={`fm-${draftId}`} onClick={() => setPanelOpen((o) => !o)}>
            <span className="fm-toggle-label">Details</span>
            <span className="fm-toggle-meta">
              {[date, ...(Array.isArray(data.tags) ? data.tags.map((t) => topicList.find((x) => x.slug === t)?.label ?? String(t)) : []), data.draft === true ? 'Draft' : '']
                .filter(Boolean)
                .join(' · ')}
              {allIssues.length > 0 && <span className="save-warn"> · {allIssues.length} to fix</span>}
            </span>
            <span className="fm-toggle-chev" aria-hidden="true">
              ▾
            </span>
          </button>
          <div id={`fm-${draftId}`} className={panelOpen ? undefined : 'fm-collapsed'}>
          <FrontMatterPanel
            data={data}
            yaml={doc.parts.yaml}
            yamlError={parsed.error}
            issues={issues}
            topics={topicList}
            isNew={isNew}
            stem={stem}
            ext={ext}
            urlPath={urlPath}
            liveUrlPath={isNew ? undefined : indexed?.urlPath}
            siteUrl={isNew ? site.siteUrl : (config?.prodSiteUrl ?? 'https://jussiroine.com')}
            summaryFallback={summaryFallback}
            notes={index.notes}
            noteId={noteId}
            onField={onField}
            onYaml={onYaml}
            onName={onName}
            onPickImage={() => setMedia('social')}
            onUploadImage={(f) => api.uploadImage(f, uploadDate).then((r) => onField('image', r.url))}
            onDiscard={isNew ? () => void discard() : undefined}
            discardLabel="Delete this draft"
          />
          </div>
        </aside>

        <div className="editor-main">
          <MarkdownEditor
            ref={editor}
            className="note-body"
            value={doc.parts.body}
            docKey={`${draftId}:${docKey}`}
            onChange={onBody}
            uploadImage={uploadImage}
            uploadFile={uploadFile}
            onUploadError={(file, e) => setNotice(`Could not upload ${file.name}: ${e instanceof Error ? e.message : String(e)}`)}
            mode={mode}
            onModeChange={setMode}
            mdx={ext === 'mdx'}
            toolbarExtra={
              <button type="button" className="btn btn-ghost btn-small" onClick={() => setMedia('insert')} title="Browse, upload and insert images and files">
                Media
              </button>
            }
          />
        </div>
      </div>

      <MediaLibrary
        open={media !== undefined}
        mode={media ?? 'insert'}
        noteDate={uploadDate}
        onClose={() => setMedia(undefined)}
        onInsert={(url, alt) => {
          editor.current?.insertImage(url, alt);
          editor.current?.focus();
        }}
        onInsertFile={(url, text) => {
          editor.current?.insertFileLink(url, text);
          editor.current?.focus();
        }}
        onUseAsImage={(url) => onField('image', url)}
      />
    </div>
  );
}
