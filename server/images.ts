import type { ContainerClient } from '@azure/storage-blob';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import sharp, { type Metadata, type OutputInfo } from 'sharp';
import { MAX_IMAGE_BYTES } from '@shared/api';
import type { ImageEntry, ImageListResponse, UploadedImage } from '@shared/types';
import type { AppEnv } from './auth';

/** Images wider than this are scaled down (aspect ratio kept). */
export const MAX_IMAGE_WIDTH = 2400;
export const IMAGE_CACHE_CONTROL = 'public, max-age=31536000, immutable';
export const DEV_IMAGES_PATH = '/api/dev-images';

type ImageFormat = 'jpeg' | 'png' | 'gif' | 'webp' | 'avif';

const FORMATS: Record<ImageFormat, { ext: string; contentType: string }> = {
  jpeg: { ext: 'jpg', contentType: 'image/jpeg' },
  png: { ext: 'png', contentType: 'image/png' },
  gif: { ext: 'gif', contentType: 'image/gif' },
  webp: { ext: 'webp', contentType: 'image/webp' },
  avif: { ext: 'avif', contentType: 'image/avif' },
};

export class UnsupportedImage extends Error {}

/** The format from the file's magic bytes. Anything else (SVG, HTML, HEIC, TIFF…) is undefined. */
export function sniffFormat(b: Uint8Array): ImageFormat | undefined {
  const ascii = (from: number, to: number) => Buffer.from(b.subarray(from, to)).toString('latin1');
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
  if (b.length >= 8 && ascii(0, 8) === '\x89PNG\r\n\x1a\n') return 'png';
  if (b.length >= 6 && (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a')) return 'gif';
  if (b.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'webp';
  if (b.length >= 16 && ascii(4, 8) === 'ftyp') {
    // ISO BMFF: major brand at 8, compatible brands from 16 to the end of the ftyp box.
    const end = Math.min(Buffer.from(b.buffer, b.byteOffset, b.length).readUInt32BE(0), b.length);
    const brands = [ascii(8, 12)];
    for (let i = 16; i + 4 <= end; i += 4) brands.push(ascii(i, i + 4));
    if (brands.includes('avif') || brands.includes('avis')) return 'avif';
  }
  return undefined;
}

export interface ProcessedImage {
  data: Buffer;
  format: ImageFormat;
  ext: string;
  contentType: string;
  width: number;
  height: number;
}

/**
 * Re-encode an upload: detect the real format from its bytes (the client's content
 * type is ignored), auto-orient, scale down to MAX_IMAGE_WIDTH, and drop every piece
 * of metadata (EXIF incl. GPS, XMP, IPTC, ICC: sharp writes none unless asked to).
 * The format is kept, and animated GIF/WebP stay animated.
 */
export async function processImage(input: Buffer): Promise<ProcessedImage> {
  const format = sniffFormat(input);
  if (!format) throw new UnsupportedImage('Only JPEG, PNG, GIF, WebP and AVIF images are accepted');

  const animated = format === 'gif' || format === 'webp';
  let meta: Metadata;
  try {
    meta = await sharp(input, { animated }).metadata();
  } catch {
    throw new UnsupportedImage('The image could not be read');
  }
  const decoded = format === 'avif' ? meta.format === 'heif' && meta.compression === 'av1' : meta.format === format;
  if (!decoded) throw new UnsupportedImage('The image content does not match its format');

  let img = sharp(input, { animated }).autoOrient().resize({ width: MAX_IMAGE_WIDTH, withoutEnlargement: true });
  switch (format) {
    case 'jpeg':
      img = img.jpeg({ quality: 85, mozjpeg: true });
      break;
    case 'png':
      img = img.png({ compressionLevel: 9 });
      break;
    case 'gif':
      img = img.gif();
      break;
    case 'webp':
      img = img.webp({ quality: 85 });
      break;
    case 'avif':
      img = img.avif({ quality: 60 });
      break;
  }
  let out: { data: Buffer; info: OutputInfo };
  try {
    out = await img.toBuffer({ resolveWithObject: true });
  } catch {
    throw new UnsupportedImage('The image could not be processed');
  }
  return {
    data: out.data,
    format,
    ...FORMATS[format],
    width: out.info.width,
    height: out.info.pageHeight ?? out.info.height,
  };
}

/** File base name to a URL-safe slug: ASCII letters and digits joined by hyphens. */
export function slugifyBase(name: string, fallback = 'image'): string {
  const s = name
    .replace(/\.(jpe?g|png|gif|webp|avif|heic|heif|svg|tiff?|bmp)$/i, '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
    .replace(/-+$/, '');
  return s || fallback;
}

/** yyyy/mm/ folder for a YYYY-MM-DD date (undefined if invalid), or the current UTC month. */
export function imageFolder(date: string | undefined, now: Date = new Date()): string | undefined {
  if (date === undefined || date === '') {
    return `${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}/`;
  }
  const m = /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.exec(date);
  return m ? `${m[1]}/${m[2]}/` : undefined;
}

/** Media-library prefixes: yyyy/ or yyyy/mm/. */
export const IMAGE_PREFIX = /^\d{4}\/(?:(?:0[1-9]|1[0-2])\/)?$/;

export interface PutOptions {
  /** Content-Disposition for the blob (file attachments); images have none. */
  contentDisposition?: string;
}

export interface ImageStore {
  /** Store the blob unless the name is taken. Returns false when it already exists. */
  putIfAbsent(name: string, data: Buffer, contentType: string, opts?: PutOptions): Promise<boolean>;
  list(prefix: string): Promise<Omit<ImageEntry, 'url'>[]>;
  url(name: string): string;
}

/** The public images container (production, or dev with DEV_AZURE_STORAGE=1). */
export class BlobImageStore implements ImageStore {
  constructor(
    private container: ContainerClient,
    private publicBase: string,
  ) {}

  async putIfAbsent(name: string, data: Buffer, contentType: string, opts: PutOptions = {}): Promise<boolean> {
    try {
      await this.container.getBlockBlobClient(name).uploadData(data, {
        blobHTTPHeaders: {
          blobContentType: contentType,
          blobCacheControl: IMAGE_CACHE_CONTROL,
          ...(opts.contentDisposition ? { blobContentDisposition: opts.contentDisposition } : {}),
        },
        conditions: { ifNoneMatch: '*' },
      });
      return true;
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode;
      if (status === 409 || status === 412) return false;
      throw err;
    }
  }

  async list(prefix: string) {
    const out: Omit<ImageEntry, 'url'>[] = [];
    for await (const b of this.container.listBlobsFlat({ prefix })) {
      out.push({
        name: b.name,
        bytes: b.properties.contentLength ?? 0,
        lastModified: b.properties.lastModified.toISOString(),
      });
    }
    return out;
  }

  url(name: string): string {
    return `${this.publicBase}/${name}`;
  }
}

/** In-memory images for dev without Azure: served by GET /api/dev-images/*. */
export class MemoryImageStore implements ImageStore {
  private images = new Map<string, { data: Buffer; contentType: string; contentDisposition?: string; lastModified: string }>();

  constructor(private now: () => Date = () => new Date()) {}

  async putIfAbsent(name: string, data: Buffer, contentType: string, opts: PutOptions = {}): Promise<boolean> {
    if (this.images.has(name)) return false;
    this.images.set(name, { data, contentType, contentDisposition: opts.contentDisposition, lastModified: this.now().toISOString() });
    return true;
  }

  async list(prefix: string) {
    return [...this.images]
      .filter(([name]) => name.startsWith(prefix))
      .map(([name, v]) => ({ name, bytes: v.data.length, lastModified: v.lastModified }));
  }

  get(name: string) {
    return this.images.get(name);
  }

  url(name: string): string {
    return `${DEV_IMAGES_PATH}/${name}`;
  }
}

/**
 * Store `data` as <stem>.<ext>, or <stem>-2.<ext>, <stem>-3.<ext>… when the name is taken. Never
 * overwrites: the final write is conditional, so a concurrent upload of the same name moves on.
 */
export async function putUnique(
  store: ImageStore,
  stem: string,
  ext: string,
  data: Buffer,
  contentType: string,
  opts: (name: string) => PutOptions = () => ({}),
): Promise<string> {
  const taken = new Set((await store.list(stem)).map((e) => e.name));
  for (let n = 1, tries = 0; tries < 20; n++) {
    const name = n === 1 ? `${stem}.${ext}` : `${stem}-${n}.${ext}`;
    if (taken.has(name)) continue;
    tries++;
    if (await store.putIfAbsent(name, data, contentType, opts(name))) return name;
  }
  throw new Error('Could not find a free name');
}

/** Process and store an upload under <yyyy>/<mm>/<base>[-n].<ext>, never overwriting. */
export async function uploadImage(
  store: ImageStore,
  input: Buffer,
  opts: { folder: string; baseName: string },
): Promise<UploadedImage> {
  const img = await processImage(input);
  const name = await putUnique(store, `${opts.folder}${slugifyBase(opts.baseName)}`, img.ext, img.data, img.contentType);
  return {
    url: store.url(name),
    name,
    width: img.width,
    height: img.height,
    bytes: img.data.length,
    contentType: img.contentType,
  };
}

/** /api/images routes. */
export function imageRoutes(store: ImageStore, now: () => Date = () => new Date()) {
  const r = new Hono<AppEnv>();
  const tooLarge = { error: 'too-large', message: `Images are limited to ${MAX_IMAGE_BYTES / 1024 / 1024} MB` };

  r.post(
    '/',
    // The multipart envelope adds a little to the file itself.
    bodyLimit({ maxSize: MAX_IMAGE_BYTES + 256 * 1024, onError: (c) => c.json(tooLarge, 413) }),
    async (c) => {
      const body = await c.req.parseBody().catch(() => undefined);
      const file = body?.file;
      if (!(file instanceof File)) return c.json({ error: 'invalid', message: 'Missing file field' }, 400);
      if (file.size > MAX_IMAGE_BYTES) return c.json(tooLarge, 413);

      const date = typeof body?.date === 'string' ? body.date : undefined;
      const folder = imageFolder(date, now());
      if (!folder) return c.json({ error: 'invalid', message: 'date must be YYYY-MM-DD' }, 400);
      const name = typeof body?.name === 'string' && body.name.trim() ? body.name : file.name;

      try {
        const uploaded = await uploadImage(store, Buffer.from(await file.arrayBuffer()), { folder, baseName: name });
        return c.json<UploadedImage>(uploaded);
      } catch (err) {
        if (err instanceof UnsupportedImage) return c.json({ error: 'unsupported-type', message: err.message }, 415);
        throw err;
      }
    },
  );

  r.get('/', async (c) => {
    const prefix = c.req.query('prefix') || imageFolder(undefined, now())!;
    if (!IMAGE_PREFIX.test(prefix)) return c.json({ error: 'invalid', message: 'prefix must be yyyy/ or yyyy/mm/' }, 400);
    const images = (await store.list(prefix))
      .map((e) => ({ ...e, url: store.url(e.name) }))
      .sort((a, b) => b.lastModified.localeCompare(a.lastModified) || a.name.localeCompare(b.name));
    c.header('Cache-Control', 'no-store');
    return c.json<ImageListResponse>({ prefix, images });
  });

  return r;
}

/** GET /api/dev-images/<name>: serves MemoryImageStore images and file attachments. Dev only. */
export function devImageRoutes(store: MemoryImageStore) {
  const r = new Hono<AppEnv>();
  r.get('/*', (c) => {
    const name = decodeURIComponent(c.req.path.slice(DEV_IMAGES_PATH.length + 1));
    const img = store.get(name);
    if (!img) return c.json({ error: 'not-found' }, 404);
    return c.body(new Uint8Array(img.data), 200, {
      'Content-Type': img.contentType,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...(img.contentDisposition ? { 'Content-Disposition': img.contentDisposition } : {}),
    });
  });
  return r;
}
