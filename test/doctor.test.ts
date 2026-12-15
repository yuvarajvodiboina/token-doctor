import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.ts';
import { detectCacheMisses, detectLargeOutputs, detectRepeatedReads, toolLabel } from '../src/detectors.ts';
import { attributeResults, parseFile } from '../src/parse.ts';
import { callCost, priceFor } from '../src/pricing.ts';
import { clean, render, plain, tail } from '../src/report.ts';
import { parseSince } from '../src/since.ts';
import { Transcript, tempDir, tokensOf, write } from './helpers.ts';

const opt = { sinceMs: 0, minOutputTokens: 2000 };
const near = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

async function chainOf(t: Transcript) {
  const ch = await parseFile(write(tempDir(), 'p/s.jsonl', t));
  assert.ok(ch);
  attributeResults(ch);
  return ch;
}

test('one call per message id, even when Claude Code logs it on several lines', async () => {
  const t = new Transcript().noise('2026-12-01T10:00:00Z').assistant('m1', '2026-12-01T10:00:01Z', { input: 10, write: 5000, output: 300 }, { blocks: 4 });
  const ch = await chainOf(t);
  assert.equal(ch.calls.length, 1);
  assert.equal(ch.calls[0]!.output, 300);
  assert.equal(ch.calls[0]!.cacheWrite, 5000);
  assert.equal(ch.project, '/work/demo');
});

test('cost uses the right price row and the TTL multiplier', () => {
  assert.equal(priceFor('claude-opus-5-5')!.input, 4);
  assert.equal(priceFor('claude-opus-5')!.input, 5);
  assert.equal(priceFor('gpt-5'), undefined);
  const c = { id: 'x', ts: 0, model: 'claude-opus-5-5', input: 1e6, cacheRead: 1e6, cacheWrite: 2e6, cacheWrite5m: 1e6, cacheWrite1h: 1e6, output: 1e6, afterCompaction: false, incoming: [], toolUses: [] };
  // 1M input $4 + 1M 5m-write $5 + 1M 1h-write $8 + 1M read $0.20 + 1M output $20
  near(callCost(c)!, 37.2);
});

test('tool results are attributed from measured context growth', async () => {
  const t = new Transcript()
    .assistant('m1', '2026-12-01T10:00:00Z', { write: 10_000, output: 100 }, { tools: [{ id: 'a', name: 'Bash', input: { command: 'npm test' } }, { id: 'b', name: 'Bash', input: { command: 'ls' } }] })
    .toolResult('a', '2026-12-01T10:00:05Z', tokensOf(3000))
    .toolResult('b', '2026-12-01T10:00:05Z', tokensOf(1000))
    .assistant('m2', '2026-12-01T10:00:10Z', { read: 10_000, write: 4100, output: 50 });
  const ch = await chainOf(t);
  const [a, b] = ch.calls[1]!.incoming;
  // growth = 14100 - 10000 - 100 = 4000, split 3:1
  assert.equal(a!.tokens, 3000);
  assert.equal(b!.tokens, 1000);
});

test('cache rebuild uses the reason Claude Code logged', async () => {
  const t = new Transcript()
    .assistant('m1', '2026-12-01T10:00:00Z', { write: 50_000, output: 100 })
    .assistant('m2', '2026-12-01T10:01:00Z', { read: 1000, write: 50_200, output: 100 }, { miss: { type: 'tools_changed', tokens: 49_000 } });
  const [f, ...rest] = detectCacheMisses(await chainOf(t), opt);
  assert.equal(rest.length, 0);
  assert.equal(f!.kind, 'cache_rebuild');
  assert.equal(f!.group, 'tools_changed');
  assert.equal(f!.tokens, 49_000);
  // 1h write on Opus 5.5 is $8/M, a read would have been $0.20/M
  near(f!.costUsd, 49_000 * (8 - 0.2) / 1e6);
});

test('a rewrite after a pause longer than the cache lifetime is idle expiry', async () => {
  const t = new Transcript()
    .assistant('m1', '2026-12-01T10:00:00Z', { write: 50_000, output: 100 })
    .assistant('m2', '2026-12-01T12:00:00Z', { write: 50_200, output: 100 })
    .assistant('m3', '2026-12-01T12:10:00Z', { write: 50_400, output: 100 });
  const fs = detectCacheMisses(await chainOf(t), opt);
  assert.deepEqual(fs.map((f) => [f.kind, f.group]), [['idle_expiry', '1h'], ['cache_rebuild', 'unknown']]);
  assert.match(fs[0]!.detail, /2 hour pause/);
});

test('5-minute cache entries expire after 5 minutes', async () => {
  const t = new Transcript()
    .assistant('m1', '2026-12-01T10:00:00Z', { write: 50_000, ttl: '5m', output: 100 })
    .assistant('m2', '2026-12-01T10:07:00Z', { write: 50_200, ttl: '5m', output: 100 });
  const [f] = detectCacheMisses(await chainOf(t), opt);
  assert.equal(f!.kind, 'idle_expiry');
  assert.equal(f!.group, '5m');
});

test('healthy turns and the first turn after compaction are not flagged', async () => {
  const t = new Transcript()
    .assistant('m1', '2026-12-01T10:00:00Z', { write: 50_000, output: 100 })
    .assistant('m2', '2026-12-01T10:01:00Z', { read: 50_000, write: 300, output: 100 })
    .compact('2026-12-01T10:02:00Z')
    .assistant('m3', '2026-12-01T10:03:00Z', { write: 20_000, output: 100 });
  const ch = await chainOf(t);
  assert.equal(ch.calls[2]!.afterCompaction, true);
  assert.deepEqual(detectCacheMisses(ch, opt), []);
});

test('model switches are named when the log has no reason', async () => {
  const t = new Transcript()
    .assistant('m1', '2026-12-01T10:00:00Z', { write: 50_000, output: 100 })
    .assistant('m2', '2026-12-01T10:01:00Z', { write: 50_200, output: 100 }, { model: 'claude-sonnet-5-5' });
  const [f] = detectCacheMisses(await chainOf(t), opt);
  assert.equal(f!.group, 'model_changed');
});

test('large output costs the part above the limit: one write plus a read on every later turn until compaction', async () => {
  const t = new Transcript()
    .assistant('m1', '2026-12-01T10:00:00Z', { write: 10_000, output: 0 }, { tools: [{ id: 'a', name: 'Bash', input: { command: 'cd "/My Dir" && npm test -- --all' } }] })
    .toolResult('a', '2026-12-01T10:00:05Z', tokensOf(5000))
    .assistant('m2', '2026-12-01T10:00:10Z', { read: 10_000, write: 5000, output: 0 })
    .assistant('m3', '2026-12-01T10:00:20Z', { read: 15_000, write: 10, output: 0 })
    .assistant('m4', '2026-12-01T10:00:30Z', { read: 15_010, write: 10, output: 0 })
    .compact('2026-12-01T10:01:00Z')
    .assistant('m5', '2026-12-01T10:01:10Z', { write: 3000, output: 0 });
  const [f, ...rest] = detectLargeOutputs(await chainOf(t), opt);
  assert.equal(rest.length, 0);
  assert.equal(f!.group, 'npm test');
  assert.equal(f!.tokens, 5000);
  // 5000 tokens, of which 3000 are above the 2000-token limit.
  near(f!.costUsd, 3000 * (8 + 0.2 * 2) / 1e6);
  assert.match(f!.detail, /carried 2 more turns/);
});

test('repeated reads are flagged only without an edit in between', async () => {
  const read = (id: string) => ({ id, name: 'Read', input: { file_path: '/w/a.ts' } });
  const t = new Transcript()
    .assistant('m1', '2026-12-01T10:00:00Z', { write: 10_000 }, { tools: [read('r1')] })
    .toolResult('r1', '2026-12-01T10:00:01Z', tokensOf(1000))
    .assistant('m2', '2026-12-01T10:00:02Z', { read: 10_000, write: 1000 }, { tools: [read('r2')] })
    .toolResult('r2', '2026-12-01T10:00:03Z', tokensOf(1000))
    .assistant('m3', '2026-12-01T10:00:04Z', { read: 11_000, write: 1000 }, { tools: [{ id: 'e1', name: 'Edit', input: { file_path: '/w/a.ts' } }] })
    .toolResult('e1', '2026-12-01T10:00:05Z', 'done')
    .assistant('m4', '2026-12-01T10:00:06Z', { read: 12_000, write: 10 }, { tools: [read('r3')] })
    .toolResult('r3', '2026-12-01T10:00:07Z', tokensOf(1000))
    .assistant('m5', '2026-12-01T10:00:08Z', { read: 12_010, write: 1000 });
  const fs = detectRepeatedReads(await chainOf(t), opt);
  assert.equal(fs.length, 1);
  assert.equal(fs[0]!.key, 'read|r2');
  assert.equal(fs[0]!.group, '/w/a.ts');
});

test('a shell command naming the file in between means it may have changed', async () => {
  const t = new Transcript()
    .assistant('m1', '2026-12-01T10:00:00Z', { write: 10_000 }, { tools: [{ id: 'r1', name: 'Read', input: { file_path: '/tmp/shot.png' } }] })
    .toolResult('r1', '2026-12-01T10:00:01Z', tokensOf(1000))
    .assistant('m2', '2026-12-01T10:00:02Z', { read: 10_000, write: 1000 }, { tools: [{ id: 'b1', name: 'Bash', input: { command: 'screencapture -x /tmp/shot.png' } }] })
    .toolResult('b1', '2026-12-01T10:00:03Z', '')
    .assistant('m3', '2026-12-01T10:00:04Z', { read: 11_000, write: 10 }, { tools: [{ id: 'r2', name: 'Read', input: { file_path: '/tmp/shot.png' } }] })
    .toolResult('r2', '2026-12-01T10:00:05Z', tokensOf(1000))
    .assistant('m4', '2026-12-01T10:00:06Z', { read: 11_010, write: 1000 });
  assert.deepEqual(detectRepeatedReads(await chainOf(t), opt), []);
  // An image regenerated by a script that does not name it is not flagged either.
  const t2 = new Transcript();
  t2.lines = t.lines.map((l) => l.replace('screencapture -x /tmp/shot.png', './shot.sh'));
  assert.deepEqual(detectRepeatedReads(await chainOf(t2), opt), []);
});

test('resumed sessions that copy history are counted once', async () => {
  const dir = tempDir();
  const original = new Transcript('s1')
    .assistant('m1', '2026-12-01T10:00:00Z', { write: 50_000, output: 100 })
    .assistant('m2', '2026-12-01T10:01:00Z', { read: 1000, write: 50_200, output: 100 }, { miss: { type: 'system_changed', tokens: 49_000 } });
  const resumed = new Transcript('s2');
  resumed.lines = [...original.lines];
  resumed.assistant('m3', '2026-12-01T11:00:00Z', { read: 50_300, write: 100, output: 100 });
  write(dir, 'p/s1.jsonl', original);
  write(dir, 'p/s2.jsonl', resumed);
  const a = await analyze({ agents: ["claude"], dir, ...opt });
  assert.equal(a.summary.calls, 3);
  assert.equal(a.groups.length, 1);
  assert.equal(a.groups[0]!.count, 1);
  const text = render(a, { top: 5, details: true, sinceLabel: 'ever', style: plain });
  assert.match(text, /Cache rebuilt: system prompt changed/);
});

test('--project and --since filter what is reported', async () => {
  const dir = tempDir();
  write(dir, 'a/s1.jsonl', new Transcript('s1', '/work/alpha').assistant('m1', '2026-12-01T10:00:00Z', { write: 1000, output: 10 }));
  write(dir, 'b/s2.jsonl', new Transcript('s2', '/work/beta').assistant('m2', '2026-12-05T10:00:00Z', { write: 1000, output: 10 }));
  assert.equal((await analyze({ agents: ["claude"], dir, ...opt, project: 'beta' })).summary.calls, 1);
  assert.equal((await analyze({ agents: ["claude"], dir, ...opt, sinceMs: Date.parse('2026-12-03T00:00:00Z') })).summary.calls, 1);
});

test('empty history renders a helpful message', async () => {
  const a = await analyze({ agents: ["claude"], dir: tempDir(), ...opt });
  assert.match(render(a, { top: 5, details: false, sinceLabel: 'in the last 7d', style: plain, searched: 'Claude Code' }), /No Claude Code activity found in the last 7d/);
});

test('command labels skip cd and keep the meaningful words', () => {
  const b = (command: string) => toolLabel({ id: 'x', name: 'Bash', command });
  assert.equal(b('cd "/a b/c" && npm run build'), 'npm run');
  assert.equal(b("cd '/x' ; cd y && git diff HEAD"), 'git diff');
  assert.equal(b('sed -n 1,400p file'), 'sed');
  assert.equal(toolLabel({ id: 'x', name: 'mcp__github__get_file' }), 'mcp__github__get_file');
});

test('--since accepts relative spans and dates', () => {
  const now = Date.parse('2026-12-14T12:00:00Z');
  assert.equal(parseSince('7d', now), now - 7 * 86_400_000);
  assert.equal(parseSince('24h', now), now - 86_400_000);
  assert.equal(parseSince('2026-12-01'), new Date('2026-12-01T00:00:00').getTime());
  assert.throws(() => parseSince('last week'), /Can't read --since/);
});

test('escape sequences from logs never reach the terminal', async () => {
  const dir = tempDir();
  const ts = (m: number) => new Date(Date.UTC(2026, 11, 1, 10, m)).toISOString();
  const t = new Transcript('s-esc', '/home/u/proj');
  const evil = '\u001b]0;pwned\u0007\u001b[2J\u009b31mrm -rf build';
  t.assistant('m1', ts(0), { write: 10_000, output: 10 }, { tools: [{ id: 'b1', name: 'Bash', input: { command: evil } }] });
  t.toolResult('b1', ts(1), 'x'.repeat(40_000));
  t.assistant('m2', ts(2), { read: 10_000, write: 10_000, output: 10 });
  t.assistant('m3', ts(3), { read: 20_000, write: 100, output: 10 });
  write(dir, 'proj/s.jsonl', t);
  const a = await analyze({ agents: ["claude"], dir, sinceMs: 0, minOutputTokens: 2000 });
  const out = render(a, { top: 5, details: true, sinceLabel: 'ever', style: plain });
  assert.ok(out.includes('rm -rf build'), 'the command is still shown');
  assert.doesNotMatch(out, /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
  assert.equal(clean('a\u001b[2Jb\nc'), 'a[2Jbc');
});

test('Windows paths are shortened like POSIX ones', () => {
  assert.equal(tail('C:\\Users\\dev\\myproj', 1), 'myproj');
  assert.equal(tail('C:\\Users\\dev\\src\\app.ts', 2), 'src/app.ts');
  assert.equal(tail('/home/u/src/app.ts', 2), 'src/app.ts');
});

test('damaged usage fields count as zero instead of corrupting totals', async () => {
  const dir = tempDir();
  const line = (id: string, usage: object) =>
    JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), cwd: '/p', message: { id, model: 'claude-opus-5-5', usage, content: [] } });
  const fs = await import('node:fs');
  const path = await import('node:path');
  fs.mkdirSync(path.join(dir, 'p'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'p', 's.jsonl'),
    [line('a', { input_tokens: '5', output_tokens: null }), line('b', { input_tokens: 10, output_tokens: -3, cache_read_input_tokens: NaN })].join('\n'),
  );
  const a = await analyze({ agents: ["claude"], dir, sinceMs: 0, minOutputTokens: 2000 });
  assert.equal(a.summary.calls, 2);
  assert.equal(a.summary.inputTokens, 10);
  assert.equal(a.summary.outputTokens, 0);
  assert.equal(typeof a.summary.costUsd, 'number');
});

test('calls on a model with no known price produce no findings, as they add no spend', async () => {
  const m = { model: 'codex-auto-review' };
  const t = new Transcript()
    .assistant('m1', '2026-12-01T10:00:00Z', { write: 50_000, output: 100 }, { ...m, tools: [{ id: 'a', name: 'Bash', input: { command: 'cat big.log' } }] })
    .toolResult('a', '2026-12-01T10:00:05Z', tokensOf(9000))
    .assistant('m2', '2026-12-01T12:00:00Z', { write: 59_200, output: 100 }, m)
    .assistant('m3', '2026-12-01T12:01:00Z', { read: 59_300, write: 100, output: 100 }, m);
  const ch = await chainOf(t);
  assert.deepEqual(detectCacheMisses(ch, opt), []);
  assert.deepEqual(detectLargeOutputs(ch, opt), []);
  const dir = tempDir();
  write(dir, 'p/s.jsonl', t);
  const a = await analyze({ agents: ['claude'], dir, ...opt });
  assert.equal(a.summary.unpricedCalls, 3);
  assert.equal(a.groups.length, 0);
});
