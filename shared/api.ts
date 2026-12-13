/** Request header every mutating /api call must carry (CSRF defence). */
export const CSRF_HEADER = 'X-Requested-With';
export const CSRF_VALUE = 'black-editor';

/** Error code the API returns (503) until the GitHub App is created and installed. */
export const ERR_GITHUB_APP_NOT_CONFIGURED = 'github-app-not-configured';

/** Error code every /api/comments route returns (503) while COMMENTS_TABLES_URL is unset. */
export const ERR_COMMENTS_NOT_CONFIGURED = 'comments-not-configured';

export const SETUP_PATH = '/setup/github-app';

/**
 * API surface (all under Easy Auth; every non-GET needs the CSRF header). JSON unless noted.
 *
 *   GET    /api/me                       Me
 *   GET    /api/config                   PublicConfig
 *   GET    /api/topics                   TopicInfo[]
 *   GET    /api/notes                    NotesIndexResponse
 *   GET    /api/notes/:id                NoteFileResponse
 *
 *   GET    /api/drafts                   DraftSummary[]            newest first
 *   GET    /api/drafts/:id               Draft                     404 { error: 'not-found' }
 *   PUT    /api/drafts/:id               DraftSaveRequest → DraftSaveResponse
 *   DELETE /api/drafts/:id               204
 *
 *   POST   /api/images                   multipart/form-data: file (required), name (optional base name),
 *                                        date (optional YYYY-MM-DD, picks the yyyy/mm folder; default today UTC)
 *                                        → UploadedImage. 415 for unsupported types, 413 over 20 MB.
 *   GET    /api/images?prefix=yyyy/mm/   ImageListResponse (default prefix: current UTC month)
 *
 *   POST   /api/files                    multipart/form-data: file (required), name (optional base name),
 *                                        date (optional YYYY-MM-DD) → UploadedFile, stored as is in the images
 *                                        container under files/<yyyy>/<mm>/. 415 for a type not in
 *                                        ATTACHMENT_EXTENSIONS or content that doesn't match it, 413 over 50 MB.
 *   GET    /api/files?prefix=yyyy/mm/    FileListResponse (default prefix: current UTC month)
 *
 *   POST   /api/publish                  PublishRequest → PublishResult
 *                                        409 PublishConflict, 422 { error: 'invalid', message } when the
 *                                        front matter fails the site schema or the path is not allowed.
 *   GET    /api/deploys/:correlation     DeployStatus
 *
 *   /api/comments/...                    Comment moderation: the endpoints and bodies are in shared/comments.ts
 *                                        ("Editor moderation API"). 503 { error: 'comments-not-configured' } on
 *                                        every one of them while COMMENTS_TABLES_URL is unset.
 */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif'] as const;

/** File attachments (POST /api/files): stored byte for byte, so the limit is higher than for images. */
export const MAX_FILE_BYTES = 50 * 1024 * 1024;

/**
 * Extensions accepted as attachments. No HTML, SVG, scripts that a browser runs, or executables: the
 * files are public on the storage account's domain. Text formats are served as text/plain.
 */
export const ATTACHMENT_EXTENSIONS = [
  'pdf',
  'zip',
  '7z',
  'gz',
  'tgz',
  'docx',
  'xlsx',
  'pptx',
  'txt',
  'md',
  'csv',
  'log',
  'json',
  'xml',
  'yaml',
  'yml',
  'ps1',
  'psm1',
  'psd1',
  'sh',
  'py',
  'bicep',
  'kql',
  'mp3',
  'mp4',
] as const;
export type AttachmentExtension = (typeof ATTACHMENT_EXTENSIONS)[number];

/** Lower-case extension of a file name if it is an accepted attachment type. */
export function attachmentExtension(fileName: string): AttachmentExtension | undefined {
  const ext = /\.([a-z0-9]+)$/i.exec(fileName)?.[1]?.toLowerCase();
  return (ATTACHMENT_EXTENSIONS as readonly string[]).includes(ext ?? '') ? (ext as AttachmentExtension) : undefined;
}

/** Why a file can't be attached (shown before uploading), or undefined when it can. */
export function attachmentProblem(file: { name: string; size: number }): string | undefined {
  if (!attachmentExtension(file.name)) {
    const ext = /\.([a-z0-9]+)$/i.exec(file.name)?.[1];
    return ext ? `.${ext.toLowerCase()} files can't be attached` : 'files without an extension can\'t be attached';
  }
  if (file.size > MAX_FILE_BYTES) return `larger than ${MAX_FILE_BYTES / 1024 / 1024} MB`;
  if (file.size === 0) return 'the file is empty';
  return undefined;
}
