import { describe, expect, it } from 'vitest';
import { SPAM_REASONS, SPAM_THRESHOLD } from '../../shared/comments';
import { countLinks, isDisposableEmail, scoreComment, SPAM_WEIGHTS } from './spam';

const score = (body: string, extra: Partial<Parameters<typeof scoreComment>[0]> = {}) =>
  scoreComment({ name: 'Matti', email: '', body, ...extra });

describe('countLinks', () => {
  it('counts scheme, www and bare-domain links', () => {
    expect(countLinks('see https://example.com/a and www.example.org and example.net/path')).toBe(3);
  });
  it('ignores plain prose and .NET names', () => {
    expect(countLinks('I moved from ASP.NET to VB.NET, then asp.net core. Node.js too.')).toBe(0);
  });
  it('counts a subdomain once', () => {
    expect(countLinks('docs.learn.microsoft.com')).toBe(1);
  });
});

describe('scoreComment', () => {
  it('scores an ordinary comment zero', () => {
    const r = score('Thanks, this helped me fix the Intune enrolment issue we had last week.');
    expect(r).toEqual({ score: 0, reasons: [], isSpam: false });
  });

  it('does not flag a single link in a normal comment', () => {
    const r = score('There is a related write-up at https://learn.microsoft.com/en-us/entra/identity/ that covers the PIM side.');
    expect(r.isSpam).toBe(false);
    expect(r.score).toBeLessThan(SPAM_THRESHOLD);
  });

  it('does not flag two links in a normal comment', () => {
    const r = score('Compare https://example.com/a with https://example.org/b, the second is newer.');
    expect(r.score).toBe(SPAM_WEIGHTS.twoLinks);
    expect(r.reasons).toEqual([]);
    expect(r.isSpam).toBe(false);
  });

  it('notes many links without reaching the threshold at three', () => {
    const r = score('a https://a.com b https://b.com c https://c.com');
    expect(r.reasons).toContain('many-links');
    expect(r.score).toBe(SPAM_WEIGHTS.manyLinks);
    expect(r.isSpam).toBe(false);
  });

  it('flags a plain-text link dump', () => {
    const body = Array.from({ length: 6 }, (_, i) => `https://shop${i}.example.com/buy`).join('\n');
    const r = score(body);
    expect(r.reasons).toContain('many-links');
    expect(r.isSpam).toBe(true);
  });

  it('flags an HTML link dump', () => {
    const r = score('<a href="https://pills.example.com">cheap</a> <a href="https://casino.example.net">win</a>');
    expect(r.reasons).toContain('html');
    expect(r.isSpam).toBe(true);
  });

  it('flags a BBCode link dump', () => {
    const r = score('[url=https://a.example.com]a[/url] [url=https://b.example.com]b[/url] [url=https://c.example.com]c[/url]');
    expect(r.reasons).toEqual(expect.arrayContaining(['html', 'many-links']));
    expect(r.isSpam).toBe(true);
  });

  it('does not flag a single HTML link on its own', () => {
    const r = score('I wrote about this too: <a href="https://example.com/post">my post</a>. Curious what you think.');
    expect(r.reasons).toContain('html');
    expect(r.isSpam).toBe(false);
  });

  it('marks other markup lightly', () => {
    const r = score('This is <b>really</b> useful.');
    expect(r.reasons).toEqual(['html']);
    expect(r.score).toBe(SPAM_WEIGHTS.htmlOther);
  });

  it('does not treat a comparison as HTML', () => {
    expect(score('If x < 3 and y > 4 then it fails.').reasons).toEqual([]);
  });

  it('flags a domain in the name, and with a link it reaches the threshold', () => {
    expect(score('Nice', { name: 'cheap-seo.com' }).reasons).toContain('link-in-name');
    const r = score('Great article, more at https://cheap-seo.com/offer here.', { name: 'Best SEO cheap-seo.com' });
    expect(r.reasons).toEqual(expect.arrayContaining(['link-in-name', 'generic']));
    expect(r.isSpam).toBe(true);
  });

  it('flags blocked words on their own (whole words, case-insensitive)', () => {
    const r = score('Try our CASINO bonus today', { blockedWords: ['casino'] });
    expect(r.reasons).toEqual(['blocked-word']);
    expect(r.isSpam).toBe(true);
    expect(score('occasional casinos', { blockedWords: ['casino'] }).reasons).toEqual([]);
  });

  it('matches blocked phrases', () => {
    expect(score('Get your crypto airdrop now', { blockedWords: ['crypto airdrop'] }).reasons).toEqual(['blocked-word']);
  });

  it('notes shouting but does not flag it alone', () => {
    const r = score('THIS IS THE BEST THING I HAVE READ ALL YEAR, THANK YOU');
    expect(r.reasons).toEqual(['shouting']);
    expect(r.isSpam).toBe(false);
    expect(score('AKS, AVD and MDE: all good.').reasons).toEqual([]);
  });

  it('notes generic one-liners but not longer comments that start the same way', () => {
    expect(score('Great post!').reasons).toEqual(['generic']);
    expect(score('Thanks for sharing.').reasons).toEqual(['generic']);
    expect(score('Great post! It solved my conditional access loop: the exclusion group was missing the break-glass account.').reasons).toEqual([]);
  });

  it('notes throwaway email domains, including subdomains', () => {
    expect(score('Interesting take on this.', { email: 'x@mailinator.com' }).reasons).toEqual(['disposable-email']);
    expect(isDisposableEmail('x@eu.yopmail.com')).toBe(true);
    expect(isDisposableEmail('x@example.com')).toBe(false);
  });

  it('notes long runs of one character', () => {
    expect(score('Wowwwwwwwwwwwww nice').reasons).toContain('repeated-chars');
    expect(score('wow!!').reasons).toEqual([]);
  });

  it('stacks weak signals into spam', () => {
    const r = score('GREAT POST!!!!!!!!!!!! VISIT MY SITE NOW FOR MORE', { email: 'a@yopmail.com' });
    expect(r.reasons).toEqual(expect.arrayContaining(['shouting', 'disposable-email', 'repeated-chars']));
    expect(r.isSpam).toBe(true);
  });

  it('only uses reason codes from the contract', () => {
    const r = score('[b]x[/b] https://a.com https://b.com https://c.com AAAAAAAAAAAAAAAAAAAAAAAAAA', {
      name: 'x.com',
      email: 'a@mailinator.com',
      blockedWords: ['x'],
    });
    for (const reason of r.reasons) expect(Object.keys(SPAM_REASONS)).toContain(reason);
  });
});
