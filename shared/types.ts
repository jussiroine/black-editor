/** Types shared by the server (server/) and the SPA (web/). */

export type NoteExt = 'md' | 'mdx';

/** One note in the index, as GET /api/notes returns it. */
export interface NoteSummary {
  /** The site's entry id: front-matter `slug`, else the slugified file name. Drives the URL. */
  id: string;
  /** Repo path, e.g. src/content/blog/foo.mdx */
  path: string;
  /** File name, e.g. foo.mdx */
  name: string;
  ext: NoteExt;
  /** Git blob SHA of the file at the indexed commit. */
  blobSha: string;
  title: string;
  /** YYYY-MM-DD (UTC), or '' when the date is missing or invalid. */
  date: string;
  draft: boolean;
  /** Topic slugs from vendor/blackhole/src/utils/topics.ts. */
  tags: string[];
  /** Front-matter `summary`, if set. */
  summary?: string;
  /** The one line the site shows: summary, else first sentence of description, else of the body. */
  line: string;
  /** Reading time in minutes (site formula: 220 wpm, code excluded, minimum 1). */
  minutes: number;
  words: number;
  /** Canonical path /yyyy/mm/id, plus the full URLs on the two sites. */
  urlPath: string;
  url: { prod: string; dev: string };
  /** Schema problems (the site build would reject the note). Empty when valid. */
  issues: string[];
}

export interface NotesIndexResponse {
  /** Commit the index was built from (head of the branch). */
  headSha: string;
  branch: string;
  notes: NoteSummary[];
}

export interface NoteFileResponse {
  id: string;
  path: string;
  blobSha: string;
  headSha: string;
  text: string;
}

export interface Me {
  oid: string;
  name: string;
}

export interface PublicConfig {
  repo: string;
  /** Site branch the editor reads and publishes to (GITHUB_BRANCH). */
  branch: string;
  /** True when branch is master, so a 'site' publish deploys to prod. */
  siteBranchIsProd: boolean;
  publicBaseUrl: string;
  prodSiteUrl: string;
  devSiteUrl: string;
}

export interface TopicInfo {
  slug: string;
  label: string;
}

export interface ApiErrorBody {
  error: string;
  message?: string;
}

/* ───────────────────────── Phase 2–4: drafts, images, publishing ─────────────────────────
   Contract between server/ and web/. Endpoints are listed in shared/api.ts. */

/**
 * A draft: the full file text exactly as it would be committed (front matter + body).
 * Stored as JSON in the private editor-drafts container at drafts/<id>.json.
 * id: the note id for an existing note; for a new note, 'new-' + a random id
 * (it keeps that id after its first publish, so links to the draft stay valid).
 */
export interface Draft {
  id: string;
  /** Repo path, e.g. src/content/blog/foo.md. For a new note: derived from its slug, may change until first publish. */
  path: string;
  /** Blob SHA of the file the draft started from; null for a note that is not on the site branch yet. */
  baseSha: string | null;
  text: string;
  /** Cached from the front matter, for lists. */
  title: string;
  /** ISO time of the last save. Set by the server. */
  updatedAt: string;
  /** Last publish of this draft, if any. */
  lastPublish?: PublishResult;
}

export type DraftSummary = Pick<Draft, 'id' | 'path' | 'title' | 'updatedAt' | 'baseSha'> & {
  /** True when the note does not exist on the site branch yet. */
  isNew: boolean;
};

/** PUT /api/drafts/:id body. updatedAt and lastPublish are kept by the server. */
export type DraftSaveRequest = Pick<Draft, 'path' | 'baseSha' | 'text' | 'title'>;

export interface DraftSaveResponse {
  updatedAt: string;
}

/** POST /api/images response. */
export interface UploadedImage {
  /** Public URL: https://jussiroineimg.blob.core.windows.net/img/<yyyy>/<mm>/<file> */
  url: string;
  /** Blob name inside the images container: <yyyy>/<mm>/<file> */
  name: string;
  width: number;
  height: number;
  bytes: number;
  contentType: string;
}

/** POST /api/files result: a file attachment, stored as uploaded. */
export interface UploadedFile {
  /** Public URL: https://jussiroineimg.blob.core.windows.net/img/files/<yyyy>/<mm>/<file> */
  url: string;
  /** Blob name inside the images container: files/<yyyy>/<mm>/<file> */
  name: string;
  bytes: number;
  contentType: string;
}

/** GET /api/files?prefix=yyyy/mm/ entry. `name` is the full blob name (files/<yyyy>/<mm>/<file>). */
export interface FileEntry {
  url: string;
  name: string;
  bytes: number;
  lastModified: string;
}

export interface FileListResponse {
  /** yyyy/ or yyyy/mm/ (without the files/ folder). */
  prefix: string;
  files: FileEntry[];
}

/** GET /api/images?prefix=yyyy/mm/ entry (media library). */
export interface ImageEntry {
  url: string;
  name: string;
  bytes: number;
  lastModified: string;
}

export interface ImageListResponse {
  prefix: string;
  images: ImageEntry[];
}

/**
 * Where a publish goes.
 * - 'dev':  commit to branch editor/<note id>, reset from the site branch head, then dispatch the
 *           deploy workflow with environment=dev for that branch. blackhole-dev then shows
 *           <site branch> + this note.
 * - 'site': commit to the site branch (config.branch). When that branch is master, the push deploys
 *           prod (jussiroine.com). Otherwise nothing deploys automatically, so the server also
 *           dispatches a dev deploy of the site branch, and prod follows when it is merged to master.
 */
export type PublishTarget = 'dev' | 'site';

export interface PublishRequest {
  draftId: string;
  target: PublishTarget;
  /** Repo path to write. Must be under src/content/blog and end in .md or .mdx. */
  path: string;
  /** SHA the edit started from (null for a new file). The server refuses with 409 if the file changed since. */
  baseSha: string | null;
  text: string;
  /** Optional; default "Note: <title>" for a new file, "Update: <title>" otherwise. */
  message?: string;
}

export interface PublishResult {
  target: PublishTarget;
  branch: string;
  commitSha: string;
  /** Blob SHA of the file after the commit: the new baseSha for further edits on the site branch. */
  blobSha: string;
  path: string;
  /** ISO time. */
  at: string;
  /** The deploy that will make it visible, if one was triggered (absent when prod deploys on push and cannot be correlated). */
  deploy?: { environment: 'dev' | 'prod'; correlation: string };
  /** Set when the commit was made but the deploy workflow could not be dispatched (deploy is then absent). */
  deployError?: string;
  /** Where the note will be live once deployed. */
  liveUrl: string;
}

/** 409 body for POST /api/publish when the file changed on the branch since baseSha. */
export interface PublishConflict {
  error: 'conflict';
  message: string;
  /** Current file on the site branch (null if it was deleted). */
  current: { sha: string; text: string } | null;
}

/** GET /api/deploys/:correlation */
export interface DeployStatus {
  correlation: string;
  /** 'pending' until the run appears (dispatch is asynchronous). */
  status: 'pending' | 'queued' | 'in_progress' | 'completed';
  conclusion?: 'success' | 'failure' | 'cancelled' | 'skipped' | 'timed_out' | 'action_required' | 'neutral' | 'stale' | null;
  runUrl?: string;
  /** Job steps, in order, for a live step list. */
  steps: {
    name: string;
    status: string;
    conclusion: string | null;
    /** Job the step belongs to (build, deploy). A job with no steps yet is listed as one step named after it. */
    job?: string;
  }[];
}
