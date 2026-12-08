import type { ContainerClient } from '@azure/storage-blob';
import { Hono } from 'hono';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { CSRF_HEADER, CSRF_VALUE, MAX_IMAGE_BYTES } from '@shared/api';
import type { ImageListResponse, UploadedImage } from '@shared/types';
import { createApp } from './app';
import { loadConfig } from './config';
import { MemoryDraftStore } from './drafts';
import type { GitHubProvider } from './github';
import {
  BlobImageStore,
  IMAGE_CACHE_CONTROL,
  imageFolder,
  imageRoutes,
  MemoryImageStore,
  processImage,
  slugifyBase,
  sniffFormat,
  UnsupportedImage,
} from './images';

const red = { r: 200, g: 20, b: 20 };
const solid = (width: number, height: number) => sharp({ create: { width, height, channels: 3, background: red } });

/** A JPEG carrying EXIF with a GPS position and a marker string. */
const jpegWithExif = () =>
  solid(3000, 100)
    .jpeg()
    .withExif({
      IFD0: { Copyright: 'SECRET-MARKER', Make: 'TestCam' },
      IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '60/1 10/1 0/1', GPSLongitudeRef: 'E', GPSLongitude: '24/1 56/1 0/1' },
    })
    .toBuffer();

/** An animated image with `pages` frames of width x pageHeight. */
async function animated(format: 'gif' | 'webp', width: number, pageHeight: number, pages = 3) {
  const raw = Buffer.alloc(width * pageHeight * pages * 4);
  for (let i = 0; i < raw.length; i += 4) {
    raw[i] = Math.floor(i / 4 / width / pageHeight) * 100;
    raw[i + 3] = 255;
  }
  return sharp(raw, { raw: { width, height: pageHeight * pages, channels: 4, pageHeight } })[format]().toBuffer();
}

const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>alert(1)</script></svg>');
const HTML = Buffer.from('<!doctype html><html><body><script>alert(1)</script></body></html>');

describe('processImage', () => {
  it('strips EXIF (and GPS) and scales down to 2400 px wide', async () => {
    const input = await jpegWithExif();
    expect((await sharp(input).metadata()).exif).toBeDefined();
    const out = await processImage(input);
    const meta = await sharp(out.data).metadata();
    expect(meta.exif).toBeUndefined();
    expect(meta.xmp).toBeUndefined();
    expect(meta.iptc).toBeUndefined();
    expect(meta.icc).toBeUndefined();
    expect(out.data.includes(Buffer.from('SECRET-MARKER'))).toBe(false);
    expect(out.data.includes(Buffer.from('TestCam'))).toBe(false);
    expect(out).toMatchObject({ format: 'jpeg', ext: 'jpg', contentType: 'image/jpeg', width: 2400, height: 80 });
    expect([meta.width, meta.height]).toEqual([2400, 80]);
  });

  it('does not enlarge small images and keeps PNG as PNG', async () => {
    const out = await processImage(await solid(300, 200).png().toBuffer());
    expect(out).toMatchObject({ format: 'png', contentType: 'image/png', width: 300, height: 200 });
    expect((await sharp(out.data).metadata()).format).toBe('png');
  });

  it('applies the EXIF orientation, then drops it', async () => {
    const input = await solid(40, 20).jpeg().withMetadata({ orientation: 6 }).toBuffer();
    const out = await processImage(input);
    expect([out.width, out.height]).toEqual([20, 40]);
    expect((await sharp(out.data).metadata()).orientation).toBeUndefined();
  });

  it.each(['gif', 'webp'] as const)('keeps an animated %s animated', async (format) => {
    const out = await processImage(await animated(format, 3000, 30));
    const meta = await sharp(out.data, { animated: true }).metadata();
    expect(out.format).toBe(format);
    expect(meta.pages).toBe(3);
    expect([out.width, out.height]).toEqual([2400, 24]);
  });

  it('accepts AVIF', async () => {
    const out = await processImage(await solid(10, 10).avif().toBuffer());
    expect(out).toMatchObject({ format: 'avif', ext: 'avif', contentType: 'image/avif' });
  });

  it('rejects SVG, HTML, TIFF and junk by their bytes', async () => {
    for (const b of [SVG, HTML, await solid(10, 10).tiff().toBuffer(), Buffer.from('hello')]) {
      await expect(processImage(b)).rejects.toBeInstanceOf(UnsupportedImage);
    }
  });

  it('rejects a file whose magic bytes lie', async () => {
    const fake = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), HTML]);
    expect(sniffFormat(fake)).toBe('jpeg');
    await expect(processImage(fake)).rejects.toBeInstanceOf(UnsupportedImage);
  });
});

describe('naming helpers', () => {
  it('slugifies base names', () => {
    expect(slugifyBase('Ääkkönen Photo (1).JPG')).toBe('aakkonen-photo-1');
    expect(slugifyBase('Screenshot 2026-12-08 at 10.00.00.png')).toBe('screenshot-2026-12-08-at-10-00-00');
    expect(slugifyBase('!!!.png')).toBe('image');
    expect(slugifyBase('')).toBe('image');
  });
  it('picks the folder from the date or the current UTC month', () => {
    expect(imageFolder('2024-03-31')).toBe('2024/03/');
    expect(imageFolder(undefined, new Date('2026-01-31T23:30:00Z'))).toBe('2026/01/');
    expect(imageFolder('2024-13-01')).toBeUndefined();
    expect(imageFolder('../x')).toBeUndefined();
  });
});

function upload(app: Hono, file: Blob, fields: Record<string, string> = {}, fileName = 'photo.jpg') {
  const form = new FormData();
  form.set('file', file, fileName);
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  return app.request('/api/images', { method: 'POST', body: form, headers: { [CSRF_HEADER]: CSRF_VALUE } });
}

describe('image routes', () => {
  const now = () => new Date('2026-12-08T12:00:00Z');

  it('uploads with a slugified name and never overwrites (-2, -3…)', async () => {
    const store = new MemoryImageStore(now);
    const app = new Hono().route('/api/images', imageRoutes(store, now));
    const jpeg = new Blob([new Uint8Array(await solid(50, 40).jpeg().toBuffer())], { type: 'image/jpeg' });

    const a = (await (await upload(app, jpeg, {}, 'My Photo.jpeg')).json()) as UploadedImage;
    expect(a).toMatchObject({ name: '2026/12/my-photo.jpg', url: '/api/dev-images/2026/12/my-photo.jpg', width: 50, height: 40, contentType: 'image/jpeg' });
    expect(a.bytes).toBeGreaterThan(0);

    const b = (await (await upload(app, jpeg, {}, 'My Photo.jpeg')).json()) as UploadedImage;
    expect(b.name).toBe('2026/12/my-photo-2.jpg');

    await store.putIfAbsent('2026/12/my-photo-3.jpg', Buffer.from('x'), 'image/jpeg');
    const c = (await (await upload(app, jpeg, {}, 'My Photo.jpeg')).json()) as UploadedImage;
    expect(c.name).toBe('2026/12/my-photo-4.jpg');

    const d = (await (await upload(app, jpeg, { name: 'Cover Art', date: '2025-02-14' })).json()) as UploadedImage;
    expect(d.name).toBe('2025/02/cover-art.jpg');
  });

  it('ignores the client content type and file extension', async () => {
    const app = new Hono().route('/api/images', imageRoutes(new MemoryImageStore(now), now));
    const png = new Blob([new Uint8Array(await solid(10, 10).png().toBuffer())], { type: 'image/jpeg' });
    const res = (await (await upload(app, png, {}, 'x.jpg')).json()) as UploadedImage;
    expect(res).toMatchObject({ name: '2026/12/x.png', contentType: 'image/png' });
  });

  it('415s SVG and HTML, even when labelled as images', async () => {
    const app = new Hono().route('/api/images', imageRoutes(new MemoryImageStore(now), now));
    const svg = await upload(app, new Blob([SVG], { type: 'image/png' }), {}, 'logo.png');
    expect(svg.status).toBe(415);
    expect(((await svg.json()) as { error: string }).error).toBe('unsupported-type');
    expect((await upload(app, new Blob([HTML], { type: 'image/jpeg' }), {}, 'x.jpg')).status).toBe(415);
  });

  it('413s files over the limit', async () => {
    const app = new Hono().route('/api/images', imageRoutes(new MemoryImageStore(now), now));
    const res = await upload(app, new Blob([new Uint8Array(MAX_IMAGE_BYTES + 1)], { type: 'image/jpeg' }));
    expect(res.status).toBe(413);
  });

  it('400s without a file or with a bad date', async () => {
    const app = new Hono().route('/api/images', imageRoutes(new MemoryImageStore(now), now));
    const form = new FormData();
    form.set('name', 'x');
    expect((await app.request('/api/images', { method: 'POST', body: form })).status).toBe(400);
    const jpeg = new Blob([new Uint8Array(await solid(5, 5).jpeg().toBuffer())]);
    expect((await upload(app, jpeg, { date: '2026/12/08' })).status).toBe(400);
  });

  it('lists a month newest first, defaulting to the current month, and validates the prefix', async () => {
    let t = Date.parse('2026-12-01T00:00:00Z');
    const store = new MemoryImageStore(() => new Date((t += 60_000)));
    const app = new Hono().route('/api/images', imageRoutes(store, now));
    await store.putIfAbsent('2026/12/a.png', Buffer.from('1'), 'image/png');
    await store.putIfAbsent('2026/12/b.png', Buffer.from('22'), 'image/png');
    await store.putIfAbsent('2026/11/c.png', Buffer.from('3'), 'image/png');

    const list = (await (await app.request('/api/images')).json()) as ImageListResponse;
    expect(list.prefix).toBe('2026/12/');
    expect(list.images.map((i) => i.name)).toEqual(['2026/12/b.png', '2026/12/a.png']);
    expect(list.images[0]).toMatchObject({ url: '/api/dev-images/2026/12/b.png', bytes: 2 });

    const year = (await (await app.request('/api/images?prefix=2026/')).json()) as ImageListResponse;
    expect(year.images).toHaveLength(3);
    for (const bad of ['2026/12', '../', '2026/13/', 'x']) {
      expect((await app.request(`/api/images?prefix=${encodeURIComponent(bad)}`)).status).toBe(400);
    }
  });
});

describe('dev images through createApp', () => {
  const images = new MemoryImageStore();
  const base = {
    secrets: { get: async () => undefined, set: async () => {} },
    github: {} as GitHubProvider,
    drafts: new MemoryDraftStore(),
    images,
    version: 'test',
  };

  it('serves memory images in dev', async () => {
    const app = createApp({ ...base, cfg: loadConfig({ DEV_USER_OID: 'me' }) });
    const res = await upload(app as unknown as Hono, new Blob([new Uint8Array(await solid(8, 8).png().toBuffer())]), {}, 'dot.png');
    const img = (await res.json()) as UploadedImage;
    const got = await app.request(img.url);
    expect(got.status).toBe(200);
    expect(got.headers.get('Content-Type')).toBe('image/png');
    expect((await app.request('/api/dev-images/2026/01/none.png')).status).toBe(404);
  });
});

describe('BlobImageStore', () => {
  it('uploads with cache headers only if absent, and builds public URLs', async () => {
    const calls: { name: string; opts: unknown }[] = [];
    const existing = new Set(['2026/12/taken.png']);
    const container = {
      getBlockBlobClient: (name: string) => ({
        uploadData: async (_data: Buffer, opts: unknown) => {
          calls.push({ name, opts });
          if (existing.has(name)) throw Object.assign(new Error('BlobAlreadyExists'), { statusCode: 409 });
        },
      }),
    } as unknown as ContainerClient;
    const store = new BlobImageStore(container, 'https://acct.blob.core.windows.net/img');
    expect(await store.putIfAbsent('2026/12/taken.png', Buffer.from('x'), 'image/png')).toBe(false);
    expect(await store.putIfAbsent('2026/12/new.png', Buffer.from('x'), 'image/png')).toBe(true);
    expect(calls[1]).toEqual({
      name: '2026/12/new.png',
      opts: {
        blobHTTPHeaders: { blobContentType: 'image/png', blobCacheControl: IMAGE_CACHE_CONTROL },
        conditions: { ifNoneMatch: '*' },
      },
    });
    expect(store.url('2026/12/new.png')).toBe('https://acct.blob.core.windows.net/img/2026/12/new.png');
  });
});
