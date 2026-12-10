import type { ContainerClient } from '@azure/storage-blob';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { ATTACHMENT_EXTENSIONS, attachmentExtension, CSRF_HEADER, CSRF_VALUE, MAX_FILE_BYTES } from '@shared/api';
import type { FileListResponse, UploadedFile } from '@shared/types';
import { createApp } from './app';
import { loadConfig } from './config';
import { MemoryDraftStore } from './drafts';
import { ATTACHMENT_KINDS, fileNameParts, fileRoutes, isText, uploadFile, UnsupportedFile } from './files';
import type { GitHubProvider } from './github';
import { BlobImageStore, IMAGE_CACHE_CONTROL, MemoryImageStore } from './images';

const now = () => new Date('2026-12-08T12:00:00Z');
const PDF = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');
const ZIP = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), Buffer.alloc(30)]);
const HTML = Buffer.from('<!doctype html><html><body><script>alert(1)</script></body></html>');

function upload(app: Hono, data: Buffer | Uint8Array, fileName: string, fields: Record<string, string> = {}) {
  const form = new FormData();
  form.set('file', new Blob([new Uint8Array(data)]), fileName);
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  return app.request('/api/files', { method: 'POST', body: form, headers: { [CSRF_HEADER]: CSRF_VALUE } });
}

describe('attachment types', () => {
  it('has a content check and type for every accepted extension', () => {
    for (const ext of ATTACHMENT_EXTENSIONS) expect(ATTACHMENT_KINDS[ext]).toBeDefined();
  });

  it('accepts listed extensions case-insensitively and nothing else', () => {
    expect(attachmentExtension('Report.PDF')).toBe('pdf');
    expect(attachmentExtension('deploy.ps1')).toBe('ps1');
    for (const bad of ['page.html', 'x.htm', 'logo.svg', 'run.exe', 'a.js', 'setup.msi', 'noext', 'x.pdf.html']) {
      expect(attachmentExtension(bad)).toBeUndefined();
    }
  });

  it('checks the content against the extension', () => {
    expect(ATTACHMENT_KINDS.pdf.check(PDF)).toBe(true);
    expect(ATTACHMENT_KINDS.pdf.check(HTML)).toBe(false);
    expect(ATTACHMENT_KINDS.docx.check(ZIP)).toBe(true);
    expect(ATTACHMENT_KINDS.docx.check(PDF)).toBe(false);
    expect(ATTACHMENT_KINDS.mp4.check(Buffer.from('\0\0\0\x20ftypisom', 'latin1'))).toBe(true);
    expect(isText(Buffer.from('Write-Host "hei" # ä'))).toBe(true);
    expect(isText(Buffer.from([0x68, 0x00, 0x69]))).toBe(false);
    expect(isText(Buffer.from([0xc3, 0x28]))).toBe(false);
  });

  it('serves text, even HTML in a .txt, as text/plain', () => {
    expect(ATTACHMENT_KINDS.txt).toMatchObject({ contentType: 'text/plain; charset=utf-8', inline: true });
    expect(ATTACHMENT_KINDS.xml.contentType).toBe('text/plain; charset=utf-8');
    expect(ATTACHMENT_KINDS.txt.check(HTML)).toBe(true);
  });

  it('splits names into a slug and the stored extension', () => {
    expect(fileNameParts('Q4 Report.final.PDF', 'pdf')).toEqual({ base: 'q4-report-final', ext: 'pdf' });
    expect(fileNameParts('logs.tar.gz', 'gz')).toEqual({ base: 'logs', ext: 'tar.gz' });
    expect(fileNameParts('ääkköset.txt', 'txt')).toEqual({ base: 'aakkoset', ext: 'txt' });
    expect(fileNameParts('...pdf', 'pdf')).toEqual({ base: 'file', ext: 'pdf' });
  });
});

describe('uploadFile', () => {
  it('stores byte for byte under files/<yyyy>/<mm>/ with a disposition, never overwriting', async () => {
    const store = new MemoryImageStore(now);
    const a = await uploadFile(store, PDF, { folder: '2026/12/', fileName: 'Slides.pdf' });
    const b = await uploadFile(store, PDF, { folder: '2026/12/', fileName: 'slides.pdf' });
    expect(a).toEqual({ url: '/api/dev-images/files/2026/12/slides.pdf', name: 'files/2026/12/slides.pdf', bytes: PDF.length, contentType: 'application/pdf' });
    expect(b.name).toBe('files/2026/12/slides-2.pdf');
    expect(store.get(a.name)).toMatchObject({ data: PDF, contentDisposition: 'inline; filename="slides.pdf"' });

    const z = await uploadFile(store, ZIP, { folder: '2026/12/', fileName: 'scripts.zip', baseName: 'Lab scripts' });
    expect(z.name).toBe('files/2026/12/lab-scripts.zip');
    expect(store.get(z.name)?.contentDisposition).toBe('attachment; filename="lab-scripts.zip"');
  });

  it('rejects unknown extensions and mismatched content', async () => {
    const store = new MemoryImageStore(now);
    await expect(uploadFile(store, HTML, { folder: '2026/12/', fileName: 'x.html' })).rejects.toBeInstanceOf(UnsupportedFile);
    await expect(uploadFile(store, HTML, { folder: '2026/12/', fileName: 'x.pdf' })).rejects.toBeInstanceOf(UnsupportedFile);
    await expect(uploadFile(store, PDF, { folder: '2026/12/', fileName: 'x.zip' })).rejects.toBeInstanceOf(UnsupportedFile);
  });
});

describe('/api/files', () => {
  it('uploads into the dated folder', async () => {
    const app = new Hono().route('/api/files', fileRoutes(new MemoryImageStore(now), now));
    const res = await upload(app, PDF, 'Handout.pdf', { date: '2025-03-14' });
    expect(res.status).toBe(200);
    expect((await res.json()) as UploadedFile).toMatchObject({ name: 'files/2025/03/handout.pdf', contentType: 'application/pdf' });
    const today = (await (await upload(app, Buffer.from('hello'), 'notes.md')).json()) as UploadedFile;
    expect(today.name).toBe('files/2026/12/notes.md');
  });

  it('415s HTML, SVG and executables, and content that does not match', async () => {
    const app = new Hono().route('/api/files', fileRoutes(new MemoryImageStore(now), now));
    for (const name of ['x.html', 'logo.svg', 'tool.exe']) {
      const res = await upload(app, HTML, name);
      expect(res.status).toBe(415);
      expect(((await res.json()) as { error: string }).error).toBe('unsupported-type');
    }
    expect((await upload(app, HTML, 'x.pdf')).status).toBe(415);
  });

  it('413s files over the limit and 400s empty files, missing files and bad dates', async () => {
    const app = new Hono().route('/api/files', fileRoutes(new MemoryImageStore(now), now));
    expect((await upload(app, new Uint8Array(MAX_FILE_BYTES + 1), 'big.zip')).status).toBe(413);
    expect((await upload(app, new Uint8Array(0), 'empty.txt')).status).toBe(400);
    expect((await upload(app, PDF, 'x.pdf', { date: '2026/12/08' })).status).toBe(400);
    const form = new FormData();
    form.set('name', 'x');
    expect((await app.request('/api/files', { method: 'POST', body: form })).status).toBe(400);
  });

  it('lists only files, newest first, and validates the prefix', async () => {
    let t = Date.parse('2026-12-01T00:00:00Z');
    const store = new MemoryImageStore(() => new Date((t += 60_000)));
    const app = new Hono().route('/api/files', fileRoutes(store, now));
    await store.putIfAbsent('2026/12/photo.png', Buffer.from('1'), 'image/png');
    await store.putIfAbsent('files/2026/12/a.pdf', Buffer.from('1'), 'application/pdf');
    await store.putIfAbsent('files/2026/12/b.zip', Buffer.from('22'), 'application/zip');
    await store.putIfAbsent('files/2026/11/c.txt', Buffer.from('3'), 'text/plain');

    const list = (await (await app.request('/api/files')).json()) as FileListResponse;
    expect(list.prefix).toBe('2026/12/');
    expect(list.files.map((f) => f.name)).toEqual(['files/2026/12/b.zip', 'files/2026/12/a.pdf']);
    expect(list.files[0]).toMatchObject({ url: '/api/dev-images/files/2026/12/b.zip', bytes: 2 });
    expect(((await (await app.request('/api/files?prefix=2026/')).json()) as FileListResponse).files).toHaveLength(3);
    for (const bad of ['files/2026/', '../', '2026/13/']) {
      expect((await app.request(`/api/files?prefix=${encodeURIComponent(bad)}`)).status).toBe(400);
    }
  });

  it('is wired into the app and served in dev with its disposition', async () => {
    const app = createApp({
      cfg: loadConfig({ DEV_USER_OID: 'me' }),
      secrets: { get: async () => undefined, set: async () => {} },
      github: {} as GitHubProvider,
      drafts: new MemoryDraftStore(),
      images: new MemoryImageStore(),
      version: 'test',
    });
    const res = await upload(app as unknown as Hono, ZIP, 'bundle.zip');
    expect(res.status).toBe(200);
    const got = await app.request(((await res.json()) as UploadedFile).url);
    expect(got.status).toBe(200);
    expect(got.headers.get('Content-Type')).toBe('application/zip');
    expect(got.headers.get('Content-Disposition')).toBe('attachment; filename="bundle.zip"');
    expect(got.headers.get('X-Content-Type-Options')).toBe('nosniff');
  });
});

describe('BlobImageStore with a disposition', () => {
  it('sets Content-Disposition alongside the cache headers', async () => {
    const calls: unknown[] = [];
    const container = {
      getBlockBlobClient: () => ({ uploadData: async (_d: Buffer, opts: unknown) => void calls.push(opts) }),
    } as unknown as ContainerClient;
    const store = new BlobImageStore(container, 'https://acct.blob.core.windows.net/img');
    await store.putIfAbsent('files/2026/12/a.pdf', PDF, 'application/pdf', { contentDisposition: 'inline; filename="a.pdf"' });
    expect(calls[0]).toEqual({
      blobHTTPHeaders: { blobContentType: 'application/pdf', blobCacheControl: IMAGE_CACHE_CONTROL, blobContentDisposition: 'inline; filename="a.pdf"' },
      conditions: { ifNoneMatch: '*' },
    });
  });
});
