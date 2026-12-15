import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Call, Chain, ToolResult, ToolUse } from '../types.ts';

/** Gemini CLI chat logs: <home>/tmp/<project hash>/chats/**.jsonl (and legacy .json). */
export function findGeminiFiles(geminiHome: string): string[] {
  const out: string[] = [];
  const tmp = path.join(geminiHome, 'tmp');
  let projects: fs.Dirent[];
  try {
    projects = fs.readdirSync(tmp, { withFileTypes: true });
  } catch {
    return out;
  }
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
      else if (e.isFile() && /\.jsonl?$/.test(e.name)) out.push(p);
    }
  };
  for (const pr of projects) if (pr.isDirectory()) walk(path.join(tmp, pr.name, 'chats'));
  return out.sort();
}

/** Gemini CLI names a project by the SHA-256 of its root path. */
export const projectHash = (dir: string): string => crypto.createHash('sha256').update(dir).digest('hex');

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

/**
 * Parse one Gemini CLI session. JSONL files start with a metadata line, then one message per
 * line, plus `$set`, `$patch` and `$rewindTo` lines. Rewound messages were still billed, so
 * they are kept. `tokens.input` is the prompt count, which includes `tokens.cached`.
 * `knownDirs` maps project hashes back to paths seen elsewhere.
 */
export async function parseGeminiFile(file: string, knownDirs: Map<string, string>): Promise<Chain | undefined> {
  let text: string;
  try {
    text = await fs.promises.readFile(file, 'utf8');
  } catch {
    return undefined;
  }
  const messages = new Map<string, any>();
  let meta: any = {};
  const take = (o: any): void => {
    if (!o || typeof o !== 'object') return;
    if (o.$set && typeof o.$set === 'object') meta = { ...meta, ...o.$set };
    else if (o.$patch && typeof o.$patch === 'object') {
      const id = o.$patch.id;
      if (typeof id === 'string' && messages.has(id)) messages.set(id, { ...messages.get(id), ...o.$patch });
    } else if (typeof o.id === 'string' && typeof o.type === 'string') messages.set(o.id, { ...messages.get(o.id), ...o });
    else if (typeof o.sessionId === 'string') meta = { ...meta, ...o };
  };
  if (file.endsWith('.json')) {
    try {
      const o = JSON.parse(text);
      take({ ...o, messages: undefined });
      for (const m of Array.isArray(o.messages) ? o.messages : []) take(m);
    } catch {
      return undefined;
    }
  } else {
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        take(JSON.parse(line));
      } catch {
        // a partially written last line
      }
    }
  }
  const hash = typeof meta.projectHash === 'string' ? meta.projectHash : '';
  const chain: Chain = {
    agent: 'gemini',
    file,
    sessionId: typeof meta.sessionId === 'string' ? meta.sessionId : path.basename(file).replace(/\.jsonl?$/, ''),
    project: knownDirs.get(hash) ?? (hash ? `gemini project ${hash.slice(0, 8)}` : ''),
    isSubagent: path.basename(path.dirname(file)) !== 'chats',
    calls: [],
  };
  let incoming: ToolResult[] = [];
  for (const m of messages.values()) {
    if (m.type !== 'gemini') continue;
    const t = m.tokens;
    const uses: ToolUse[] = [];
    const results: ToolResult[] = [];
    for (const tc of Array.isArray(m.toolCalls) ? m.toolCalls : []) {
      if (!tc?.id) continue;
      const u: ToolUse = { id: String(tc.id), name: String(tc.name ?? 'tool') };
      const cmd = tc.args?.command;
      if (typeof cmd === 'string') u.command = cmd.trim().slice(0, 200);
      const fp = tc.args?.file_path ?? tc.args?.absolute_path;
      if (typeof fp === 'string' && /read_file|write_file|replace|edit/i.test(u.name)) {
        u.filePath = fp;
        if (/read_file/i.test(u.name)) {
          u.name = 'Read';
          u.ranged = tc.args?.offset != null || tc.args?.limit != null;
          if (u.ranged) u.filePath += `#${tc.args.offset ?? ''}:${tc.args.limit ?? ''}:`;
        }
      }
      uses.push(u);
      // The result goes back to the model with the next request.
      if (tc.result != null) results.push({ toolUseId: u.id, weight: Math.ceil(JSON.stringify(tc.result).length / 4), tokens: 0 });
    }
    if (t && typeof t === 'object') {
      // Prompt tokens of Gemini's built-in tools (search, code execution) are billed as input too.
      const prompt = num(t.input) + num(t.tool);
      const cached = Math.min(num(t.cached), prompt);
      const call: Call = {
        id: `gemini:${chain.sessionId}:${m.id}`,
        ts: Date.parse(m.timestamp) || 0,
        model: String(m.model ?? 'unknown'),
        input: prompt - cached,
        cacheRead: cached,
        cacheWrite: 0,
        cacheWrite5m: 0,
        cacheWrite1h: 0,
        // Thinking tokens are billed as output.
        output: num(t.output) + num(t.thoughts),
        afterCompaction: false,
        incoming,
        toolUses: uses,
      };
      chain.calls.push(call);
      incoming = results;
    } else {
      // Usage not recorded on this message: its results still reach the next request.
      incoming = [...incoming, ...results];
    }
  }
  return chain.calls.length ? chain : undefined;
}
