import { detectAll } from "./detectors.js";
import { attributeResults } from "./parse.js";
import { callCost } from "./pricing.js";
// Cache rebuilds are split by reason because each reason has its own fix.
const SPLIT_BY_GROUP = new Set(['cache_rebuild']);
export function groupFindings(findings) {
    const map = new Map();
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
export const localDay = (ms) => new Date(ms).toLocaleDateString('en-CA');
export function summarize(chains, fromMs, toMs = Infinity) {
    const s = {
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
    const sessions = new Set();
    const unpriced = new Set();
    const agentSessions = new Map();
    // Resumed and forked sessions copy earlier history into a new file: count each call once.
    const seen = new Set();
    for (const ch of chains) {
        let any = false;
        for (const c of ch.calls) {
            if (c.duplicate || c.ts < fromMs || c.ts >= toMs || seen.has(c.id))
                continue;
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
            }
            else {
                s.costUsd += cost;
                a.costUsd += cost;
            }
        }
        if (any) {
            s.chains++;
            sessions.add(ch.sessionId);
            if (!agentSessions.has(ch.agent))
                agentSessions.set(ch.agent, new Set());
            agentSessions.get(ch.agent).add(ch.sessionId);
        }
    }
    s.sessions = sessions.size;
    for (const [agent, set] of agentSessions)
        s.agents[agent].sessions = set.size;
    s.unpricedModels = [...unpriced].sort();
    if (!s.calls)
        s.firstTs = 0;
    return s;
}
const NONE = Object.freeze([]);
/** A call reduced to its usage, with the model name shared between calls. */
function lean(c, models) {
    let model = models.get(c.model);
    if (model === undefined)
        models.set(c.model, (model = c.model));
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
const usageSize = (c) => c.input + c.cacheRead + c.cacheWrite + c.output;
/** Keep one copy of each response, the one with the most usage recorded; flag the others. */
export function markDuplicates(chains) {
    const best = new Map();
    for (const ch of chains) {
        for (const c of ch.calls) {
            const b = best.get(c.id);
            if (!b)
                best.set(c.id, c);
            else if (usageSize(c) > usageSize(b)) {
                b.duplicate = true;
                best.set(c.id, c);
            }
            else
                c.duplicate = true;
        }
    }
}
/** Read and analyse the given logs once, with findings from sinceMs on. */
export async function collectFrom(files, read, opt, skipped = 0) {
    const models = new Map();
    const chains = [];
    const findings = new Map();
    let done = 0;
    let unreadable = 0;
    for (const f of files) {
        let ch;
        try {
            ch = await read(f);
        }
        catch {
            // One unreadable file (permissions, removed mid-scan) must not stop the whole report.
            unreadable++;
        }
        opt.onProgress?.(++done, files.length);
        if (!ch)
            continue;
        if (opt.project && !ch.project.includes(opt.project))
            continue;
        attributeResults(ch);
        for (const fd of detectAll(ch, opt))
            if (!findings.has(fd.key))
                findings.set(fd.key, fd);
        // Keep only what totals and windows need: about a quarter of the memory on large histories.
        ch.calls = ch.calls.map((c) => lean(c, models));
        chains.push(ch);
    }
    markDuplicates(chains);
    return { chains, findings: [...findings.values()], skipped, unreadable };
}
/** The analysis of one time window [fromMs, toMs). */
export function windowOf(col, fromMs, toMs = Infinity) {
    const summary = summarize(col.chains, fromMs, toMs);
    const findings = col.findings.filter((f) => f.ts >= fromMs && f.ts < toMs);
    const days = new Map();
    const dayOf = (ms) => {
        const k = localDay(ms);
        let d = days.get(k);
        if (!d)
            days.set(k, (d = { day: k, costUsd: 0, wasteUsd: 0 }));
        return d;
    };
    const sessions = new Map();
    const seen = new Set();
    for (const ch of col.chains) {
        for (const c of ch.calls) {
            if (c.duplicate || c.ts < fromMs || c.ts >= toMs || seen.has(c.id))
                continue;
            seen.add(c.id);
            const cost = callCost(c) ?? 0;
            dayOf(c.ts).costUsd += cost;
            let row = sessions.get(ch.sessionId);
            if (!row) {
                row = { sessionId: ch.sessionId, agent: ch.agent, project: ch.project, calls: 0, costUsd: 0, wasteUsd: 0, firstTs: c.ts, lastTs: c.ts, byKind: new Map() };
                sessions.set(ch.sessionId, row);
            }
            if (!row.project && ch.project)
                row.project = ch.project;
            row.calls++;
            row.costUsd += cost;
            row.firstTs = Math.min(row.firstTs, c.ts);
            row.lastTs = Math.max(row.lastTs, c.ts);
        }
    }
    for (const f of findings) {
        dayOf(f.ts).wasteUsd += f.costUsd;
        const row = sessions.get(f.sessionId);
        if (!row)
            continue;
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
        for (; localDay(d.getTime()) <= localDay(end); d.setDate(d.getDate() + 1))
            dayOf(d.getTime());
    }
    const rows = [...sessions.values()]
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
