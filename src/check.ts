import type { Analysis } from './analyze.ts';
import { wasteOf } from './compare.ts';

export interface Limits {
  /** Maximum spend in USD. */
  maxSpendUsd?: number;
  /** Maximum waste in USD. */
  maxWasteUsd?: number;
  /** Maximum waste as a share of spend, 0..1. */
  maxWasteShare?: number;
}

export interface CheckResult {
  name: string;
  ok: boolean;
  actual: string;
  limit: string;
}

/** "20%" is a share of spend; "50", "$50" are dollars. */
export function parseWasteLimit(v: string): Pick<Limits, 'maxWasteUsd' | 'maxWasteShare'> {
  const t = v.trim();
  const pct = /^(\d+(?:\.\d+)?)\s*%$/.exec(t);
  if (pct) return { maxWasteShare: Number(pct[1]) / 100 };
  const usd = /^\$?(\d+(?:\.\d+)?)$/.exec(t);
  if (usd) return { maxWasteUsd: Number(usd[1]) };
  throw new Error(`Can't read --max-waste "${v}". Use a share like 20% or dollars like 50.`);
}

export function parseUsd(v: string, flag: string): number {
  const m = /^\$?(\d+(?:\.\d+)?)$/.exec(v.trim());
  if (!m) throw new Error(`Can't read ${flag} "${v}". Use dollars, like 100.`);
  return Number(m[1]);
}

const usd = (n: number): string => `$${n.toFixed(2)}`;
const pct = (n: number): string => `${(n * 100).toFixed(1)}%`;

export function check(a: Analysis, l: Limits): CheckResult[] {
  const spend = a.summary.costUsd;
  const waste = wasteOf(a);
  const share = spend ? waste / spend : 0;
  const out: CheckResult[] = [];
  if (l.maxSpendUsd !== undefined) out.push({ name: 'Spend', ok: spend <= l.maxSpendUsd, actual: usd(spend), limit: usd(l.maxSpendUsd) });
  if (l.maxWasteUsd !== undefined) out.push({ name: 'Waste', ok: waste <= l.maxWasteUsd, actual: usd(waste), limit: usd(l.maxWasteUsd) });
  if (l.maxWasteShare !== undefined) out.push({ name: 'Waste share', ok: share <= l.maxWasteShare, actual: pct(share), limit: pct(l.maxWasteShare) });
  return out;
}

export function renderText(results: CheckResult[], label: string): string {
  const lines = results.map((r) => `${r.ok ? 'PASS' : 'FAIL'}  ${r.name} ${label}: ${r.actual} (limit ${r.limit})`);
  return lines.join('\n') + '\n';
}

/** GitHub Actions workflow commands, plus a Markdown table for the job summary. */
export function renderGithub(results: CheckResult[], label: string): { annotations: string; summary: string } {
  const esc = (s: string): string => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  const annotations = results
    .map((r) => `::${r.ok ? 'notice' : 'error'} title=token-doctor::${esc(`${r.name} ${label}: ${r.actual} (limit ${r.limit})`)}`)
    .join('\n');
  const summary = [
    `### Token budget ${label}`,
    '',
    '| Check | Actual | Limit | Result |',
    '|---|---|---|---|',
    ...results.map((r) => `| ${r.name} | ${r.actual} | ${r.limit} | ${r.ok ? 'Pass' : '**Fail**'} |`),
    '',
  ].join('\n');
  return { annotations: annotations + '\n', summary };
}
