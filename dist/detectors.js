import { contextSize } from "./parse.js";
import { cacheLifetime, readPricePerToken, writePricePerToken } from "./pricing.js";
/** Below this, a lost prefix is too small to matter. */
const MIN_PREFIX = 2000;
const SPECIFIC_REASONS = new Set(['system_changed', 'tools_changed', 'messages_changed', 'model_changed']);
const GENERATED = /\.(png|jpe?g|gif|webp|pdf|svg)$/i;
const short = (s, n = 60) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
const k = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
/**
 * Cache rebuilds and idle expiry. A healthy turn reads everything sent so far from cache and
 * pays full price only for the new tail; a broken one pays full price for most of the prefix
 * again (written to cache at the write price on Anthropic, plain input on OpenAI and Google).
 */
export function detectCacheMisses(chain, opt) {
    const out = [];
    for (let i = 1; i < chain.calls.length; i++) {
        const c = chain.calls[i];
        const prev = chain.calls[i - 1];
        if (c.ts < opt.sinceMs || c.afterCompaction)
            continue;
        // Everything the previous request sent is what this one could have read from cache.
        const prevPrompt = contextSize(prev);
        if (prevPrompt < MIN_PREFIX)
            continue;
        const uncached = c.input + c.cacheWrite;
        const specific = c.missReason && SPECIFIC_REASONS.has(c.missReason);
        const rewrote = c.cacheRead < 0.5 * prevPrompt && uncached >= 0.5 * prevPrompt;
        if (!specific && !rewrote)
            continue;
        const missed = c.missTokens ?? Math.min(prevPrompt, uncached);
        if (missed < MIN_PREFIX)
            continue;
        const wp = writePricePerToken(c);
        const rp = readPricePerToken(c);
        // A model with no known price is left out, as it is from the spend totals.
        if (wp === undefined || rp === undefined)
            continue;
        const cost = missed * (wp - rp);
        const gap = c.ts - prev.ts;
        let kind = 'cache_rebuild';
        let group;
        if (specific)
            group = c.missReason;
        else if (gap >= cacheLifetime(prev).ms) {
            kind = 'idle_expiry';
            group = cacheLifetime(prev).label;
        }
        else if (prev.model !== c.model)
            group = 'model_changed';
        else if (prev.version && c.version && prev.version !== c.version)
            group = 'version_changed';
        else
            group = 'unknown';
        const mins = Math.round(gap / 60_000);
        const pause = mins >= 2880 ? `${Math.round(mins / 1440)} day` : mins >= 120 ? `${Math.round(mins / 60)} hour` : `${mins} min`;
        out.push({
            key: `miss|${c.id}`,
            kind,
            group,
            costUsd: cost,
            tokens: missed,
            sessionId: chain.sessionId,
            project: chain.project,
            ts: c.ts,
            detail: kind === 'idle_expiry'
                ? `${k(missed)} tokens rewritten after a ${pause} pause`
                : `${k(missed)} tokens rewritten${mins >= 1 ? ` (${mins} min after the previous turn)` : ''}`,
        });
    }
    return out;
}
/** Tokens of a result times the price of writing it once and reading it on every later turn. */
function carryCost(chain, idx, tokens) {
    const c = chain.calls[idx];
    let turns = 0;
    for (let j = idx + 1; j < chain.calls.length && !chain.calls[j].afterCompaction; j++)
        turns++;
    const wp = writePricePerToken(c);
    const rp = readPricePerToken(c);
    if (wp === undefined || rp === undefined)
        return undefined; // unpriced model: not counted
    return { cost: tokens * (wp + rp * turns), turns };
}
function toolIndex(chain) {
    const m = new Map();
    for (const c of chain.calls)
        for (const t of c.toolUses)
            m.set(t.id, t);
    return m;
}
/** "npm test", "git diff", "Read", "mcp__github__get_file"… */
export function toolLabel(t) {
    if (!t)
        return 'unknown tool';
    if (t.command) {
        // Skip leading "cd <dir> &&" (quoted paths included) and sudo, to get the real command.
        const cmd = t.command.replace(/^(\s*cd\s+("[^"]*"|'[^']*'|\S+)\s*(&&|;)\s*|\s*sudo\s+)+/, '');
        const words = cmd.split(/\s+/).filter(Boolean);
        return words.slice(0, words[0] && /^(npm|pnpm|yarn|npx|git|cargo|go|python3?|uv|docker|make)$/.test(words[0]) ? 2 : 1).join(' ');
    }
    return t.name;
}
/** Big tool results that stay in context, and are paid for again, on every later turn. */
export function detectLargeOutputs(chain, opt) {
    const tools = toolIndex(chain);
    const out = [];
    chain.calls.forEach((c, idx) => {
        if (c.ts < opt.sinceMs)
            return;
        for (const r of c.incoming) {
            if (r.tokens < opt.minOutputTokens)
                continue;
            const t = tools.get(r.toolUseId);
            // Reading a file in full is covered by the repeated-read detector when it is wasteful.
            if (t?.name === 'Read')
                continue;
            // Only the part above the limit is avoidable: a trimmed result would still cost that much.
            const carried = carryCost(chain, idx, r.tokens - opt.minOutputTokens);
            if (!carried)
                continue;
            const { cost, turns } = carried;
            const label = toolLabel(t);
            out.push({
                key: `large|${r.toolUseId}`,
                kind: 'large_output',
                group: label,
                costUsd: cost,
                tokens: r.tokens,
                sessionId: chain.sessionId,
                project: chain.project,
                ts: c.ts,
                detail: `${label}: ${k(r.tokens)} tokens, carried ${turns} more turn${turns === 1 ? '' : 's'}${t?.command ? ` — ${short(t.command)}` : ''}`,
            });
        }
    });
    return out;
}
/**
 * A file read again with no edit by the agent in between. Shell commands can change files
 * too, so this is a strong hint rather than proof.
 */
export function detectRepeatedReads(chain, opt) {
    const resultAt = new Map();
    chain.calls.forEach((c, idx) => c.incoming.forEach((r) => resultAt.set(r.toolUseId, { idx, tokens: r.tokens })));
    const out = [];
    let seen = new Map(); // read key -> times read since the last edit
    for (const c of chain.calls) {
        if (c.afterCompaction)
            seen = new Map(); // re-reading after compaction is expected
        for (const t of c.toolUses) {
            // A shell command that names the file may have rewritten it (a screenshot, a build output).
            // Images and PDFs are usually regenerated by scripts (screenshots, renders), so any
            // shell command in between counts as a possible change for them.
            if (t.command) {
                for (const key of [...seen.keys()]) {
                    const name = key.split('#')[0].split(/[\\/]/).pop();
                    if ((name && t.command.includes(name)) || GENERATED.test(name))
                        seen.delete(key);
                }
                continue;
            }
            if (!t.filePath)
                continue;
            if (t.name !== 'Read') {
                const base = t.filePath;
                for (const key of [...seen.keys()])
                    if (key === base || key.startsWith(base + '#'))
                        seen.delete(key);
                continue;
            }
            const times = (seen.get(t.filePath) ?? 0) + 1;
            seen.set(t.filePath, times);
            if (times < 2)
                continue;
            const res = resultAt.get(t.id);
            if (!res || res.tokens < 200)
                continue;
            const at = chain.calls[res.idx];
            if (at.ts < opt.sinceMs)
                continue;
            const carried = carryCost(chain, res.idx, res.tokens);
            if (!carried)
                continue;
            const { cost } = carried;
            const file = t.filePath.split('#')[0];
            out.push({
                key: `read|${t.id}`,
                kind: 'repeated_read',
                group: file,
                costUsd: cost,
                tokens: res.tokens,
                sessionId: chain.sessionId,
                project: chain.project,
                ts: at.ts,
                detail: `${file.split(/[\\/]/).slice(-2).join('/')} read ${times}× without an edit in between (${k(res.tokens)} tokens)`,
            });
        }
    }
    return out;
}
export function detectAll(chain, opt) {
    return [...detectCacheMisses(chain, opt), ...detectLargeOutputs(chain, opt), ...detectRepeatedReads(chain, opt)];
}
