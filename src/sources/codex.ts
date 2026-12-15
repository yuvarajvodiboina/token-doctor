import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import zlib from 'node:zlib';
import type { Readable } from 'node:stream';
import type { Call, Chain, ToolResult, ToolUse } from '../types.ts';

/** Every Codex rollout under codexHome/sessions and archived_sessions; a plain copy wins over .zst. */
export function findCodexFiles(codexHome: string): string[] {
  const out = new Map<string, string>();
  const walk = (d: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && e.name.startsWith('rollout-') && /\.jsonl(\.zst)?$/.test(e.name)) {
        const key = p.replace(/\.zst$/, '');
        if (!out.has(key) || !p.endsWith('.zst')) out.set(key, p);
      }
    }
  };
  walk(path.join(codexHome, 'sessions'));
  walk(path.join(codexHome, 'archived_sessions'));
  return [...out.values()].sort();
}

/** True when this Node can read zstd-compressed rollouts (22.15+). */
export const canReadZstd = (): boolean => typeof (zlib as any).createZstdDecompress === 'function';

function openLines(file: string): Readable | undefined {
  const raw = fs.createReadStream(file);
  if (!file.endsWith('.zst')) return raw.setEncoding('utf8');
  if (!canReadZstd()) {
    raw.destroy();
    return undefined;
  }
  return raw.pipe((zlib as any).createZstdDecompress()).setEncoding('utf8');
}

/** Rough tokens of a tool output (a string, or a list of input_text / input_image parts). */
function outputWeight(output: unknown): number {
  if (typeof output === 'string') return Math.ceil(output.length / 4);
  if (!Array.isArray(output)) return output == null ? 0 : Math.ceil(JSON.stringify(output).length / 4);
  let w = 0;
  for (const p of output as Array<Record<string, unknown>>) {
    if (typeof p?.text === 'string') w += Math.ceil(p.text.length / 4);
    else if (typeof p?.type === 'string' && p.type.includes('image')) w += 1500;
    else w += 50;
  }
  return w;
}

/** The shell command of exec_command / shell / local_shell_call arguments, if any. */
function shellCommand(args: any): string | undefined {
  const c = args?.cmd ?? args?.command;
  if (typeof c === 'string') return c;
  if (Array.isArray(c) && c.every((x) => typeof x === 'string')) {
    // ["bash", "-lc", "npm test"] runs its last argument.
    if (c.length >= 3 && /^(ba|z)?sh$/.test(c[0]!) && c[1]!.startsWith('-')) return c[c.length - 1];
    return c.join(' ');
  }
  return undefined;
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

// Most rollout lines are messages, reasoning and UI events that cannot matter here. Only the
// line's own type (and its payload's) decides: nested history inside a line must not.
const HEAD = /^\{"timestamp":"[^"]*",(?:"ordinal":\d+,)?"type":"(\w+)"(?:,"payload":\{"type":"(\w+)")?/;
const KEEP_EVENTS = new Set(['token_count', 'context_compacted']);
const SKIP_ITEMS = new Set(['message', 'reasoning']);
function skip(line: string): boolean {
  const m = HEAD.exec(line.slice(0, 200));
  if (!m) return false; // unknown layout: parse it
  if (m[1] === 'event_msg') return !KEEP_EVENTS.has(m[2] ?? '');
  if (m[1] === 'response_item') return SKIP_ITEMS.has(m[2] ?? '');
  return false;
}

/**
 * Parse one Codex rollout. Each model response is a `token_usage_record` (deduplicated by
 * response id across forked threads); older rollouts only have `token_count` events, whose
 * `last_token_usage` is the response's usage. Codex `input_tokens` include the cached ones.
 */
export async function parseCodexFile(file: string): Promise<Chain | undefined> {
  const input = openLines(file);
  if (!input) return undefined;
  const chain: Chain = { agent: 'codex', file, sessionId: path.basename(file).replace(/\.jsonl(\.zst)?$/, ''), project: '', isSubagent: false, calls: [] };
  const turnModel = new Map<string, string>();
  let model = 'unknown';
  let pendingResults: ToolResult[] = [];
  let pendingUses: ToolUse[] = [];
  let pendingCompaction = false;
  let hasRecords = false;
  const fallback: Array<{ call: Call; uses: ToolUse[]; results: ToolResult[]; compaction: boolean }> = [];
  let lastTotal = -1;

  const addCall = (id: string, ts: number, m: string, u: any, list: 'main' | 'fallback'): void => {
    const total = num(u?.input_tokens);
    const cached = Math.min(num(u?.cached_input_tokens), total);
    const written = Math.min(num(u?.cache_write_input_tokens), total - cached);
    const call: Call = {
      id,
      ts,
      model: m,
      input: total - cached - written,
      cacheRead: cached,
      cacheWrite: written,
      cacheWrite5m: written,
      cacheWrite1h: 0,
      output: num(u?.output_tokens),
      afterCompaction: pendingCompaction,
      incoming: pendingResults,
      toolUses: pendingUses,
    };
    if (list === 'main') chain.calls.push(call);
    else fallback.push({ call, uses: pendingUses, results: pendingResults, compaction: pendingCompaction });
    pendingResults = [];
    pendingUses = [];
    pendingCompaction = false;
  };

  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (!line || skip(line)) continue;
      let o: any;
      try {
        o = JSON.parse(line);
      } catch {
        continue;
      }
      const p = o.payload ?? {};
      const ts = Date.parse(o.timestamp) || 0;
      switch (o.type) {
        case 'session_meta':
          if (typeof p.cwd === 'string' && !chain.project) chain.project = p.cwd;
          if (typeof (p.session_id ?? p.id) === 'string') chain.sessionId = p.session_id ?? p.id;
          chain.isSubagent = Boolean(p.parent_thread_id);
          break;
        case 'turn_context':
          if (typeof p.model === 'string') {
            model = p.model;
            if (typeof p.turn_id === 'string') turnModel.set(p.turn_id, p.model);
          }
          if (!chain.project && typeof p.cwd === 'string') chain.project = p.cwd;
          break;
        case 'compacted':
          pendingCompaction = true;
          pendingResults = [];
          break;
        case 'token_usage_record':
          if (typeof p.response_id !== 'string' || !p.usage) break;
          hasRecords = true;
          addCall(p.response_id, ts, turnModel.get(p.turn_id) ?? model, p.usage, 'main');
          break;
        case 'event_msg':
          if (p.type === 'context_compacted') {
            pendingCompaction = true;
            pendingResults = [];
          } else if (p.type === 'token_count' && !hasRecords && p.info?.last_token_usage) {
            // Repeated events carry the same cumulative total: count each response once.
            const total = num(p.info.total_token_usage?.total_tokens);
            if (total === lastTotal) break;
            lastTotal = total;
            addCall(`${chain.sessionId}#${total}`, ts, model, p.info.last_token_usage, 'fallback');
          }
          break;
        case 'response_item': {
          const t = p.type;
          if (t === 'function_call' || t === 'custom_tool_call' || t === 'local_shell_call') {
            const id = String(p.call_id ?? p.id ?? '');
            if (!id) break;
            let args: any = p.action ?? p.input;
            if (t === 'function_call' && typeof p.arguments === 'string') {
              try {
                args = JSON.parse(p.arguments);
              } catch {
                args = undefined;
              }
            }
            const name = t === 'local_shell_call' ? 'shell' : [p.namespace, p.name].filter(Boolean).join('__') || 'tool';
            const use: ToolUse = { id, name };
            // Codex's `exec` tool runs JavaScript that calls tools.exec_command({cmd: "…"}).
            const inner = typeof args === 'string' ? /exec_command\(\{\s*cmd:\s*(["'`])((?:\\.|(?!\1).)*)\1/.exec(args) : null;
            const cmd = inner ? inner[2]!.replace(/\\(.)/g, '$1') : shellCommand(args);
            if (cmd) use.command = cmd.trim().slice(0, 200);
            pendingUses.push(use);
          } else if (t === 'function_call_output' || t === 'custom_tool_call_output' || t === 'local_shell_call_output') {
            if (p.call_id) pendingResults.push({ toolUseId: String(p.call_id), weight: outputWeight(p.output), tokens: 0 });
          }
          break;
        }
      }
    }
  } catch {
    // A truncated or corrupt compressed file: keep what was read.
  }
  if (!hasRecords) for (const f of fallback) chain.calls.push(f.call);
  return chain.calls.length ? chain : undefined;
}
