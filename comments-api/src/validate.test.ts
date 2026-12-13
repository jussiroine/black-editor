import { describe, expect, it } from 'vitest';
import { LIMITS } from '../../shared/comments';
import { charLength, validateSubmission } from './validate';

const base = { name: 'Matti', body: 'Good point about PIM.', turnstileToken: 'tok' };

describe('validateSubmission', () => {
  it('accepts a minimal submission and cleans it', () => {
    const r = validateSubmission({ ...base, name: '  Matti \t Meikäläinen ', body: '\r\nLine one\r\nLine two\r\n', email: ' Matti@Example.FI ' });
    expect(r).toEqual({
      ok: true,
      value: { name: 'Matti Meikäläinen', email: 'matti@example.fi', body: 'Line one\nLine two', turnstileToken: 'tok' },
    });
  });

  it('treats a missing or empty email as none', () => {
    expect(validateSubmission(base)).toMatchObject({ ok: true, value: { email: '' } });
    expect(validateSubmission({ ...base, email: '' })).toMatchObject({ ok: true, value: { email: '' } });
    expect(validateSubmission({ ...base, email: null })).toMatchObject({ ok: true, value: { email: '' } });
  });

  it('requires a name', () => {
    expect(validateSubmission({ ...base, name: '   ' })).toEqual({ ok: false, fields: { name: expect.any(String) } });
    expect(validateSubmission({ body: base.body })).toEqual({ ok: false, fields: { name: expect.any(String) } });
    expect(validateSubmission({ ...base, name: 42 })).toMatchObject({ ok: false, fields: { name: expect.any(String) } });
  });

  it('caps the name length in characters', () => {
    expect(validateSubmission({ ...base, name: 'ä'.repeat(LIMITS.nameMax) }).ok).toBe(true);
    expect(validateSubmission({ ...base, name: 'a'.repeat(LIMITS.nameMax + 1) })).toMatchObject({ ok: false, fields: { name: expect.stringContaining('40') } });
  });

  it('strips bidi and zero-width characters from the name', () => {
    expect(validateSubmission({ ...base, name: 'Ma‮tti​' })).toMatchObject({ ok: true, value: { name: 'Matti' } });
  });

  it('rejects malformed email addresses', () => {
    for (const email of ['matti', 'matti@', '@example.com', 'matti@example', 'a b@example.com', 'm@exa_mple.com']) {
      expect(validateSubmission({ ...base, email }), email).toEqual({ ok: false, fields: { email: expect.any(String) } });
    }
    expect(validateSubmission({ ...base, email: 5 })).toMatchObject({ ok: false, fields: { email: expect.any(String) } });
  });

  it('rejects an email over the limit', () => {
    const email = `${'a'.repeat(64)}@${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(60)}.${'e'.repeat(10)}.com`;
    expect(email.length).toBeGreaterThan(LIMITS.emailMax);
    expect(validateSubmission({ ...base, email })).toMatchObject({ ok: false, fields: { email: expect.stringContaining('too long') } });
  });

  it('enforces body length', () => {
    expect(validateSubmission({ ...base, body: ' x ' })).toMatchObject({ ok: false, fields: { body: expect.any(String) } });
    expect(validateSubmission({ ...base, body: 'ok' }).ok).toBe(true);
    expect(validateSubmission({ ...base, body: 'x'.repeat(LIMITS.bodyMax) }).ok).toBe(true);
    expect(validateSubmission({ ...base, body: 'x'.repeat(LIMITS.bodyMax + 1) })).toMatchObject({ ok: false, fields: { body: expect.stringContaining('4,000') } });
  });

  it('reports every bad field at once', () => {
    const r = validateSubmission({ name: '', email: 'nope', body: '' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(Object.keys(r.fields).sort()).toEqual(['body', 'email', 'name']);
  });

  it('removes control characters but keeps newlines and tabs', () => {
    expect(validateSubmission({ ...base, body: 'a\u0000b\tc\nd\u0007' })).toMatchObject({ ok: true, value: { body: 'ab\tc\nd' } });
  });

  it('drops an oversized Turnstile token (siteverify will then refuse it)', () => {
    expect(validateSubmission({ ...base, turnstileToken: 'x'.repeat(3000) })).toMatchObject({ ok: true, value: { turnstileToken: '' } });
  });

  it('counts code points, not UTF-16 units', () => {
    expect(charLength('👍👍')).toBe(2);
  });
});
