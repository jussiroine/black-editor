import { describe, expect, it } from 'vitest';
import { relTime } from './format';

describe('relTime', () => {
  const now = Date.parse('2026-12-13T12:00:00Z');
  const ago = (s: number) => new Date(now - s * 1000).toISOString();
  it('reads like a person would say it', () => {
    expect(relTime(ago(10), now)).toBe('just now');
    expect(relTime(ago(60 * 12), now)).toBe('12 min ago');
    expect(relTime(ago(3600 * 3), now)).toBe('3 h ago');
    expect(relTime(ago(3600 * 30), now)).toBe('yesterday');
    expect(relTime(ago(86400 * 4), now)).toBe('4 days ago');
    expect(relTime('2026-11-01T12:00:00Z', now)).toBe('1 Nov 2026');
    expect(relTime('nope', now)).toBe('');
  });
});
