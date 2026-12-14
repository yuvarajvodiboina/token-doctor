/** Parse --since: 7d, 24h, 2w, a YYYY-MM-DD date (local midnight) or any date string. */
export function parseSince(v: string, now = Date.now()): number {
  const m = /^(\d+)\s*([hdw])$/.exec(v.trim());
  if (m) {
    const n = Number(m[1]);
    const unit = { h: 3_600_000, d: 86_400_000, w: 604_800_000 }[m[2] as 'h' | 'd' | 'w'];
    return now - n * unit;
  }
  // A bare date means local midnight, not UTC.
  const d = /^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(`${v}T00:00:00`) : new Date(v);
  if (Number.isNaN(d.getTime())) throw new Error(`Can't read --since "${v}". Use 7d, 24h or 2026-12-01.`);
  return d.getTime();
}
