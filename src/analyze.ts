import { detectAll, type DetectOptions } from './detectors.ts';
import { attributeResults, findLogFiles, parseFile } from './parse.ts';
import { callCost } from './pricing.ts';
import type { Chain, Finding, FindingKind, Summary } from './types.ts';
import fs from 'node:fs';

export interface AnalyzeOptions extends DetectOptions {
  dir: string;
  /** Only chains whose project path contains this text. */
  project?: string;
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

export interface Analysis {
  summary: Summary;
  groups: Group[];
}

// Cache rebuilds are split by reason because each reason has its own fix.
const SPLIT_BY_GROUP = new Set<FindingKind>(['cache_rebuild']);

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

export function summarize(chains: Chain[], sinceMs: number): Summary {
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
  };
  const sessions = new Set<string>();
  const unpriced = new Set<string>();
  // Resumed and forked sessions copy earlier history into a new file: count each call once.
  const seen = new Set<string>();
  for (const ch of chains) {
    let any = false;
    for (const c of ch.calls) {
      if (c.ts < sinceMs || seen.has(c.id)) continue;
      seen.add(c.id);
      any = true;
      s.calls++;
      s.inputTokens += c.input;
      s.cacheReadTokens += c.cacheRead;
      s.cacheWriteTokens += c.cacheWrite;
      s.outputTokens += c.output;
      s.firstTs = Math.min(s.firstTs, c.ts);
      s.lastTs = Math.max(s.lastTs, c.ts);
      const cost = callCost(c);
      if (cost === undefined) {
        s.unpricedCalls++;
        unpriced.add(c.model);
      } else s.costUsd += cost;
    }
    if (any) {
      s.chains++;
      sessions.add(ch.sessionId);
    }
  }
  s.sessions = sessions.size;
  s.unpricedModels = [...unpriced].sort();
  if (!s.calls) s.firstTs = 0;
  return s;
}

export async function analyze(opt: AnalyzeOptions): Promise<Analysis> {
  // A file not modified since the cutoff cannot hold a call after it.
  const files = findLogFiles(opt.dir).filter((f) => {
    try {
      return fs.statSync(f).mtimeMs >= opt.sinceMs;
    } catch {
      return false;
    }
  });
  const chains: Chain[] = [];
  const findings = new Map<string, Finding>();
  let done = 0;
  for (const f of files) {
    const ch = await parseFile(f);
    opt.onProgress?.(++done, files.length);
    if (!ch) continue;
    if (opt.project && !ch.project.includes(opt.project)) continue;
    attributeResults(ch);
    for (const fd of detectAll(ch, opt)) if (!findings.has(fd.key)) findings.set(fd.key, fd);
    // Drop per-call detail we no longer need, to keep memory flat on large histories.
    for (const c of ch.calls) {
      c.incoming = [];
      c.toolUses = [];
    }
    chains.push(ch);
  }
  return { summary: summarize(chains, opt.sinceMs), groups: groupFindings([...findings.values()]) };
}
