/**
 * Writes the fixed logs behind golden.test.ts: every agent, every finding kind, and the cases
 * that broke before (zeroed copies in resumed sessions, fast mode, long-context tiers, compaction).
 * Run once with `node test/golden-make.ts`; the files are committed and never change by themselves.
 */
import fs from 'node:fs';
import path from 'node:path';
import { projectHash } from '../src/sources/gemini.ts';
import { Transcript, tokensOf } from './helpers.ts';

const root = path.join(import.meta.dirname, 'fixtures', 'golden');
fs.rmSync(root, { recursive: true, force: true });
const put = (rel: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};
const at = (day: number, hh: number, mm: number, ss = 0) => new Date(Date.UTC(2026, 11, day, hh, mm, ss)).toISOString();

// Claude Code, main session: shell output, an MCP result, a file read twice, idle expiry,
// a server-reported rebuild, a compaction and a fast-mode turn.
const a = new Transcript('sess-a', '/work/shop')
  .assistant('a1', at(2, 9, 0), { write: 20_000, output: 300 }, { tools: [{ id: 'ta1', name: 'Bash', input: { command: 'cd /work/shop && npm test -- --all' } }] })
  .toolResult('ta1', at(2, 9, 0, 30), tokensOf(12_000))
  .assistant('a2', at(2, 9, 1), { read: 20_300, write: 12_100, output: 200 }, { tools: [{ id: 'ta2', name: 'Read', input: { file_path: '/work/shop/src/big.ts' } }] })
  .toolResult('ta2', at(2, 9, 1, 10), tokensOf(6_000))
  .assistant('a3', at(2, 9, 2), { read: 32_600, write: 6_050, output: 150 }, { tools: [{ id: 'ta3', name: 'mcp__github__search_code', input: { q: 'cart' } }] })
  .toolResult('ta3', at(2, 9, 2, 20), tokensOf(9_000))
  .assistant('a4', at(2, 9, 3), { read: 38_800, write: 9_100, output: 120 }, { tools: [{ id: 'ta4', name: 'Read', input: { file_path: '/work/shop/src/big.ts' } }] })
  .toolResult('ta4', at(2, 9, 3, 10), tokensOf(6_000))
  .assistant('a5', at(2, 9, 4), { read: 48_000, write: 6_100, output: 400 }, { blocks: 3 })
  .noise(at(2, 9, 5))
  // Two hours later: the one-hour cache has expired and the whole prefix is written again.
  .assistant('a6', at(2, 11, 10), { input: 5, write: 54_600, output: 250 })
  .assistant('a7', at(2, 11, 12), { read: 4_000, write: 51_000, output: 90 }, { miss: { type: 'tools_changed', tokens: 50_000 } })
  .compact(at(2, 11, 20))
  .assistant('a8', at(2, 11, 21), { write: 8_000, output: 500 })
  .assistant('a9', at(3, 8, 0), { read: 8_000, write: 300, output: 2_000 });
// a9 ran in fast mode.
a.lines = a.lines.map((l) => (l.includes('"id":"a9"') ? l.replace('"output_tokens":2000', '"output_tokens":2000,"speed":"fast"') : l));
put('claude/projects/-work-shop/sess-a.jsonl', a.text());

// A subagent of that session on Sonnet with a 5-minute cache, idle for 12 minutes.
const sub = new Transcript('sess-a', '/work/shop')
  .assistant('s1', at(2, 9, 30), { write: 15_000, ttl: '5m', output: 100 }, { model: 'claude-sonnet-5-5' })
  .assistant('s2', at(2, 9, 31), { read: 15_100, write: 400, ttl: '5m', output: 100 }, { model: 'claude-sonnet-5-5' })
  .assistant('s3', at(2, 9, 43), { write: 15_600, ttl: '5m', output: 80 }, { model: 'claude-sonnet-5-5' });
put('claude/projects/-work-shop/sess-a/subagents/agent-x1.jsonl', sub.text());

// A resumed session: it copies a1 and a2 with the usage zeroed, then continues on Haiku with a
// prompt over 100K tokens (the higher tier) after a three-hour break.
const c = new Transcript('sess-c', '/work/shop')
  .assistant('a1', at(2, 9, 0), {}, { tools: [{ id: 'ta1', name: 'Bash', input: { command: 'cd /work/shop && npm test -- --all' } }] })
  .assistant('a2', at(2, 9, 1), {})
  .assistant('c1', at(5, 14, 0), { input: 120_000, output: 800 }, { model: 'claude-haiku-5-5' })
  .assistant('c2', at(5, 14, 1), { input: 2_000, output: 100 }, { model: 'claude-haiku-5-5' });
put('claude/projects/-work-shop/sess-c.jsonl', c.text());

// Another project on Opus 4.1 (the older, higher price), with a model switch rebuild.
const d = new Transcript('sess-d', '/work/blog')
  .assistant('d1', at(3, 16, 0), { write: 30_000, output: 600 }, { model: 'claude-opus-4-1-20250805' })
  .assistant('d2', at(3, 16, 1), { write: 30_700, output: 300 }, { model: 'claude-opus-5-5' });
put('claude/projects/-work-blog/sess-d.jsonl', d.text());

// Codex: usage records per response, a large exec output, then a 45-minute pause (cache: 30 min).
const roll = (ts: string, type: string, payload: object) => JSON.stringify({ timestamp: ts, ordinal: 1, type, payload });
const cu = (input: number, cached: number, output = 50) => ({ input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: 0, output_tokens: output, reasoning_output_tokens: 0, total_tokens: input + output });
put(
  'codex/sessions/2026/12/04/rollout-2026-12-04T10-00-00-cx1.jsonl',
  [
    roll(at(4, 10, 0), 'session_meta', { id: 'cx-1', session_id: 'cx-1', cwd: '/work/api' }),
    roll(at(4, 10, 0, 1), 'turn_context', { turn_id: 't1', model: 'gpt-6.1-sol', cwd: '/work/api' }),
    roll(at(4, 10, 0, 2), 'response_item', { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: 'cargo build --release' }), call_id: 'k1' }),
    roll(at(4, 10, 0, 3), 'token_usage_record', { response_id: 'r1', turn_id: 't1', usage: cu(20_000, 0) }),
    roll(at(4, 10, 0, 4), 'event_msg', { type: 'token_count', info: { last_token_usage: cu(20_000, 0), total_token_usage: cu(20_000, 0) } }),
    roll(at(4, 10, 0, 30), 'response_item', { type: 'function_call_output', call_id: 'k1', output: tokensOf(10_000) }),
    roll(at(4, 10, 1), 'token_usage_record', { response_id: 'r2', turn_id: 't1', usage: cu(30_100, 20_000, 80) }),
    roll(at(4, 10, 46), 'token_usage_record', { response_id: 'r3', turn_id: 't1', usage: cu(30_300, 0, 60) }),
    '{"broken',
  ].join('\n') + '\n',
);

// Gemini CLI: a prompt over 200K tokens (long-context price), a shell call, a patch line.
const groot = '/work/ml';
put(
  `gemini/tmp/${projectHash(groot)}/chats/session-2026-12-05T08-00-g1.jsonl`,
  [
    { sessionId: 'g-1', projectHash: projectHash(groot), startTime: at(5, 8, 0) },
    { id: 'u1', type: 'user', timestamp: at(5, 8, 0), content: 'train it' },
    { id: 'm1', type: 'gemini', timestamp: at(5, 8, 1), model: 'gemini-3.1-pro', tokens: { input: 250_000, cached: 0, output: 900, thoughts: 300, tool: 1_000, total: 252_200 }, toolCalls: [{ id: 'gt1', name: 'run_shell_command', args: { command: 'python train.py --epochs 3' }, result: [{ functionResponse: { response: { output: tokensOf(7_000) } } }] }] },
    { $patch: { id: 'm1', model: 'gemini-3.1-pro' } },
    { id: 'm2', type: 'gemini', timestamp: at(5, 8, 2), model: 'gemini-3.1-pro', tokens: { input: 258_500, cached: 251_000, output: 100, total: 258_600 } },
  ].map((x) => JSON.stringify(x)).join('\n') + '\n',
);
console.log('golden fixtures written');
