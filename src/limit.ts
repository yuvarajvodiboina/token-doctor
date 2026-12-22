import { groupFindings, type Collected, type Group, type SessionRow } from './core.ts';
import { detectAll } from './detectors.ts';
import { attributeResults, contextSize } from './parse.ts';
import { callCost, ratesFor } from './pricing.ts';
import { clean, describe, tail, tokens, when, type Style } from './report.ts';
import type { Call, Chain, Finding, LimitHit } from './types.ts';
import { share } from './units.ts';

const HOUR = 3_600_000;
const MINUTE = 60_000;
export const WEEK = 7 * 24 * HOUR;

/** Length of the window a limit counts, or undefined for limits without one (monthly spend). */
export const windowLength = (type: string): number | undefined => (type === 'five_hour' ? 5 * HOUR : /^seven_day(_|$)/.test(type) ? WEEK : undefined);

/** The model a weekly limit is for. Other endings (seven_day_overage_included) count every model. */
const modelOf = (type: string): string | undefined => /^seven_day_(opus|sonnet|haiku|fable|mythos)$/.exec(type)?.[1];

/** "5-hour", "weekly", "weekly Opus". */
export function limitName(type: string): string {
  if (type === 'five_hour') return '5-hour';
  const model = modelOf(type);
  return model ? `weekly ${model[0]!.toUpperCase()}${model.slice(1)}` : 'weekly';
}

/** Calls after a limit that show it was lifted, rather than replies that were still on their way. */
const LIFTED = 10;

/** Each limit once, at the first message that ran into it, oldest first. */
export function limitHits(chains: Chain[], sinceMs = 0): LimitHit[] {
  const all = chains
    .flatMap((ch) => ch.limits ?? [])
    .filter((h) => {
      const len = windowLength(h.type);
      return len !== undefined && h.ts <= h.resetsAt && h.ts >= h.resetsAt - len;
    })
    .sort((a, b) => a.ts - b.ts);
  const out: LimitHit[] = [];
  for (const h of all) {
    // Every open session logs its own message, and resumed sessions copy them. But after real use
    // in between, the limit was raised (a bigger plan, extra usage) and this is a new hit.
    const before = out.findLast((x) => x.type === h.type && Math.abs(x.resetsAt - h.resetsAt) < HOUR / 2);
    if (before) {
      const model = modelOf(h.type) ?? '';
      let used = 0;
      if (h.ts > before.ts) for (const ch of chains) for (const c of ch.calls) if (!c.duplicate && c.ts > before.ts && c.ts <= h.ts && c.model.includes(model)) used++;
      if (used < LIFTED) continue;
    }
    out.push(h);
  }
  // Only now: a limit hit before `sinceMs` must not turn up as its own later messages.
  return out.filter((h) => h.ts >= sinceMs);
}

export interface LimitReport {
  type: string;
  name: string;
  hitTs: number;
  /** Start of the window the limit counts. */
  fromMs: number;
  resetsAt: number;
  /** First Claude Code activity logged in the window. */
  firstTs: number;
  calls: number;
  /** Usage logged from the start of the window to the limit, at API list prices. */
  costUsd: number;
  unpricedCalls: number;
  unpricedModels: string[];
  /** What the usage paid for. */
  parts: { reread: number; sent: number; replies: number };
  models: Array<{ model: string; costUsd: number }>;
  subagentsUsd: number;
  sessions: Array<SessionRow & { maxContext: number }>;
  groups: Group[];
  wasteUsd: number;
  /** How much longer the limit would have lasted without the waste, at the same pace. */
  extraMs: number;
  /** Without the waste, the window would have reset first. */
  avoidable: boolean;
  /** Usage normally logged before this kind of limit is hit on these models: the median of the others. */
  typicalUsd?: number;
}

/** The calls a limit counts: inside its window and, for a model's own weekly limit, on that model. */
function counter(h: LimitHit, chains: Chain[]): (c: Call) => boolean {
  const from = h.resetsAt - windowLength(h.type)!;
  const inside = (c: Call): boolean => c.ts >= from && c.ts <= h.ts;
  const model = modelOf(h.type);
  const ofModel = (c: Call): boolean => c.model.includes(model ?? '');
  if (!model || !chains.some((ch) => ch.calls.some((c) => inside(c) && ofModel(c)))) return inside;
  return (c) => inside(c) && ofModel(c);
}

/** Usage per model. */
function usageOf(chains: Chain[], counts: (c: Call) => boolean): Map<string, number> {
  const by = new Map<string, number>();
  for (const ch of chains) for (const c of ch.calls) if (!c.duplicate && counts(c)) by.set(c.model, (by.get(c.model) ?? 0) + (callCost(c) ?? 0));
  return by;
}
const total = (m: Map<string, number>): number => [...m.values()].reduce((a, b) => a + b, 0);

/** How much of two windows' usage was split over models the same way, from 0 to 1. */
function sameMix(a: Map<string, number>, b: Map<string, number>): number {
  const [ta, tb] = [total(a), total(b)];
  return ta && tb ? [...a].reduce((s, [m, x]) => s + Math.min(x / ta, (b.get(m) ?? 0) / tb), 0) : 0;
}

/** Fewer than this many other limits say little about what is normal. */
const MIN_OTHERS = 3;

/**
 * What used up one plan limit. `read` parses a log again: `col` keeps only token counts, and
 * finding causes needs the tool calls of the few conversations inside the window.
 */
export async function limitReport(col: Collected, hit: LimitHit, hits: LimitHit[], read: (file: string) => Promise<Chain | undefined>, minOutputTokens = 2000): Promise<LimitReport> {
  const chains = col.chains.filter((ch) => ch.agent === 'claude');
  const counts = counter(hit, chains);
  const r: LimitReport = {
    type: hit.type,
    name: limitName(hit.type),
    hitTs: hit.ts,
    fromMs: hit.resetsAt - windowLength(hit.type)!,
    resetsAt: hit.resetsAt,
    firstTs: hit.ts,
    calls: 0,
    costUsd: 0,
    unpricedCalls: 0,
    unpricedModels: [],
    parts: { reread: 0, sent: 0, replies: 0 },
    models: [],
    subagentsUsd: 0,
    sessions: [],
    groups: [],
    wasteUsd: 0,
    extraMs: 0,
    avoidable: false,
  };
  const models = new Map<string, number>();
  const sessions = new Map<string, SessionRow & { maxContext: number }>();
  const findings = new Map<string, Finding>();
  for (const ch of chains) {
    const calls = ch.calls.filter((c) => !c.duplicate && counts(c));
    for (const c of calls) {
      const cost = callCost(c);
      const rates = ratesFor(c);
      r.calls++;
      r.firstTs = Math.min(r.firstTs, c.ts);
      let row = sessions.get(ch.sessionId);
      if (!row) {
        row = { sessionId: ch.sessionId, agent: ch.agent, project: ch.project, calls: 0, costUsd: 0, wasteUsd: 0, firstTs: c.ts, lastTs: c.ts, maxContext: 0 };
        sessions.set(ch.sessionId, row);
      }
      if (!row.project && ch.project) row.project = ch.project;
      row.calls++;
      row.firstTs = Math.min(row.firstTs, c.ts);
      row.lastTs = Math.max(row.lastTs, c.ts);
      row.maxContext = Math.max(row.maxContext, contextSize(c));
      if (cost === undefined || !rates) {
        r.unpricedCalls++;
        if (!r.unpricedModels.includes(c.model)) r.unpricedModels.push(c.model);
        continue;
      }
      const reread = c.cacheRead * rates.cacheRead;
      const replies = c.output * rates.output;
      r.costUsd += cost;
      r.parts.reread += reread;
      r.parts.replies += replies;
      r.parts.sent += cost - reread - replies;
      row.costUsd += cost;
      if (ch.isSubagent) r.subagentsUsd += cost;
      models.set(c.model, (models.get(c.model) ?? 0) + cost);
    }
    if (!calls.length) continue;
    const full = await read(ch.file).catch(() => undefined);
    if (!full) continue;
    attributeResults(full);
    for (const f of detectAll(full, { sinceMs: 0, minOutputTokens, counts })) {
      // A forked session repeats its parent's history: keep the costlier of the two copies.
      if (f.costUsd > (findings.get(f.key)?.costUsd ?? 0)) findings.set(f.key, f);
    }
  }
  r.groups = groupFindings([...findings.values()]);
  for (const f of findings.values()) {
    const row = sessions.get(f.sessionId);
    if (row) row.wasteUsd += f.costUsd;
  }
  r.wasteUsd = Math.min(r.costUsd, r.groups.reduce((t, g) => t + g.costUsd, 0));
  r.models = [...models].map(([model, costUsd]) => ({ model, costUsd })).sort((a, b) => b.costUsd - a.costUsd);
  r.sessions = [...sessions.values()].sort((a, b) => b.costUsd - a.costUsd);

  // Some models use up a limit faster than their price suggests (seen with Fable in real logs), so
  // only windows with much the same mix of models can be compared.
  const others = hits
    .filter((h) => h !== hit && h.type === hit.type)
    .map((h) => usageOf(chains, counter(h, chains)))
    .filter((m) => sameMix(models, m) >= 0.8)
    .map(total)
    .sort((a, b) => a - b);
  if (others.length >= MIN_OTHERS) {
    const mid = others.length >> 1;
    r.typicalUsd = others.length % 2 ? others[mid]! : (others[mid - 1]! + others[mid]!) / 2;
  }
  // Useful work, plus whatever else seems to have drawn on the limit, sets the pace.
  const rest = r.costUsd - r.wasteUsd + (elsewhere(r) ? r.typicalUsd! - r.costUsd : 0);
  r.extraMs = rest > 0 ? ((r.hitTs - r.firstTs) * r.wasteUsd) / rest : 0;
  r.avoidable = r.wasteUsd > 0 && r.hitTs + r.extraMs >= r.resetsAt;
  return r;
}

/** Much less was logged here than usual before this limit, so other use probably took the rest. */
export const elsewhere = (r: LimitReport): boolean => r.typicalUsd !== undefined && r.costUsd < 0.75 * r.typicalUsd;

/** A window opens with the first use and starts on a round 10 minutes, so a longer gap means use that isn't in these logs. */
const openedElsewhere = (r: LimitReport): boolean => r.type === 'five_hour' && r.firstTs - r.fromMs > 20 * MINUTE;

/** "2h 37m", "45 min", "3d 4h". */
export function duration(ms: number): string {
  const min = Math.round(ms / MINUTE);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 48) return min % 60 ? `${h}h ${min % 60}m` : `${h}h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d}d ${h % 24}h` : `${d}d`;
}

const sameDay = (a: number, b: number): boolean => new Date(a).toDateString() === new Date(b).toDateString();
const clock = (ms: number, ref: number): string =>
  sameDay(ms, ref) ? new Date(ms).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }) : when(ms);

const span = (from: number, to: number, ref: number): string => {
  const [a, b] = [clock(from, ref), clock(to, ref)];
  return a === b ? a : `${a} – ${b}`;
};

export interface LimitRenderOptions {
  style: Style;
  /** "in the last 30d". */
  sinceLabel: string;
  hits: LimitHit[];
  /** How to look at an earlier limit; left out when there is none. */
  earlier?: string;
}

export function renderLimit(r: LimitReport, o: LimitRenderOptions): string {
  const S = o.style;
  const L: string[] = [];
  const of = (n: number): string => share(r.costUsd ? n / r.costUsd : 0);
  L.push(S.bold('Token Doctor') + S.dim(` · what used up your ${r.name} limit`));
  L.push(`Hit ${S.bold(when(r.hitTs))} · ${duration(r.hitTs - r.fromMs)} into a window that opened ${clock(r.fromMs, r.hitTs)} · ${r.resetsAt > Date.now() ? 'resets' : 'reset'} ${clock(r.resetsAt, r.hitTs)}`);
  if (r.unpricedCalls && !r.costUsd) {
    L.push('');
    L.push(`${r.unpricedCalls} turn${r.unpricedCalls === 1 ? '' : 's'} logged in that window, all on models token-doctor has no price for (${clean(r.unpricedModels.join(', '))}), so it can't weigh them. A newer version of token-doctor may know them.`);
    return L.join('\n') + '\n';
  }
  if (!r.costUsd) {
    L.push('');
    L.push('No Claude Code use is logged on this computer in that window, so something else used the limit: Claude chat, another computer, or Claude Code on the web.');
    return L.join('\n') + '\n';
  }
  L.push(S.dim(`100% below = the Claude Code use logged on this computer in that window, not your plan's limit${r.unpricedCalls ? ` (${r.unpricedCalls} calls on models without a known price left out: ${clean(r.unpricedModels.join(', '))})` : ''}`));

  L.push('');
  L.push(S.bold('Where it went'));
  for (const s of r.sessions.filter((x) => x.costUsd > 0).slice(0, 3)) {
    L.push(`  ${of(s.costUsd).padStart(4)}  ${clean(tail(s.project, 1)) || 'unknown project'} ${S.dim(`· ${span(s.firstTs, s.lastTs, r.hitTs)} · ${s.calls} turn${s.calls === 1 ? '' : 's'} · up to ${tokens(s.maxContext)} tokens of context`)}`);
  }
  const more = r.sessions.filter((x) => x.costUsd > 0).slice(3);
  if (more.length) L.push(`  ${of(more.reduce((t, s) => t + s.costUsd, 0)).padStart(4)}  ${more.length} other session${more.length === 1 ? '' : 's'}`);
  L.push(`  By type: ${of(r.parts.reread)} re-reading the conversation on each turn · ${of(r.parts.sent)} new or re-sent content · ${of(r.parts.replies)} Claude's replies`);
  if (r.models.length > 1) L.push(`  By model: ${r.models.slice(0, 4).map((m) => `${clean(m.model)} ${of(m.costUsd)}`).join(' · ')}`);
  if (r.models.length > 1 && r.models[1]!.costUsd >= 0.1 * r.costUsd) L.push(S.dim('  (Some models use up a limit faster than their price suggests, so shares between models are rough.)'));
  if (r.subagentsUsd > 0.05 * r.costUsd) L.push(`  Subagents: ${of(r.subagentsUsd)}`);

  if (openedElsewhere(r) || elsewhere(r)) {
    L.push('');
    L.push(S.yellow(S.bold(`Something else ${openedElsewhere(r) ? 'probably' : 'may have'} used this limit too`)));
    if (openedElsewhere(r)) L.push(`  The window opened ${duration(r.firstTs - r.fromMs)} before the first Claude Code use logged here.`);
    if (elsewhere(r)) L.push(`  You logged about ${share(r.costUsd / r.typicalUsd!)} of what you usually log before hitting this limit. That also happens if your plan or its limits changed.`);
    L.push('  Claude chat, Claude Code on the web and other computers share the limit, and this report cannot see them.');
  }

  L.push('');
  const shown = r.groups.filter((g) => g.costUsd >= 0.01 * r.costUsd).slice(0, 4);
  if (!shown.length) L.push(S.green('Almost none of it was avoidable waste: this was real work.'));
  else {
    L.push(S.yellow(S.bold('Avoidable')) + `  ${S.bold(of(r.wasteUsd))} of what you used`);
    for (const g of shown) {
      const d = describe(g);
      L.push(`  ${S.yellow(of(g.costUsd).padStart(4))}  ${S.bold(d.title)} ${S.dim(`· ${g.count}×`)}`);
      for (const f of g.findings.slice(0, 2)) L.push(S.dim(`        - ${clock(f.ts, r.hitTs)} · ${clean(tail(f.project, 1))} · ${clean(f.detail)}${f.ts < r.fromMs ? ' (still in the context)' : ''} · ${of(f.costUsd)} of use`));
      L.push(`        ${S.green('Fix:')} ${d.fix}`);
    }
    const total = r.hitTs - r.firstTs;
    if (r.avoidable) L.push(`Without that, at the same pace, you would probably ${S.bold('not have hit the limit')} before it reset.`);
    else if (r.extraMs >= Math.max(5 * MINUTE, 0.03 * total)) L.push(`Without that, at the same pace, the limit would have lasted about ${S.bold(duration(r.extraMs) + ' longer')}.`);
  }
  if (r.parts.reread >= 0.35 * r.costUsd) {
    L.push('');
    L.push(`${S.green('Tip:')} every turn re-reads the whole conversation, so long ones use the limit faster. Start a new session (/clear) for each new task.`);
  }

  L.push('');
  const kinds = new Map<string, number>();
  for (const h of o.hits) kinds.set(limitName(h.type), (kinds.get(limitName(h.type)) ?? 0) + 1);
  L.push(`Limits hit ${o.sinceLabel}: ${[...kinds].map(([k, n]) => `${k} ${n}×`).join(', ')}.${o.earlier ? S.dim(` ${o.earlier}`) : ''}`);
  L.push(S.dim('Shares are weighted by API list prices, the closest public guide to how plan limits are counted.'));
  return L.join('\n') + '\n';
}

export const NO_LIMIT = (sinceLabel: string, sinceMs: number, weekly = false): string =>
  `No ${weekly ? 'weekly ' : ''}usage limit found in this computer's Claude Code logs ${sinceLabel}.\nClaude Code records a limit when it stops you there; one hit in Claude chat or on another computer is not in these logs.${Date.now() - sinceMs < 89 * 24 * HOUR ? ' Try --since 90d to look further back.' : ''}\n`;

export function limitJson(r: LimitReport, hits: LimitHit[]): string {
  return JSON.stringify(
    {
      ...r,
      elsewhere: elsewhere(r) || openedElsewhere(r),
      sessions: r.sessions.slice(0, 50),
      groups: undefined,
      waste: r.groups.map((g) => ({ ...describe(g), kind: g.kind, group: g.group, costUsd: g.costUsd, tokens: g.tokens, count: g.count, examples: g.findings.slice(0, 20) })),
      hits: hits.map((h) => ({ ...h, name: limitName(h.type) })),
    },
    null,
    2,
  );
}

/** The hit to report on: the latest, or the one `back` limits before it. */
export function pickHit(hits: LimitHit[], opt: { weekly?: boolean; back?: number }): LimitHit | undefined {
  const of = opt.weekly ? hits.filter((h) => h.type !== 'five_hour') : hits;
  return of[of.length - 1 - (opt.back ?? 0)];
}
