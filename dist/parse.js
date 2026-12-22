import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { noBom, walkFiles } from "./walk.js";
/** Every .jsonl file under dir, recursively (session files and subagents/*.jsonl). */
export function findLogFiles(dir) {
    return walkFiles(dir, (name) => name.endsWith('.jsonl'));
}
const FILE_TOOLS = new Set(['Read', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
/** Rough token estimate for one tool_result content value, used only as a split weight. */
export function estimateWeight(content) {
    if (typeof content === 'string')
        return Math.ceil(content.length / 4);
    if (!Array.isArray(content))
        return 0;
    let w = 0;
    for (const b of content) {
        if (b?.type === 'text' && typeof b.text === 'string')
            w += Math.ceil(b.text.length / 4);
        else if (b?.type === 'image')
            w += 1500;
        else if (b?.type === 'document')
            w += 2000;
        else
            w += 50;
    }
    return w;
}
/** Usage fields as finite, non-negative numbers, whatever a damaged log holds. */
const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
function toolUseFrom(b) {
    const t = { id: String(b.id), name: String(b.name) };
    const input = b.input ?? {};
    if (FILE_TOOLS.has(t.name)) {
        const fp = input.file_path ?? input.notebook_path;
        if (typeof fp === 'string')
            t.filePath = fp;
        if (t.name === 'Read')
            t.ranged = input.offset != null || input.limit != null || input.pages != null;
        if (t.name === 'Read' && t.ranged && t.filePath)
            t.filePath += `#${input.offset ?? ''}:${input.limit ?? ''}:${input.pages ?? ''}`;
    }
    if (t.name === 'Bash' && typeof input.command === 'string')
        t.command = input.command.trim().slice(0, 200);
    return t;
}
// Lines that cannot matter are skipped before JSON.parse: logs can be hundreds of MB.
const RELEVANT = /"type":"assistant"|"tool_result"|"compact_boundary"/;
/**
 * Parse one Claude Code transcript into a chain of deduplicated API calls.
 * Claude Code writes one line per content block, repeating the same usage on each,
 * so calls are keyed by message id.
 */
export async function parseFile(file) {
    const chain = {
        agent: 'claude',
        file,
        sessionId: path.basename(file, '.jsonl'),
        project: '',
        isSubagent: file.includes(`${path.sep}subagents${path.sep}`),
        calls: [],
    };
    const byId = new Map();
    let pending = [];
    let pendingCompaction = false;
    const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
    let first = true;
    for await (let line of rl) {
        if (first) {
            line = noBom(line);
            first = false;
        }
        if (!line || !RELEVANT.test(line))
            continue;
        let o;
        try {
            o = JSON.parse(line);
        }
        catch {
            continue; // a partially written last line, for example
        }
        if (!chain.project && typeof o.cwd === 'string')
            chain.project = o.cwd;
        // Subagent files carry their parent's session id, which groups them under that session.
        if (typeof o.sessionId === 'string')
            chain.sessionId = o.sessionId;
        if (o.type === 'system' && o.subtype === 'compact_boundary') {
            pendingCompaction = true;
            pending = [];
            continue;
        }
        if (o.type === 'user' && Array.isArray(o.message?.content)) {
            for (const b of o.message.content) {
                if (b?.type === 'tool_result' && b.tool_use_id) {
                    pending.push({ toolUseId: String(b.tool_use_id), weight: estimateWeight(b.content), tokens: 0 });
                }
            }
            continue;
        }
        if (o.type !== 'assistant' || o.isApiErrorMessage)
            continue;
        const m = o.message;
        if (typeof m?.id !== 'string' || !m.id || !m.usage || typeof m.usage !== 'object' || m.model === '<synthetic>')
            continue;
        const u = m.usage;
        const blocks = Array.isArray(m.content) ? m.content : [];
        let call = byId.get(m.id);
        if (!call) {
            call = {
                id: m.id,
                ts: Date.parse(o.timestamp) || 0,
                model: typeof m.model === 'string' ? m.model : 'unknown',
                version: typeof o.version === 'string' ? o.version : undefined,
                input: 0,
                cacheRead: 0,
                cacheWrite: 0,
                cacheWrite5m: 0,
                cacheWrite1h: 0,
                output: -1,
                afterCompaction: pendingCompaction,
                incoming: pending,
                toolUses: [],
            };
            pending = [];
            pendingCompaction = false;
            byId.set(m.id, call);
            chain.calls.push(call);
        }
        // Repeated lines carry the same input usage; the last one has the final output count.
        if (num(u.output_tokens) >= call.output) {
            call.input = num(u.input_tokens);
            call.cacheRead = num(u.cache_read_input_tokens);
            call.cacheWrite = num(u.cache_creation_input_tokens);
            call.cacheWrite5m = num(u.cache_creation?.ephemeral_5m_input_tokens);
            call.cacheWrite1h = num(u.cache_creation?.ephemeral_1h_input_tokens);
            call.output = num(u.output_tokens);
            call.fast = u.speed === 'fast';
        }
        const reason = m.diagnostics?.cache_miss_reason;
        if (reason?.type) {
            call.missReason = String(reason.type);
            if (num(reason.cache_missed_input_tokens))
                call.missTokens = num(reason.cache_missed_input_tokens);
        }
        for (const b of blocks) {
            if (b?.type === 'tool_use' && b.id && !call.toolUses.some((t) => t.id === b.id))
                call.toolUses.push(toolUseFrom(b));
        }
    }
    for (const c of chain.calls)
        if (c.output < 0)
            c.output = 0;
    return chain.calls.length ? chain : undefined;
}
export const contextSize = (c) => c.input + c.cacheRead + c.cacheWrite;
/**
 * Turn rough weights into tokens using the measured growth of the context between calls:
 * growth = context(k) - context(k-1) - output(k-1). Parallel results share it by weight,
 * each capped at 2x its estimate (newer Claude tokenizers measure about 1.4x the 4-characters-per-token guess) so other new content (reminders, attachments) isn't blamed on it.
 */
export function attributeResults(chain) {
    for (let k = 1; k < chain.calls.length; k++) {
        const c = chain.calls[k];
        const prev = chain.calls[k - 1];
        if (!c.incoming.length || c.afterCompaction)
            continue;
        const growth = contextSize(c) - contextSize(prev) - prev.output;
        if (growth <= 0)
            continue;
        const total = c.incoming.reduce((s, r) => s + r.weight, 0);
        if (!total)
            continue;
        for (const r of c.incoming)
            r.tokens = Math.round(Math.min((growth * r.weight) / total, r.weight * 2));
    }
}
