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
  branch: string;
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
