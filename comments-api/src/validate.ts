/** Field validation for a CommentSubmission. Pure. Messages are shown beside the field on the site. */
import { LIMITS } from '../../shared/comments';

export interface CleanSubmission {
  name: string;
  /** Lower-cased, or empty. */
  email: string;
  body: string;
  turnstileToken: string;
}

export type FieldErrors = Partial<Record<'name' | 'email' | 'body', string>>;

export type ValidationResult = { ok: true; value: CleanSubmission } | { ok: false; fields: FieldErrors };

// C0/C1 controls except tab and newline, and the Unicode bidi and zero-width formatting characters that
// can disguise a name or reorder text.
const CONTROL_RE = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;
const FORMAT_RE = /[​-‏‪-‮⁠-⁩﻿]/g;
const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

/** Length in characters as a reader sees them (code points), not UTF-16 units. */
export function charLength(text: string): number {
  let n = 0;
  for (const _ of text) n++;
  return n;
}

export function cleanName(raw: string): string {
  return raw.replace(CONTROL_RE, '').replace(FORMAT_RE, '').replace(/\s+/g, ' ').trim();
}

/** Trimmed, CRLF and CR to LF, control characters other than tab and newline removed. */
export function cleanBody(raw: string): string {
  return raw.replace(/\r\n?/g, '\n').replace(CONTROL_RE, '').replace(/[‪-‮⁦-⁩]/g, '').trim();
}

export function isEmail(value: string): boolean {
  return value.length <= LIMITS.emailMax && EMAIL_RE.test(value);
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** `input` is the parsed JSON body. Unknown keys are ignored. */
export function validateSubmission(input: unknown): ValidationResult {
  const fields: FieldErrors = {};
  const obj = (typeof input === 'object' && input !== null && !Array.isArray(input) ? input : {}) as Record<string, unknown>;

  const rawName = str(obj.name);
  const name = cleanName(rawName ?? '');
  if (rawName === undefined || charLength(name) < LIMITS.nameMin) fields.name = 'Please give a name or nickname.';
  else if (charLength(name) > LIMITS.nameMax) fields.name = `Keep the name to ${LIMITS.nameMax} characters or fewer.`;

  const rawEmail = obj.email;
  let email = '';
  if (rawEmail !== undefined && rawEmail !== null) {
    if (typeof rawEmail !== 'string') fields.email = 'That doesn’t look like an email address.';
    else {
      email = rawEmail.trim().toLowerCase();
      if (email && !isEmail(email)) {
        fields.email =
          email.length > LIMITS.emailMax ? 'That email address is too long.' : 'That doesn’t look like an email address.';
      }
    }
  }

  const rawBody = str(obj.body);
  const body = cleanBody(rawBody ?? '');
  if (rawBody === undefined || charLength(body) < LIMITS.bodyMin) fields.body = 'Please write a comment.';
  else if (charLength(body) > LIMITS.bodyMax) {
    fields.body = `Keep the comment to ${LIMITS.bodyMax.toLocaleString('en-US')} characters or fewer.`;
  }

  if (Object.keys(fields).length) return { ok: false, fields };
  const token = str(obj.turnstileToken) ?? '';
  return { ok: true, value: { name, email, body, turnstileToken: token.length <= 2048 ? token : '' } };
}
