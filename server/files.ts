import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { attachmentExtension, MAX_FILE_BYTES, type AttachmentExtension } from '@shared/api';
import type { FileListResponse, UploadedFile } from '@shared/types';
import type { AppEnv } from './auth';
import { IMAGE_PREFIX, imageFolder, putUnique, slugifyBase, type ImageStore } from './images';

/**
 * File attachments (PDFs, archives, Office documents, scripts…) for notes. They live in the public
 * images container under files/<yyyy>/<mm>/, next to the images and with the same naming and
 * never-overwrite rules, but they are stored byte for byte.
 *
 * The files are public on the storage account's domain, so only an allowlist of extensions is
 * accepted, the content must match the extension, and the content type comes from the extension
 * (never from the client). Text formats are served as text/plain so a browser never renders them
 * as a page; archives and Office documents download.
 */

/** Blob folder inside the images container. */
export const FILES_FOLDER = 'files/';

type Check = (b: Buffer) => boolean;

const startsWith = (sig: number[] | string, at = 0): Check => {
  const bytes = typeof sig === 'string' ? Buffer.from(sig, 'latin1') : Buffer.from(sig);
  return (b) => b.length >= at + bytes.length && b.subarray(at, at + bytes.length).equals(bytes);
};
const anyOf = (...checks: Check[]): Check => (b) => checks.some((c) => c(b));

const utf8 = new TextDecoder('utf-8', { fatal: true });
/** UTF-8 text (an optional BOM is fine) with no NUL bytes. */
export const isText: Check = (b) => {
  if (b.includes(0)) return false;
  try {
    utf8.decode(b);
    return true;
  } catch {
    return false;
  }
};

const zip = startsWith('PK\x03\x04');
const emptyZip = startsWith('PK\x05\x06');

interface Kind {
  contentType: string;
  /** Shown in the browser (true) or downloaded. */
  inline: boolean;
  check: Check;
}

const text = (contentType = 'text/plain; charset=utf-8'): Kind => ({ contentType, inline: true, check: isText });

export const ATTACHMENT_KINDS: Record<AttachmentExtension, Kind> = {
  // %PDF- may follow a little junk; readers look in the first 1 KB.
  pdf: { contentType: 'application/pdf', inline: true, check: (b) => b.subarray(0, 1024).includes('%PDF-') },
  zip: { contentType: 'application/zip', inline: false, check: anyOf(zip, emptyZip) },
  '7z': { contentType: 'application/x-7z-compressed', inline: false, check: startsWith([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]) },
  gz: { contentType: 'application/gzip', inline: false, check: startsWith([0x1f, 0x8b]) },
  tgz: { contentType: 'application/gzip', inline: false, check: startsWith([0x1f, 0x8b]) },
  docx: { contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', inline: false, check: zip },
  xlsx: { contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', inline: false, check: zip },
  pptx: { contentType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', inline: false, check: zip },
  txt: text(),
  md: text(),
  csv: text('text/csv; charset=utf-8'),
  log: text(),
  json: text('application/json; charset=utf-8'),
  xml: text(),
  yaml: text(),
  yml: text(),
  ps1: text(),
  psm1: text(),
  psd1: text(),
  sh: text(),
  py: text(),
  bicep: text(),
  kql: text(),
  // ID3 tag, or an MPEG audio frame sync.
  mp3: { contentType: 'audio/mpeg', inline: true, check: anyOf(startsWith('ID3'), (b) => b.length >= 2 && b[0] === 0xff && (b[1]! & 0xe0) === 0xe0) },
  mp4: { contentType: 'video/mp4', inline: true, check: startsWith('ftyp', 4) },
};

export class UnsupportedFile extends Error {}

/** Base name and stored extension: report.final.pdf → report-final / pdf; logs.tar.gz → logs / tar.gz. */
export function fileNameParts(fileName: string, ext: AttachmentExtension): { base: string; ext: string } {
  const withoutExt = fileName.slice(0, fileName.length - ext.length - 1);
  if (ext === 'gz' && /\.tar$/i.test(withoutExt)) return { base: slugifyBase(withoutExt.slice(0, -4), 'file'), ext: 'tar.gz' };
  return { base: slugifyBase(withoutExt, 'file'), ext };
}

/** Store an attachment under files/<yyyy>/<mm>/<base>[-n].<ext>, never overwriting. */
export async function uploadFile(
  store: ImageStore,
  data: Buffer,
  opts: { folder: string; fileName: string; baseName?: string },
): Promise<UploadedFile> {
  const ext = attachmentExtension(opts.fileName);
  if (!ext) throw new UnsupportedFile(`.${opts.fileName.split('.').pop() ?? ''} files are not accepted as attachments`);
  const kind = ATTACHMENT_KINDS[ext];
  if (!kind.check(data)) throw new UnsupportedFile(`The file content does not look like a .${ext} file`);

  const parts = fileNameParts(opts.fileName, ext);
  const base = opts.baseName?.trim() ? slugifyBase(opts.baseName.replace(/\.[a-z0-9]{1,5}$/i, ''), 'file') : parts.base;
  const name = await putUnique(store, `${FILES_FOLDER}${opts.folder}${base}`, parts.ext, data, kind.contentType, (n) => ({
    // Slugified names are plain ASCII, safe inside the quotes.
    contentDisposition: `${kind.inline ? 'inline' : 'attachment'}; filename="${n.slice(n.lastIndexOf('/') + 1)}"`,
  }));
  return { url: store.url(name), name, bytes: data.length, contentType: kind.contentType };
}

/** /api/files routes. */
export function fileRoutes(store: ImageStore, now: () => Date = () => new Date()) {
  const r = new Hono<AppEnv>();
  const tooLarge = { error: 'too-large', message: `Files are limited to ${MAX_FILE_BYTES / 1024 / 1024} MB` };

  r.post(
    '/',
    bodyLimit({ maxSize: MAX_FILE_BYTES + 256 * 1024, onError: (c) => c.json(tooLarge, 413) }),
    async (c) => {
      const body = await c.req.parseBody().catch(() => undefined);
      const file = body?.file;
      if (!(file instanceof File)) return c.json({ error: 'invalid', message: 'Missing file field' }, 400);
      if (file.size > MAX_FILE_BYTES) return c.json(tooLarge, 413);
      if (file.size === 0) return c.json({ error: 'invalid', message: 'The file is empty' }, 400);

      const date = typeof body?.date === 'string' ? body.date : undefined;
      const folder = imageFolder(date, now());
      if (!folder) return c.json({ error: 'invalid', message: 'date must be YYYY-MM-DD' }, 400);
      const baseName = typeof body?.name === 'string' ? body.name : undefined;

      try {
        const uploaded = await uploadFile(store, Buffer.from(await file.arrayBuffer()), { folder, fileName: file.name, baseName });
        return c.json<UploadedFile>(uploaded);
      } catch (err) {
        if (err instanceof UnsupportedFile) return c.json({ error: 'unsupported-type', message: err.message }, 415);
        throw err;
      }
    },
  );

  r.get('/', async (c) => {
    const prefix = c.req.query('prefix') || imageFolder(undefined, now())!;
    if (!IMAGE_PREFIX.test(prefix)) return c.json({ error: 'invalid', message: 'prefix must be yyyy/ or yyyy/mm/' }, 400);
    const files = (await store.list(`${FILES_FOLDER}${prefix}`))
      .map((e) => ({ ...e, url: store.url(e.name) }))
      .sort((a, b) => b.lastModified.localeCompare(a.lastModified) || a.name.localeCompare(b.name));
    c.header('Cache-Control', 'no-store');
    return c.json<FileListResponse>({ prefix, files });
  });

  return r;
}
