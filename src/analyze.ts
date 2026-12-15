import { detectAll, type DetectOptions } from './detectors.ts';
import { attributeResults } from './parse.ts';
import { callCost } from './pricing.ts';
import { defaultDirs, findAll, Reader, type SourceDirs } from './sources/index.ts';
import type { Agent, Call, Chain, Finding, FindingKind, Summary } from './types.ts';

export interface AnalyzeOptions extends DetectOptions {
  /** Claude Code projects folder (kept for --dir). */
  dir?: string;
  dirs?: Partial<SourceDirs>;
  /** Agents to read; all by default. */
  agents?: Agent[];
  /** Only chains whose project path contains this text. */
  project?: string;
  /** End of the window (epoch ms, exclusive); now by default. */
  untilMs?: number;
  onProgress?: (done: number, total: number) => void;
}

export interface Group {
  kind: FindingKind;
  /** Reason for cache rebuilds; empty for kinds that are shown as one item. */
  group: string;
  costUsd: number;
  tokens: number;
  count: number;
  sessions: number;
  findings: Finding[];
}

export interface Day {
  /** Local date, YYYY-MM-DD. */
  day: string;
  costUsd: number;
  wasteUsd: number;
}

export interface SessionRow {
  sessionId: string;
  agent: Agent;
  project: string;
  calls: number;
  costUsd: number;
  wasteUsd: number;
  firstTs: number;
  lastTs: number;
  /** The waste kind that cost this session the most. */
  topKind?: FindingKind;
}

export interface Analysis {
  summary: Summary;
  groups: Group[];
  days: Day[];
  sessions: SessionRow[];
  fromMs: number;
  toMs: number;
  /** Compressed Codex logs this Node version cannot read. */
  skipped: number;
  /** Log files that could not be opened or read (permissions, for example). */
  unreadable: number;
}

/** Everything parsed once, so several time windows can be cut from it. */
export interface Collected {
  chains: Chain[];
  findings: Finding[];
  skipped: number;
  unreadable: number;
}

// Cache rebuilds are split by reason because each reason has its own fix.
const SPLIT_BY_GROUP = new Set<FindingKind>(['cache_rebuild']);
export const ALL_AGENTS: Agent[] = ['claude', 'codex', 'gemini'];

export function groupFindings(findings: Finding[]): Group[] {
  const map = new Map<string, Group>();
  for (const f of findings) {
    const g = SPLIT_BY_GROUP.has(f.kind) ? f.group : '';
    const key = `${f.kind}|${g}`;
    let grp = map.get(key);
    if (!grp) {
      grp = { kind: f.kind, group: g, costUsd: 0, tokens: 0, count: 0, sessions: 0, findings: [] };
      map.set(key, grp);
    }
    grp.costUsd += f.costUsd;
    grp.tokens += f.tokens;
    grp.count++;
    grp.findings.push(f);
  }
  for (const g of map.values()) {
    g.sessions = new Set(g.findings.map((f) => f.sessionId)).size;
    g.findings.sort((a, b) => b.costUsd - a.costUsd || b.tokens - a.tokens);
  }
  return [...map.values()].sort((a, b) => b.costUsd - a.costUsd || b.tokens - a.tokens);
}

export const localDay = (ms: number): string => new Date(ms).toLocaleDateString('en-CA');

export function summarize(chains: Chain[], fromMs: number, toMs = Infinity): Summary {
  const s: Summary = {
    sessions: 0,
    chains: 0,
    calls: 0,
    costUsd: 0,
    unpricedCalls: 0,
    unpricedModels: [],
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    firstTs: Infinity,
    lastTs: 0,
    agents: {},
  };
  const sessions = new Set<string>();
  const unpriced = new Set<string>();
  const agentSessions = new Map<Agent, Set<string>>();
  // Resumed and forked sessions copy earlier history into a new file: count each call once.
  const seen = new Set<string>();
  for (const ch of chains) {
    let any = false;
    for (const c of ch.calls) {
      if (c.duplicate || c.ts < fromMs || c.ts >= toMs || seen.has(c.id)) continue;
      seen.add(c.id);
      any = true;
      s.calls++;
      s.inputTokens += c.input;
      s.cacheReadTokens += c.cacheRead;
      s.cacheWriteTokens += c.cacheWrite;
      s.outputTokens += c.output;
      s.firstTs = Math.min(s.firstTs, c.ts);
      s.lastTs = Math.max(s.lastTs, c.ts);
      const a = (s.agents[ch.agent] ??= { sessions: 0, calls: 0, costUsd: 0 });
      a.calls++;
      const cost = callCost(c);
      if (cost === undefined) {
        s.unpricedCalls++;
        unpriced.add(c.model);
      } else {
        s.costUsd += cost;
        a.costUsd += cost;
      }
    }
    if (any) {
      s.chains++;
      sessions.add(ch.sessionId);
      if (!agentSessions.has(ch.agent)) agentSessions.set(ch.agent, new Set());
      agentSessions.get(ch.agent)!.add(ch.sessionId);
    }
  }
  s.sessions = sessions.size;
  for (const [agent, set] of agentSessions) s.agents[agent]!.sessions = set.size;
  s.unpricedModels = [...unpriced].sort();
  if (!s.calls) s.firstTs = 0;
  return s;
}

const NONE: never[] = Object.freeze([]) as unknown as never[];

/** A call reduced to its usage, with the model name shared between calls. */
function lean(c: Call, models: Map<string, string>): Call {
  let model = models.get(c.model);
  if (model === undefined) models.set(c.model, (model = c.model));
  return {
    id: c.id,
    ts: c.ts,
    model,
    input: c.input,
    cacheRead: c.cacheRead,
    cacheWrite: c.cacheWrite,
    cacheWrite5m: c.cacheWrite5m,
    cacheWrite1h: c.cacheWrite1h,
    output: c.output,
    ...(c.fast ? { fast: true } : {}),
    afterCompaction: c.afterCompaction,
    incoming: NONE,
    toolUses: NONE,
  };
}

const usageSize = (c: Call): number => c.input + c.cacheRead + c.cacheWrite + c.output;

/** Keep one copy of each response, the one with the most usage recorded; flag the others. */
export function markDuplicates(chains: Chain[]): void {
  const best = new Map<string, Call>();
  for (const ch of chains) {
    for (const c of ch.calls) {
      const b = best.get(c.id);
      if (!b) best.set(c.id, c);
      else if (usageSize(c) > usageSize(b)) {
        b.duplicate = true;
        best.set(c.id, c);
      } else c.duplicate = true;
    }
  }
}

/** Read and analyse every log once, with findings from sinceMs on. */
export async function collect(opt: AnalyzeOptions): Promise<Collected> {
  const dirs = { ...defaultDirs(), ...(opt.dir ? { claude: opt.dir } : {}), ...opt.dirs };
  const { files, skipped } = findAll(dirs, new Set(opt.agents ?? ALL_AGENTS), opt.sinceMs);
  const reader = new Reader();
  const models = new Map<string, string>();
  const chains: Chain[] = [];
  const findings = new Map<string, Finding>();
  let done = 0;
  let unreadable = 0;
  for (const f of files) {
    let ch: Chain | undefined;
    try {
      ch = await reader.read(f);
    } catch {
      // One unreadable file (permissions, removed mid-scan) must not stop the whole report.
      unreadable++;
    }
    opt.onProgress?.(++done, files.length);
    if (!ch) continue;
    if (opt.project && !ch.project.includes(opt.project)) continue;
    attributeResults(ch);
    for (const fd of detectAll(ch, opt)) if (!findings.has(fd.key)) findings.set(fd.key, fd);
    // Keep only what totals and windows need: about a quarter of the memory on large histories.
    ch.calls = ch.calls.map((c) => lean(c, models));
    chains.push(ch);
  }
  markDuplicates(chains);
  return { chains, findings: [...findings.values()], skipped, unreadable };
}

/** The analysis of one time window [fromMs, toMs). */
export function windowOf(col: Collected, fromMs: number, toMs = Infinity): Analysis {
  const summary = summarize(col.chains, fromMs, toMs);
  const findings = col.findings.filter((f) => f.ts >= fromMs && f.ts < toMs);

  const days = new Map<string, Day>();
  const dayOf = (ms: number): Day => {
    const k = localDay(ms);
    let d = days.get(k);
    if (!d) days.set(k, (d = { day: k, costUsd: 0, wasteUsd: 0 }));
    return d;
  };
  const sessions = new Map<string, SessionRow & { byKind: Map<FindingKind, number> }>();
  const seen = new Set<string>();
  for (const ch of col.chains) {
    for (const c of ch.calls) {
      if (c.duplicate || c.ts < fromMs || c.ts >= toMs || seen.has(c.id)) continue;
      seen.add(c.id);
      const cost = callCost(c) ?? 0;
      dayOf(c.ts).costUsd += cost;
      let row = sessions.get(ch.sessionId);
      if (!row) {
        row = { sessionId: ch.sessionId, agent: ch.agent, project: ch.project, calls: 0, costUsd: 0, wasteUsd: 0, firstTs: c.ts, lastTs: c.ts, byKind: new Map() };
        sessions.set(ch.sessionId, row);
      }
      if (!row.project && ch.project) row.project = ch.project;
      row.calls++;
      row.costUsd += cost;
      row.firstTs = Math.min(row.firstTs, c.ts);
      row.lastTs = Math.max(row.lastTs, c.ts);
    }
  }
  for (const f of findings) {
    dayOf(f.ts).wasteUsd += f.costUsd;
    const row = sessions.get(f.sessionId);
    if (!row) continue;
    row.wasteUsd += f.costUsd;
    row.byKind.set(f.kind, (row.byKind.get(f.kind) ?? 0) + f.costUsd);
  }
  // Every day of the window gets a row, so charts show quiet days as gaps.
  if (summary.calls) {
    const start = Number.isFinite(fromMs) && fromMs > 0 ? fromMs : summary.firstTs;
    const end = Number.isFinite(toMs) ? toMs - 1 : Math.max(summary.lastTs, Date.now());
    // Step by calendar date, not by 24 hours: days are 23 or 25 hours long when clocks change.
    const d = new Date(start);
    d.setHours(12, 0, 0, 0);
    for (; localDay(d.getTime()) <= localDay(end); d.setDate(d.getDate() + 1)) dayOf(d.getTime());
  }
  const rows: SessionRow[] = [...sessions.values()]
    .map(({ byKind, ...r }) => ({ ...r, topKind: [...byKind.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] }))
    .sort((a, b) => b.wasteUsd - a.wasteUsd || b.costUsd - a.costUsd);
  return {
    summary,
    groups: groupFindings(findings),
    days: [...days.values()].sort((a, b) => a.day.localeCompare(b.day)),
    sessions: rows,
    fromMs,
    toMs,
    skipped: col.skipped,
    unreadable: col.unreadable,
  };
}

export async function analyze(opt: AnalyzeOptions): Promise<Analysis> {
  return windowOf(await collect(opt), opt.sinceMs, opt.untilMs ?? Infinity);
}
