export const wasteOf = (a) => a.groups.reduce((s, g) => s + g.costUsd, 0);
const keyOf = (g) => `${g.kind}|${g.group}`;
export function compare(cur, prev) {
    const spend = cur.summary.costUsd;
    const prevSpend = prev.summary.costUsd;
    const waste = wasteOf(cur);
    const prevWaste = wasteOf(prev);
    const share = spend ? waste / spend : 0;
    const prevShare = prevSpend ? prevWaste / prevSpend : 0;
    const keys = new Map();
    for (const g of cur.groups)
        keys.set(keyOf(g), { key: keyOf(g), group: g, previous: undefined, costUsd: g.costUsd, previousUsd: 0 });
    for (const g of prev.groups) {
        const c = keys.get(keyOf(g));
        if (c) {
            c.previous = g;
            c.previousUsd = g.costUsd;
        }
        else
            keys.set(keyOf(g), { key: keyOf(g), group: undefined, previous: g, costUsd: 0, previousUsd: g.costUsd });
    }
    return {
        spendUsd: spend,
        previousSpendUsd: prevSpend,
        wasteUsd: waste,
        previousWasteUsd: prevWaste,
        wasteShare: share,
        previousWasteShare: prevShare,
        savedUsd: prevSpend ? (prevShare - share) * spend : 0,
        causes: [...keys.values()].sort((a, b) => Math.max(b.costUsd, b.previousUsd) - Math.max(a.costUsd, a.previousUsd)),
    };
}
/** "+12%", "-31%", "new", "gone". */
export function change(now, before) {
    if (before <= 0.005 && now <= 0.005)
        return '0%';
    if (before <= 0.005)
        return 'new';
    if (now <= 0.005)
        return 'gone';
    const p = Math.round(((now - before) / before) * 100);
    return `${p > 0 ? '+' : ''}${p}%`;
}
