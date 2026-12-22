import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cacheLifetime, ratesFor } from "./pricing.js";
export const defaultStateFile = () => path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'token-doctor', 'hook-state.json');
const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
const ASSISTANT = /"type":\s*"assistant"/;
/** The last API response recorded in a transcript, read backwards from the end of the file. */
export function lastUsage(file, maxBytes = 16 * 1024 * 1024) {
    let fd;
    try {
        fd = fs.openSync(file, 'r');
    }
    catch {
        return undefined;
    }
    try {
        const size = fs.fstatSync(fd).size;
        const CHUNK = 256 * 1024;
        let pos = size;
        let carry = '';
        while (pos > 0 && size - pos < maxBytes) {
            const len = Math.min(CHUNK, pos);
            pos -= len;
            const buf = Buffer.alloc(len);
            fs.readSync(fd, buf, 0, len, pos);
            const lines = (buf.toString('utf8') + carry).split('\n');
            // The first piece may be the end of a line that started in an earlier chunk.
            carry = pos > 0 ? lines.shift() : '';
            for (let i = lines.length - 1; i >= 0; i--) {
                const line = lines[i];
                if (!ASSISTANT.test(line) || !line.includes('"usage"'))
                    continue;
                let o;
                try {
                    o = JSON.parse(line);
                }
                catch {
                    continue;
                }
                const m = o.message;
                if (o.type !== 'assistant' || o.isApiErrorMessage || !m?.usage || m.model === '<synthetic>')
                    continue;
                const u = m.usage;
                return {
                    ts: Date.parse(o.timestamp) || 0,
                    model: typeof m.model === 'string' ? m.model : 'unknown',
                    input: num(u.input_tokens),
                    cacheRead: num(u.cache_read_input_tokens),
                    cacheWrite: num(u.cache_creation_input_tokens),
                    cacheWrite5m: num(u.cache_creation?.ephemeral_5m_input_tokens),
                    cacheWrite1h: num(u.cache_creation?.ephemeral_1h_input_tokens),
                    output: num(u.output_tokens),
                    // Fast mode is a session setting, so the next request is likely fast too: twice the price.
                    fast: u.speed === 'fast',
                };
            }
        }
        return undefined;
    }
    finally {
        fs.closeSync(fd);
    }
}
export const ago = (ms) => {
    const min = Math.round(ms / 60_000);
    if (min < 120)
        return `${min} minutes`;
    const h = Math.round(min / 60);
    if (h < 48)
        return `${h} hours`;
    return `${Math.round(h / 24)} days`;
};
const kTokens = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : `${Math.round(n / 1000)}k`);
const money = (n) => (n >= 10 ? `$${n.toFixed(0)}` : `$${n.toFixed(2)}`);
/** Whether the cache behind the next request has expired, and what that costs. */
export function expiry(input, now) {
    // On resume Claude Code says itself whether the cache is likely gone; trust that when given.
    if (input.prompt_cache_likely_expired === false)
        return undefined;
    const last = input.transcript_path ? lastUsage(input.transcript_path) : undefined;
    if (!last) {
        if (input.prompt_cache_likely_expired && input.context_tokens) {
            const idleMs = num(input.seconds_since_last_response) * 1000;
            return { idleMs, tokens: input.context_tokens, extraUsd: num(input.estimated_cache_write_usd), lastTs: now - idleMs };
        }
        return undefined;
    }
    const idleMs = now - last.ts;
    const life = cacheLifetime(last);
    if (idleMs < life.ms && !input.prompt_cache_likely_expired)
        return undefined;
    const tokens = input.context_tokens || last.input + last.cacheRead + last.cacheWrite + last.output;
    if (typeof input.estimated_cache_write_usd === 'number') {
        return { idleMs, tokens, extraUsd: input.estimated_cache_write_usd, lastTs: last.ts };
    }
    const r = ratesFor({ model: last.model, ts: now, input: 0, cacheRead: tokens, cacheWrite: 0, fast: last.fast });
    if (!r)
        return { idleMs, tokens, extraUsd: 0, lastTs: last.ts };
    const write = life.label === '1h' ? r.write1h : r.write5m;
    return { idleMs, tokens, extraUsd: tokens * (write - r.cacheRead), lastTs: last.ts };
}
function readState(file) {
    try {
        const o = JSON.parse(fs.readFileSync(file, 'utf8'));
        return o && typeof o === 'object' && !Array.isArray(o) ? o : {};
    }
    catch {
        return {};
    }
}
function writeState(file, state) {
    // Keep the newest 200 sessions.
    const entries = Object.entries(state)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 200);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(entries)));
    fs.renameSync(tmp, file);
}
/**
 * Handle one SessionStart or UserPromptSubmit event. Returns the JSON for Claude Code, or
 * undefined to stay silent. Each idle gap is reported once per session.
 */
export function runHook(input, opt) {
    const event = input.hook_event_name;
    if (event !== 'SessionStart' && event !== 'UserPromptSubmit')
        return undefined;
    if (event === 'SessionStart' && input.source !== 'resume' && input.source !== 'fork')
        return undefined;
    // Prompts that start with a tag come from automation (task notifications, other sessions), not a person.
    const typed = typeof input.prompt === 'string' && !input.prompt.trimStart().startsWith('<');
    if (event === 'UserPromptSubmit' && !typed)
        return undefined;
    // In blocking mode the first typed message carries the warning; a resume notice would use up the gap.
    if (event === 'SessionStart' && opt.block)
        return undefined;
    const e = expiry(input, opt.now);
    if (!e || e.tokens < opt.minTokens || e.extraUsd < opt.minUsd)
        return undefined;
    const key = input.session_id ?? input.transcript_path ?? '';
    const state = readState(opt.stateFile);
    if (key && state[key] === e.lastTs)
        return undefined;
    state[key] = e.lastTs;
    try {
        writeState(opt.stateFile, state);
    }
    catch {
        // Without state the message may repeat; that is better than failing the hook.
    }
    const what = `${kTokens(e.tokens)} tokens (about ${money(e.extraUsd)} more than with a warm cache)`;
    if (event === 'SessionStart') {
        return {
            systemMessage: `Token Doctor: this session's prompt cache expired ${ago(e.idleMs)} ago, so your next message re-sends ${what}. For a new task, a new session is cheaper.`,
        };
    }
    if (opt.block) {
        return {
            decision: 'block',
            reason: `Token Doctor: this session's prompt cache expired ${ago(e.idleMs)} ago, so this message would re-send ${what}. Send it again to go ahead, or run /clear first to start fresh.`,
        };
    }
    return {
        systemMessage: `Token Doctor: this session's prompt cache had expired (idle ${ago(e.idleMs)}), so this message re-sends ${what}. After a long break, a new session is cheaper for a new task.`,
    };
}
