const SHORT = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' });

/** "8 Dec 2026" from YYYY-MM-DD, like the site's list rows. */
export function fmtDate(iso: string): string {
  if (!iso) return 'No date';
  const d = new Date(`${iso}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? iso : SHORT.format(d);
}
