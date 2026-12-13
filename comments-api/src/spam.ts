/**
 * Content score for a new comment. Pure: no I/O. A score at or above SPAM_THRESHOLD sends the comment to
 * the Likely spam tab instead of the Inbox; nothing here rejects a comment outright.
 *
 * Weights are tuned so that one ordinary signal never reaches the threshold on its own (a single link, a
 * short "thanks!", one shouted sentence), while the shapes spam actually takes do: HTML or BBCode links
 * (a link dump), three or more links, a domain in the name with a link in the body, a blocked word.
 */
import { SPAM_THRESHOLD, type SpamReason } from '../../shared/comments';

export interface SpamInput {
  name: string;
  /** Lower-cased, or empty. */
  email: string;
  body: string;
  /** Lower-cased blocked words and phrases from the Guards table. */
  blockedWords?: readonly string[];
}

export interface SpamResult {
  score: number;
  reasons: SpamReason[];
  isSpam: boolean;
}

export const SPAM_WEIGHTS = {
  /** Two links. Not a reason on its own; noted in the score only. */
  twoLinks: 1,
  /** Three links, plus one per further link up to manyLinksMax. */
  manyLinks: 3,
  manyLinksMax: 6,
  linkInName: 3,
  /** Markup that makes a link: <a href>, [url], [link]. */
  htmlLink: 4,
  /** Other tags (<b>, [img], <script>...). Plain text is all the site renders. */
  htmlOther: 2,
  blockedWord: SPAM_THRESHOLD,
  shouting: 2,
  generic: 2,
  disposableEmail: 2,
  repeatedChars: 1,
} as const;

/** Small built-in list of throwaway mailbox domains. */
export const DISPOSABLE_DOMAINS: ReadonlySet<string> = new Set([
  '10minutemail.com',
  '20minutemail.com',
  'discard.email',
  'dispostable.com',
  'emailondeck.com',
  'fakeinbox.com',
  'getairmail.com',
  'getnada.com',
  'guerrillamail.com',
  'guerrillamail.net',
  'guerrillamailblock.com',
  'grr.la',
  'inboxkitten.com',
  'maildrop.cc',
  'mailinator.com',
  'mailnesia.com',
  'mintemail.com',
  'moakt.com',
  'mohmal.com',
  'mytemp.email',
  'sharklasers.com',
  'spamgourmet.com',
  'temp-mail.org',
  'tempmail.com',
  'tempmail.dev',
  'tempmailo.com',
  'tempr.email',
  'throwawaymail.com',
  'trashmail.com',
  'yopmail.com',
  'yopmail.net',
]);

// A URL with a scheme or a www. host.
const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>"'\]\[)]+/gi;
// A bare domain with a common TLD, optionally with a path. The TLD must be lower case, so ASP.NET and
// VB.NET (this is a Microsoft blog) don't count; the .NET family is also excluded in lower case.
const BARE_DOMAIN_RE =
  /\b(?<!\.)(?!(?:asp|vb|ado)\.net\b)[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.(?:com|net|org|info|biz|xyz|top|ru|cn|io|co|shop|site|online|store|club|vip|live|link|click|pro|me|us|uk|in)\b(?:\/[^\s<>"']*)?/g;
const HTML_LINK_RE = /<a\s[^>]*href\s*=|\[url[\]=]|\[link[\]=]/i;
const HTML_TAG_RE = /<\/?[a-z][a-z0-9]*(?:\s[^<>]*)?\/?>|\[\/?(?:b|i|u|img|url|link|color|size|quote|code)(?:=[^\]]*)?\]/i;
const REPEATED_RE = /(\S)\1{9,}/u;

const GENERIC_PHRASES = [
  'awesome post',
  'awesome article',
  'great post',
  'great article',
  'great blog',
  'great content',
  'great info',
  'great information',
  'great job',
  'good post',
  'good article',
  'good job',
  'good work',
  'keep it up',
  'keep up the good work',
  'nice post',
  'nice article',
  'nice blog',
  'nice info',
  'thanks for sharing',
  'thank you for sharing',
  'thanks for the info',
  'thanks for this post',
  'very informative',
  'very helpful',
  'very nice',
  'very useful',
  'informative post',
  'helpful article',
  'i like this post',
  'i really like this',
  'well written',
];

/** Links in a text: scheme or www. URLs, plus bare domains such as example.com/path. */
export function countLinks(text: string): number {
  const withScheme = text.match(URL_RE) ?? [];
  const rest = text.replace(URL_RE, ' ');
  const bare = rest.match(BARE_DOMAIN_RE) ?? [];
  return withScheme.length + bare.length;
}

function hasDomain(text: string): boolean {
  return countLinks(text) > 0;
}

function normalise(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim();
}

function isGeneric(body: string): boolean {
  const text = normalise(body.replace(URL_RE, ' '))
    .replace(/[^\p{L}\p{N}\s']/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text || text.length > 80) return false;
  return GENERIC_PHRASES.some((phrase) => text === phrase || text.startsWith(`${phrase} `) || text.endsWith(` ${phrase}`));
}

function isShouting(body: string): boolean {
  const letters = body.replace(URL_RE, '').match(/\p{L}/gu) ?? [];
  if (letters.length < 20) return false;
  const upper = letters.filter((ch) => ch !== ch.toLowerCase() && ch === ch.toUpperCase()).length;
  return upper / letters.length > 0.7;
}

function containsWord(haystack: string, word: string): boolean {
  const needle = normalise(word);
  if (!needle) return false;
  // Whole words or phrases where the term starts and ends with a letter or digit; plain substring otherwise.
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = /^[\p{L}\p{N}].*[\p{L}\p{N}]$|^[\p{L}\p{N}]$/u.test(needle)
    ? new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'u')
    : new RegExp(escaped, 'u');
  return pattern.test(haystack);
}

export function emailDomain(email: string): string {
  const at = email.lastIndexOf('@');
  return at === -1 ? '' : email.slice(at + 1).toLowerCase();
}

export function isDisposableEmail(email: string): boolean {
  const domain = emailDomain(email);
  if (!domain) return false;
  // Subdomains of a listed domain count too.
  const parts = domain.split('.');
  for (let i = 0; i < parts.length - 1; i++) {
    if (DISPOSABLE_DOMAINS.has(parts.slice(i).join('.'))) return true;
  }
  return false;
}

export function scoreComment(input: SpamInput): SpamResult {
  const reasons: SpamReason[] = [];
  let score = 0;
  const add = (points: number, reason?: SpamReason) => {
    score += points;
    if (reason && !reasons.includes(reason)) reasons.push(reason);
  };

  const { body, name, email } = input;

  const links = countLinks(body);
  if (links === 2) add(SPAM_WEIGHTS.twoLinks);
  else if (links > 2) add(Math.min(SPAM_WEIGHTS.manyLinks + (links - 3), SPAM_WEIGHTS.manyLinksMax), 'many-links');

  if (HTML_LINK_RE.test(body)) add(SPAM_WEIGHTS.htmlLink, 'html');
  else if (HTML_TAG_RE.test(body)) add(SPAM_WEIGHTS.htmlOther, 'html');

  if (hasDomain(name) || /[<>[\]]/.test(name)) add(SPAM_WEIGHTS.linkInName, 'link-in-name');

  const haystack = normalise(`${name}\n${body}`);
  if ((input.blockedWords ?? []).some((word) => containsWord(haystack, word))) {
    add(SPAM_WEIGHTS.blockedWord, 'blocked-word');
  }

  if (isShouting(body)) add(SPAM_WEIGHTS.shouting, 'shouting');
  if (isGeneric(body)) add(SPAM_WEIGHTS.generic, 'generic');
  if (email && isDisposableEmail(email)) add(SPAM_WEIGHTS.disposableEmail, 'disposable-email');
  if (REPEATED_RE.test(body) || REPEATED_RE.test(name)) add(SPAM_WEIGHTS.repeatedChars, 'repeated-chars');

  return { score, reasons, isSpam: score >= SPAM_THRESHOLD };
}
