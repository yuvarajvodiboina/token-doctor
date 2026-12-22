import type { Analysis, Group } from './core.ts';

export interface CauseChange {
  /** Stable id of the cause: kind plus group, as in the report. */
  key: string;
  group: Group | undefined;
  previous: Group | undefined;
  costUsd: number;
  previousUsd: number;
}

export interface Comparison {
  /** Turns logged in the period before; with none there is nothing to compare. */
  previousCalls: number;
  /** Set when the logs only start well into the period before, so its numbers may be too low (epoch ms). */
  previousStartsAt?: number;
  spendUsd: number;
  previousSpendUsd: number;
  wasteUsd: number;
  previousWasteUsd: number;
  /** Waste as a share of spend, 0..1. */
  wasteShare: number;
  previousWasteShare: number;
  /**
   * What this period would have cost at the previous period's waste share, minus what it did
   * cost: positive when habits improved. Uses shares so a busier week isn't mistaken for a worse one.
   */
  savedUsd: number;
  causes: CauseChange[];
}

export const wasteOf = (a: Analysis): number => a.groups.reduce((s, g) => s + g.costUsd, 0);
const keyOf = (g: Group): string => `${g.kind}|${g.group}`;

export function compare(cur: Analysis, prev: Analysis): Comparison {
  const spend = cur.summary.costUsd;
  const prevSpend = prev.summary.costUsd;
  const waste = wasteOf(cur);
  const prevWaste = wasteOf(prev);
  const share = spend ? waste / spend : 0;
  const prevShare = prevSpend ? prevWaste / prevSpend : 0;
  const keys = new Map<string, CauseChange>();
  for (const g of cur.groups) keys.set(keyOf(g), { key: keyOf(g), group: g, previous: undefined, costUsd: g.costUsd, previousUsd: 0 });
  for (const g of prev.groups) {
    const c = keys.get(keyOf(g));
    if (c) {
      c.previous = g;
      c.previousUsd = g.costUsd;
    } else keys.set(keyOf(g), { key: keyOf(g), group: undefined, previous: g, costUsd: 0, previousUsd: g.costUsd });
  }
  const { fromMs, toMs, summary } = prev;
  const late = summary.calls > 0 && fromMs > 0 && Number.isFinite(toMs) && summary.firstTs - fromMs > Math.max(7 * 86_400_000, 0.25 * (toMs - fromMs));
  return {
    previousCalls: summary.calls,
    ...(late ? { previousStartsAt: summary.firstTs } : {}),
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
export function change(now: number, before: number): string {
  if (before <= 0.005 && now <= 0.005) return '0%';
  if (before <= 0.005) return 'new';
  if (now <= 0.005) return 'gone';
  const p = Math.round(((now - before) / before) * 100);
  return `${p > 0 ? '+' : ''}${p}%`;
}
