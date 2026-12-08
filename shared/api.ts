/** Request header every mutating /api call must carry (CSRF defence). */
export const CSRF_HEADER = 'X-Requested-With';
export const CSRF_VALUE = 'black-editor';

/** Error code the API returns (503) until the GitHub App is created and installed. */
export const ERR_GITHUB_APP_NOT_CONFIGURED = 'github-app-not-configured';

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
 *   POST   /api/publish                  PublishRequest → PublishResult
 *                                        409 PublishConflict, 422 { error: 'invalid', message } when the
 *                                        front matter fails the site schema or the path is not allowed.
 *   GET    /api/deploys/:correlation     DeployStatus
 */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif'] as const;
