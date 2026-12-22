/** Parse --since: 7d, 24h, 2w, a YYYY-MM-DD date (local midnight) or an ISO date and time. */
export function parseSince(v, now = Date.now()) {
    const t = v.trim();
    const m = /^(\d+)\s*([hdw])$/i.exec(t);
    if (m) {
        const n = Number(m[1]);
        const unit = { h: 3_600_000, d: 86_400_000, w: 604_800_000 }[m[2].toLowerCase()];
        return now - n * unit;
    }
    const bad = (hint = 'Use 7d, 24h, 2w or a date like 2026-12-01.') => new Error(`Can't read --since "${v}". ${hint}`);
    // A bare number is almost always a forgotten unit; Date() would read "7" as the year 2001.
    if (/^\d+$/.test(t))
        throw bad(`Add a unit: ${t}d for days, ${t}h for hours.`);
    const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t);
    if (day) {
        // A bare date means local midnight, not UTC. Reject dates Date() would roll over (Feb 30).
        const d = new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3]));
        if (d.getFullYear() !== Number(day[1]) || d.getMonth() !== Number(day[2]) - 1 || d.getDate() !== Number(day[3]))
            throw bad('That date does not exist.');
        return d.getTime();
    }
    // Otherwise only ISO date-times (2026-12-01T09:00, with an optional zone): other formats are ambiguous.
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/i.test(t))
        throw bad();
    const ms = new Date(t).getTime();
    if (Number.isNaN(ms))
        throw bad();
    return ms;
}
