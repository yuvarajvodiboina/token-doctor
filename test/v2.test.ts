import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { analyze, collect, windowOf } from '../src/analyze.ts';
import { check, parseWasteLimit, renderGithub } from '../src/check.ts';
import { change, compare } from '../src/compare.ts';
import { detectCacheMisses } from '../src/detectors.ts';
import * as fix from '../src/fix.ts';
import { lastUsage, runHook } from '../src/hook.ts';
import { renderHtml } from '../src/html.ts';
import { attributeResults } from '../src/parse.ts';
import { callCost, cacheLifetime, priceFor, providerOf, ratesFor } from '../src/pricing.ts';
import { commandLabel } from '../src/labels.ts';
import { redact } from '../src/redact.ts';
import { parseCodexFile } from '../src/sources/codex.ts';
import { parseGeminiFile, projectHash } from '../src/sources/gemini.ts';
import type { Call } from '../src/types.ts';
import { Transcript, tempDir, tokensOf, write } from './helpers.ts';

const near = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);
const CLI = path.join(import.meta.dirname, '..', 'src', 'cli.ts');

const call = (o: Partial<Call>): Call => ({
  id: 'x',
  ts: Date.parse('2026-12-10T10:00:00Z'),
  model: 'claude-opus-5-5',
  input: 0,
  cacheRead: 0,
  cacheWrite: 0,
  cacheWrite5m: 0,
  cacheWrite1h: 0,
  output: 0,
  afterCompaction: false,
  incoming: [],
  toolUses: [],
  ...o,
});

// ---------- pricing

test('OpenAI prompts over 272K tokens are billed at the long-context rate', () => {
  const short = call({ model: 'gpt-6.2-sol', input: 100_000, cacheRead: 100_000, output: 1000 });
  near(callCost(short)!, (100_000 * 2 + 100_000 * 0.1 + 1000 * 10) / 1e6);
  const long = call({ model: 'gpt-6.2-sol', input: 100_000, cacheRead: 200_000, output: 1000 });
  near(callCost(long)!, (100_000 * 4 + 200_000 * 0.2 + 1000 * 15) / 1e6);
  assert.equal(priceFor('gpt-5.4-mini')!.input, 0.75, 'a more specific prefix wins');
  assert.equal(priceFor('gpt-5.4')!.input, 2.5);
});

test('Gemini prices switch on their date', () => {
  assert.equal(priceFor('gemini-3.8-flash', Date.parse('2026-12-31T23:00:00Z'))!.input, 0.75);
  assert.equal(priceFor('gemini-3.8-flash', Date.parse('2027-01-01T00:00:00Z'))!.input, 1.5);
  assert.equal(ratesFor(call({ model: 'gemini-3.1-pro', input: 250_000 }))!.input, 4 / 1e6);
});

test('cache lifetime follows the provider, also for unpriced models', () => {
  assert.equal(cacheLifetime(call({ model: 'gpt-6.1-sol' })).label, '30m');
  assert.equal(cacheLifetime(call({ model: 'codex-auto-review' })).label, '30m');
  assert.equal(cacheLifetime(call({ cacheWrite: 10, cacheWrite1h: 10 })).label, '1h');
  assert.equal(cacheLifetime(call({ cacheWrite: 10, cacheWrite5m: 10 })).label, '5m');
  assert.equal(providerOf('gemini-9'), 'google');
});

// ---------- Codex

const rollLine = (ts: string, type: string, payload: object) => JSON.stringify({ timestamp: ts, ordinal: 1, type, payload });
const usage = (input: number, cached: number, output = 50) => ({ input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: 0, output_tokens: output, reasoning_output_tokens: 0, total_tokens: input + output });

function rollout(): string[] {
  return [
    rollLine('2026-12-10T10:00:00.000Z', 'session_meta', { id: 'cx-1', session_id: 'cx-1', cwd: '/work/app' }),
    rollLine('2026-12-10T10:00:00.100Z', 'turn_context', { turn_id: 't1', model: 'gpt-6.1-sol', cwd: '/work/app' }),
    rollLine('2026-12-10T10:00:01.000Z', 'response_item', { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: 'npm test' }), call_id: 'c1' }),
    rollLine('2026-12-10T10:00:01.100Z', 'token_usage_record', { response_id: 'r1', turn_id: 't1', usage: usage(10_000, 0) }),
    rollLine('2026-12-10T10:00:01.200Z', 'event_msg', { type: 'token_count', info: { last_token_usage: usage(10_000, 0), total_token_usage: usage(10_000, 0) } }),
    rollLine('2026-12-10T10:00:02.000Z', 'response_item', { type: 'function_call_output', call_id: 'c1', output: tokensOf(8000) }),
    rollLine('2026-12-10T10:00:03.000Z', 'response_item', { type: 'custom_tool_call', name: 'exec', input: 'await tools.exec_command({cmd:"cat big.log"})', call_id: 'c2' }),
    rollLine('2026-12-10T10:00:03.100Z', 'token_usage_record', { response_id: 'r2', turn_id: 't1', usage: usage(18_050, 10_000) }),
    rollLine('2026-12-10T10:00:04.000Z', 'response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'x' }] }),
    // A compaction line embeds history whose items have "type":"message": it must still count.
    rollLine('2026-12-10T10:00:05.000Z', 'compacted', { message: '', replacement_history: [{ type: 'message', role: 'user' }] }),
    rollLine('2026-12-10T10:00:06.000Z', 'token_usage_record', { response_id: 'r3', turn_id: 't1', usage: usage(3000, 0) }),
  ];
}

test('Codex rollouts: usage records, cached input, tool calls, exec commands and compaction', async () => {
  const dir = tempDir();
  const f = path.join(dir, 'rollout-a.jsonl');
  fs.writeFileSync(f, rollout().join('\n') + '\n');
  const ch = (await parseCodexFile(f))!;
  assert.equal(ch.agent, 'codex');
  assert.equal(ch.sessionId, 'cx-1');
  assert.equal(ch.project, '/work/app');
  assert.equal(ch.calls.length, 3, 'token_count is ignored when usage records exist');
  const [a, b, c] = ch.calls;
  assert.equal(a!.model, 'gpt-6.1-sol');
  assert.equal(b!.input, 8050, 'input_tokens include the cached ones');
  assert.equal(b!.cacheRead, 10_000);
  assert.equal(a!.toolUses[0]!.command, 'npm test');
  assert.equal(b!.toolUses[0]!.command, 'cat big.log');
  assert.equal(b!.incoming[0]!.toolUseId, 'c1');
  assert.equal(c!.afterCompaction, true);
  attributeResults(ch);
  assert.equal(b!.incoming[0]!.tokens, 8000);
});

test('Codex: compressed rollouts are read, and copies in forked threads count once', async () => {
  const dir = tempDir();
  const sessions = path.join(dir, 'sessions', '2026', '12', '10');
  fs.mkdirSync(sessions, { recursive: true });
  const text = rollout().join('\n') + '\n';
  fs.writeFileSync(path.join(sessions, 'rollout-a.jsonl.zst'), zlib.zstdCompressSync(Buffer.from(text)));
  fs.writeFileSync(path.join(sessions, 'rollout-a_fork.jsonl'), text);
  const a = await analyze({ agents: ['codex'], dirs: { codex: dir }, sinceMs: 0, minOutputTokens: 2000 });
  assert.equal(a.summary.calls, 3);
  assert.equal(a.summary.agents.codex!.calls, 3);
  const large = a.groups.find((g) => g.kind === 'large_output')!;
  assert.equal(large.count, 1);
  assert.equal(large.findings[0]!.group, 'npm test');
});

test('Codex: older rollouts without usage records fall back to token_count, once per response', async () => {
  const dir = tempDir();
  const f = path.join(dir, 'rollout-old.jsonl');
  const tc = (total: number, input: number) => rollLine('2026-12-10T10:00:01Z', 'event_msg', { type: 'token_count', info: { last_token_usage: usage(input, 0), total_token_usage: { ...usage(0, 0), total_tokens: total } } });
  fs.writeFileSync(f, [rollLine('2026-12-10T10:00:00Z', 'session_meta', { id: 'old' }), tc(100, 50), tc(100, 50), tc(300, 150), rollLine('2026-12-10T10:00:02Z', 'event_msg', { type: 'token_count', info: null })].join('\n'));
  const ch = (await parseCodexFile(f))!;
  assert.deepEqual(ch.calls.map((c) => c.input), [50, 150]);
});

test('a cache miss on OpenAI shows as uncached input, not as a cache write', () => {
  const ch = {
    agent: 'codex' as const,
    file: 'f',
    sessionId: 's',
    project: '/p',
    isSubagent: false,
    calls: [
      call({ id: 'a', model: 'gpt-6.1-sol', input: 1000, cacheRead: 100_000 }),
      call({ id: 'b', model: 'gpt-6.1-sol', ts: Date.parse('2026-12-10T11:00:00Z'), input: 101_000, cacheRead: 0 }),
    ],
  };
  const [f] = detectCacheMisses(ch, { sinceMs: 0, minOutputTokens: 2000 });
  assert.equal(f!.kind, 'idle_expiry');
  assert.equal(f!.group, '30m');
  near(f!.costUsd, 101_000 * (2 - 0.1) / 1e6);
});

// ---------- Gemini

test('Gemini CLI sessions: JSONL records, cached tokens, thinking, tool results and project names', async () => {
  const dir = tempDir();
  const root = '/work/gem';
  const chats = path.join(dir, 'tmp', projectHash(root), 'chats');
  fs.mkdirSync(chats, { recursive: true });
  const lines = [
    { sessionId: 'g-1', projectHash: projectHash(root), startTime: '2026-12-10T10:00:00Z' },
    { id: 'u1', type: 'user', timestamp: '2026-12-10T10:00:00Z', content: 'hi' },
    { id: 'm1', type: 'gemini', timestamp: '2026-12-10T10:00:01Z', model: 'gemini-3.1-pro', tokens: { input: 5000, cached: 4000, output: 100, thoughts: 50, total: 5150 }, toolCalls: [{ id: 'tc1', name: 'run_shell_command', args: { command: 'ls -la' }, result: [{ functionResponse: { response: { output: tokensOf(3000) } } }] }] },
    { $rewindTo: 'm1' },
    { id: 'm2', type: 'gemini', timestamp: '2026-12-10T10:00:05Z', model: 'gemini-3.1-pro', tokens: { input: 8200, cached: 5000, output: 20, total: 8220 } },
    '{"id":"partial',
  ];
  fs.writeFileSync(path.join(chats, 'session-2026-12-10T10-00-g1.jsonl'), lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n'));
  const ch = (await parseGeminiFile(path.join(chats, 'session-2026-12-10T10-00-g1.jsonl'), new Map([[projectHash(root), root]])))!;
  assert.equal(ch.project, root);
  assert.equal(ch.isSubagent, false);
  assert.equal(ch.calls.length, 2);
  assert.equal(ch.calls[0]!.input, 1000);
  assert.equal(ch.calls[0]!.cacheRead, 4000);
  assert.equal(ch.calls[0]!.output, 150, 'thinking tokens are output');
  assert.equal(ch.calls[1]!.incoming[0]!.toolUseId, 'tc1');
  assert.equal(ch.calls[0]!.toolUses[0]!.command, 'ls -la');
  const unknown = (await parseGeminiFile(path.join(chats, 'session-2026-12-10T10-00-g1.jsonl'), new Map()))!;
  assert.match(unknown.project, /^gemini project [0-9a-f]{8}$/);
});

// ---------- hook

function transcriptWithLastCall(ts: string, filler = 0): string {
  const t = new Transcript('h1', '/w').assistant('m1', ts, { read: 200_000, write: 1000, ttl: '1h', output: 100 });
  const dir = tempDir();
  const p = write(dir, 'p/h.jsonl', t);
  // Lines after the last response (tool results, attachments) must not hide it.
  if (filler) fs.appendFileSync(p, (JSON.stringify({ type: 'user', message: { content: 'x'.repeat(1000) } }) + '\n').repeat(filler));
  return p;
}

test('the hook finds the last response from the end of a large transcript', () => {
  const p = transcriptWithLastCall('2026-12-10T10:00:00Z', 600); // ~600 KB after it, across chunk boundaries
  const u = lastUsage(p)!;
  assert.equal(u.cacheRead, 200_000);
  assert.equal(u.ts, Date.parse('2026-12-10T10:00:00Z'));
});

test('the hook warns once per idle gap, blocks only typed prompts, and stays quiet while warm', () => {
  const p = transcriptWithLastCall('2026-12-10T10:00:00Z');
  const state = path.join(tempDir(), 'state.json');
  const opt = { block: false, minTokens: 50_000, minUsd: 0.5, stateFile: state };
  const at = (min: number) => Date.parse('2026-12-10T10:00:00Z') + min * 60_000;
  const ev = (o: object) => ({ session_id: 's', transcript_path: p, ...o });
  assert.equal(runHook(ev({ hook_event_name: 'UserPromptSubmit', prompt: 'go' }), { ...opt, now: at(30) }), undefined, 'a 1h cache is still warm');
  const warn = runHook(ev({ hook_event_name: 'UserPromptSubmit', prompt: 'go' }), { ...opt, now: at(180) })!;
  assert.match(String(warn.systemMessage), /expired \(idle 3 hours\)|idle 3 hours/);
  assert.match(String(warn.systemMessage), /201k tokens/);
  assert.equal(runHook(ev({ hook_event_name: 'UserPromptSubmit', prompt: 'go' }), { ...opt, now: at(181) }), undefined, 'once per gap');
  const blocked = runHook(ev({ session_id: 'b', hook_event_name: 'UserPromptSubmit', prompt: 'go' }), { ...opt, block: true, now: at(180) })!;
  assert.equal(blocked.decision, 'block');
  assert.equal(runHook(ev({ session_id: 'c', hook_event_name: 'UserPromptSubmit', prompt: '<task-notification>' }), { ...opt, block: true, now: at(180) }), undefined);
  assert.equal(runHook(ev({ session_id: 'd', hook_event_name: 'SessionStart', source: 'startup' }), { ...opt, now: at(180) }), undefined);
  const resumed = runHook(ev({ session_id: 'e', hook_event_name: 'SessionStart', source: 'resume', estimated_cache_write_usd: 1.23 }), { ...opt, now: at(180) })!;
  assert.match(String(resumed.systemMessage), /\$1\.23/);
  assert.equal(runHook(ev({ session_id: 'f', hook_event_name: 'SessionStart', source: 'resume', prompt_cache_likely_expired: false }), { ...opt, now: at(180) }), undefined);
});

test('the hook command never fails: bad input means no output and exit 0', () => {
  const r = spawnSync(process.execPath, [CLI, 'hook'], { input: 'not json', encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
});

// ---------- fix

const emptyAnalysis = async () => windowOf(await collect({ agents: ['claude'], dir: tempDir(), sinceMs: 0, minOutputTokens: 2000 }), 0);

test('fix adds its hook and CLAUDE.md block next to existing settings, and uninstall removes only those', async () => {
  const a = await emptyAnalysis();
  a.groups.push({ kind: 'large_output', group: '', costUsd: 5, tokens: 1, count: 1, sessions: 1, findings: [{ key: 'k', kind: 'large_output', group: 'npm test', costUsd: 5, tokens: 1, sessionId: 's', project: '/p', ts: 0, detail: '' }] });
  const before: fix.Files = { settings: { model: 'opus', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] }, env: { FOO: '1' } }, claudeMd: '# Mine\n' };
  const changes = fix.plan(a, before, 'token-doctor hook', false);
  assert.deepEqual(changes.map((c) => c.id), ['hook', 'bash_limit', 'claude_md']);
  const after = fix.apply(changes, before, 'token-doctor hook', false, a);
  assert.ok(fix.hasHook(after.settings));
  assert.equal(after.settings.hooks.Stop.length, 1);
  assert.equal(after.settings.env.BASH_MAX_OUTPUT_LENGTH, '15000');
  assert.match(after.claudeMd, /^# Mine\n\n<!-- token-doctor:start -->/);
  assert.deepEqual(fix.plan(a, after, 'token-doctor hook', false), [], 'nothing left to do');
  const undone = fix.uninstall(after);
  assert.deepEqual(undone.settings, before.settings);
  assert.equal(undone.claudeMd, before.claudeMd);
});

test('fix leaves an output limit alone once the user changed it', () => {
  const files: fix.Files = { settings: { env: { BASH_MAX_OUTPUT_LENGTH: '50000' } }, claudeMd: '' };
  assert.equal(fix.uninstall(files).settings.env.BASH_MAX_OUTPUT_LENGTH, '50000');
});

test('fix refuses to edit a settings file that is not valid JSON', () => {
  const home = tempDir();
  fs.writeFileSync(path.join(home, 'settings.json'), '{ broken');
  assert.throws(() => fix.readFiles(home), /not valid JSON/);
});

test('fix end to end: --yes writes with a backup, --uninstall restores', () => {
  const home = tempDir();
  const original = '{\n  "model": "opus"\n}\n';
  fs.writeFileSync(path.join(home, 'settings.json'), original);
  const env = { ...process.env, CLAUDE_CONFIG_DIR: home, PATH: '' };
  execFileSync(process.execPath, [CLI, 'fix', '--yes', '--dir', tempDir()], { env, encoding: 'utf8' });
  const s = JSON.parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8'));
  assert.match(s.hooks.UserPromptSubmit[0].hooks[0].command, /^npx -y token-doctor@\d+\.\d+\.\d+ hook$/);
  assert.ok(fs.readdirSync(home).some((f) => f.startsWith('settings.json.token-doctor-backup-')));
  execFileSync(process.execPath, [CLI, 'fix', '--uninstall', '--yes'], { env, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8')), { model: 'opus' });
});

// ---------- compare, check

test('compare credits better habits by waste share, not by a quieter week', async () => {
  const a = await emptyAnalysis();
  const cur = { ...a, summary: { ...a.summary, costUsd: 100 }, groups: [{ kind: 'idle_expiry' as const, group: '1h', costUsd: 10, tokens: 0, count: 1, sessions: 1, findings: [] }] };
  const prev = { ...a, summary: { ...a.summary, costUsd: 200 }, groups: [{ kind: 'idle_expiry' as const, group: '1h', costUsd: 60, tokens: 0, count: 1, sessions: 1, findings: [] }] };
  const c = compare(cur, prev);
  near(c.wasteShare, 0.1);
  near(c.previousWasteShare, 0.3);
  near(c.savedUsd, 20);
  assert.equal(change(10, 60), '-83%');
  assert.equal(change(5, 0), 'new');
  assert.equal(change(0, 5), 'gone');
});

test('check limits and GitHub output', async () => {
  assert.deepEqual(parseWasteLimit('20%'), { maxWasteShare: 0.2 });
  assert.deepEqual(parseWasteLimit('$50'), { maxWasteUsd: 50 });
  assert.throws(() => parseWasteLimit('lots'));
  const a = await emptyAnalysis();
  const r = check({ ...a, summary: { ...a.summary, costUsd: 100 }, groups: [{ kind: 'idle_expiry', group: '1h', costUsd: 30, tokens: 0, count: 1, sessions: 1, findings: [] }] }, { maxSpendUsd: 150, maxWasteShare: 0.2 });
  assert.deepEqual(r.map((x) => x.ok), [true, false]);
  assert.match(renderGithub(r, 'in the last 7d').annotations, /^::notice .*\n::error title=token-doctor::Waste share in the last 7d: 30\.0%25 \(limit 20\.0%25\)\n$/);
});

test('check exits 1 over budget and 2 on bad input', () => {
  const dir = tempDir();
  const t = new Transcript().assistant('m1', new Date().toISOString(), { input: 1_000_000, output: 0 });
  write(dir, 'p/s.jsonl', t);
  const run = (...args: string[]) => spawnSync(process.execPath, [CLI, 'check', '--agent', 'claude', '--dir', dir, ...args], { encoding: 'utf8' });
  assert.equal(run('--max-spend', '100').status, 0);
  assert.equal(run('--max-spend', '1').status, 1);
  assert.equal(run().status, 2);
});

// ---------- HTML and redaction

test('the HTML report escapes text from logs and allows no outside resources', async () => {
  const dir = tempDir();
  const evil = '/home/u/<img src=x onerror=alert(1)>';
  const t = new Transcript('s', evil)
    .assistant('m1', '2026-12-01T10:00:00Z', { write: 10_000 }, { tools: [{ id: 'b', name: 'Bash', input: { command: '<script>alert(1)</script> --x' } }] })
    .toolResult('b', '2026-12-01T10:00:01Z', tokensOf(9000))
    .assistant('m2', '2026-12-01T10:00:02Z', { read: 10_000, write: 9000 })
    .assistant('m3', '2026-12-01T10:00:03Z', { read: 19_000, write: 10 });
  write(dir, 'p/s.jsonl', t);
  const a = await analyze({ agents: ['claude'], dir, sinceMs: 0, minOutputTokens: 2000 });
  const html = renderHtml(a, { version: '0', sinceLabel: 'ever', top: 5 });
  assert.ok(!html.includes('<img src=x'));
  assert.ok(!html.includes('<script>alert'));
  assert.match(html, /Content-Security-Policy" content="default-src 'none'/);
  assert.ok(!/https?:\/\//.test(html.replace(/<meta[^>]*>/g, '')), 'no external URLs');
});

test('redact hides projects, files and command lines', async () => {
  const dir = tempDir();
  const read = (id: string) => ({ id, name: 'Read', input: { file_path: '/secret/plan.md' } });
  const t = new Transcript('s', '/Users/me/secret-project')
    .assistant('m1', '2026-12-01T10:00:00Z', { write: 10_000 }, { tools: [read('r1')] })
    .toolResult('r1', '2026-12-01T10:00:01Z', tokensOf(1000))
    .assistant('m2', '2026-12-01T10:00:02Z', { read: 10_000, write: 1000 }, { tools: [read('r2')] })
    .toolResult('r2', '2026-12-01T10:00:03Z', tokensOf(1000))
    .assistant('m3', '2026-12-01T10:00:04Z', { read: 11_000, write: 1000 });
  write(dir, 'p/s.jsonl', t);
  const a = redact(await analyze({ agents: ['claude'], dir, sinceMs: 0, minOutputTokens: 2000 }));
  const json = JSON.stringify(a);
  assert.ok(!json.includes('secret'), json);
  assert.match(json, /project 1/);
  assert.match(json, /file 1 read 2×/);
});

// ---------- regressions found while testing 0.2.0 in real Claude Code, terminals and phones

test('hook: blocking mode stays quiet on resume, so the first typed message is the one stopped', () => {
  const p = transcriptWithLastCall('2026-12-10T10:00:00Z');
  const opt = { block: true, minTokens: 0, minUsd: 0, stateFile: path.join(tempDir(), 'state.json'), now: Date.parse('2026-12-10T13:00:00Z') };
  const ev = (o: object) => ({ session_id: 's', transcript_path: p, ...o });
  assert.equal(runHook(ev({ hook_event_name: 'SessionStart', source: 'resume' }), opt), undefined);
  assert.equal(runHook(ev({ hook_event_name: 'UserPromptSubmit', prompt: 'go' }), opt)!.decision, 'block');
  assert.equal(runHook(ev({ hook_event_name: 'UserPromptSubmit', prompt: 'go' }), opt), undefined, 'sent again: goes through');
});

test('hook: transcripts written with spaces after colons are still read', () => {
  const p = path.join(tempDir(), 't.jsonl');
  fs.writeFileSync(p, JSON.stringify({ type: 'assistant', timestamp: '2026-12-10T10:00:00Z', message: { id: 'm', model: 'claude-opus-5-5', usage: { input_tokens: 5, cache_read_input_tokens: 70_000 } } }, null, 1).replace(/\n/g, ' ') + '\n');
  assert.equal(lastUsage(p)!.cacheRead, 70_000);
});

test('hook: --min-tokens 0 and --min-usd 0 are honoured, not replaced by the defaults', () => {
  const p = path.join(tempDir(), 't.jsonl');
  const t = new Transcript('s', '/w').assistant('m1', '2020-01-01T00:00:00Z', { write: 100 });
  fs.writeFileSync(p, t.text());
  const run = (...a: string[]) => spawnSync(process.execPath, [CLI, 'hook', ...a], {
    input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'resume', session_id: 'z' + a.join(''), transcript_path: p }),
    encoding: 'utf8',
    env: { ...process.env, CLAUDE_CONFIG_DIR: tempDir() },
  }).stdout;
  assert.equal(run(), '', 'defaults: a 100-token context is too small to mention');
  assert.match(run('--min-tokens', '0', '--min-usd', '0'), /systemMessage/);
});

test('fix --block puts --block on both handlers, and a later fix keeps blocking', async () => {
  const a = await emptyAnalysis();
  const files = fix.apply(fix.plan(a, { settings: {}, claudeMd: '' }, 'token-doctor hook', true), { settings: {}, claudeMd: '' }, 'token-doctor hook', true, a);
  const cmds = [files.settings.hooks.SessionStart[0].hooks[0].command, files.settings.hooks.UserPromptSubmit[0].hooks[0].command];
  assert.deepEqual(cmds, ['token-doctor hook --block', 'token-doctor hook --block']);
  assert.equal(fix.hookBlocks(files.settings), true);
  assert.deepEqual(fix.plan(a, files, 'token-doctor hook', true), []);
});

test('fix offers to update an older token-doctor hook instead of adding a second one', async () => {
  const a = await emptyAnalysis();
  const old: fix.Files = { settings: { hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'say hi' }, { type: 'command', command: 'npx -y token-doctor@0.1.0 hook' }] }] } }, claudeMd: '' };
  const changes = fix.plan(a, old, 'token-doctor hook', false);
  assert.equal(changes[0]!.title, 'Update the token-doctor hook');
  const s = fix.apply(changes, old, 'token-doctor hook', false, a).settings;
  const all = Object.values(s.hooks).flatMap((gs: any) => gs.flatMap((g: any) => g.hooks.map((h: any) => h.command)));
  assert.deepEqual(all.sort(), ['say hi', 'token-doctor hook', 'token-doctor hook']);
});

test('fix refuses settings whose hooks or env it would have to overwrite', () => {
  for (const bad of ['{"hooks":"x"}', '{"hooks":{"SessionStart":{"a":1}}}', '{"env":[1]}']) {
    const home = tempDir();
    fs.writeFileSync(path.join(home, 'settings.json'), bad);
    assert.throws(() => fix.readFiles(home), /not editing it/, bad);
  }
});

test('fix writes through a symlinked settings.json and keeps its permissions', { skip: process.platform === 'win32' }, () => {
  const real = path.join(tempDir(), 'settings.json');
  fs.writeFileSync(real, '{"model":"opus"}\n', { mode: 0o600 });
  fs.chmodSync(real, 0o600);
  const home = tempDir();
  fs.symlinkSync(real, path.join(home, 'settings.json'));
  const before = fix.readFiles(home);
  fix.writeFiles(home, before, { settings: { ...before.settings, env: { A: '1' } }, claudeMd: '' });
  assert.ok(fs.lstatSync(path.join(home, 'settings.json')).isSymbolicLink(), 'still a symlink');
  assert.equal(JSON.parse(fs.readFileSync(real, 'utf8')).env.A, '1');
  assert.equal(fs.statSync(real).mode & 0o777, 0o600);
  const backup = fs.readdirSync(home).find((f) => f.includes('backup'))!;
  assert.equal(fs.statSync(path.join(home, backup)).mode & 0o777, 0o600);
});

test('HTML: the empty report has no doubled separators, and cause bars are HTML that fits a phone', async () => {
  const empty = renderHtml(await emptyAnalysis(), { version: '0', sinceLabel: 'last 30d', top: 5 });
  assert.match(empty, /<p class="sub">No activity · last 30d<\/p>/);
  const a = await emptyAnalysis();
  a.groups.push({ kind: 'idle_expiry', group: '1h', costUsd: 3, tokens: 1, count: 1, sessions: 1, findings: [] });
  const html = renderHtml({ ...a, summary: { ...a.summary, costUsd: 10 } }, { version: '0', sinceLabel: 'x', top: 5 });
  assert.match(html, /class="bar-row"/);
  assert.match(html, /@media \(max-width:600px\)/);
});

test('--out into a folder that does not exist gives a plain error and exit 2', () => {
  const r = spawnSync(process.execPath, [CLI, '--html', '--out', path.join(tempDir(), 'missing', 'r.html'), '--agent', 'claude', '--dir', tempDir()], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /that folder does not exist/);
});

// ---------- deep scan, round 2

import { markDuplicates, summarize } from '../src/analyze.ts';
import { parseSince } from '../src/since.ts';
import { clean, plain, render } from '../src/report.ts';
import { parseFile } from '../src/parse.ts';

test('--since rejects a bare number, US dates and impossible dates instead of guessing', () => {
  assert.throws(() => parseSince('7'), /Add a unit: 7d/);
  assert.throws(() => parseSince('12/01'), /Can't read/);
  assert.throws(() => parseSince('2026-02-30'), /does not exist/);
  assert.equal(parseSince('7D', 1e12), 1e12 - 7 * 86_400_000);
  assert.equal(parseSince('2026-12-01T09:30:00Z'), Date.parse('2026-12-01T09:30:00Z'));
  assert.equal(parseSince('2026-12-01'), new Date(2026, 11, 1).getTime());
});

test('prices: Opus 4 and 4.1, Sonnet 4.5 long context, Haiku 5.5 over 100K, and fast mode', () => {
  assert.equal(priceFor('claude-opus-4-1-20250805')!.input, 15);
  assert.equal(priceFor('claude-opus-4-20250514')!.output, 75);
  assert.equal(priceFor('claude-opus-4-5-20251101')!.input, 5);
  assert.equal(priceFor('claude-opus-4-8')!.input, 5);
  assert.equal(ratesFor(call({ model: 'claude-sonnet-4-5-20250929', cacheRead: 250_000 }))!.input, 6 / 1e6);
  assert.equal(ratesFor(call({ model: 'claude-haiku-5-5', input: 50_000 }))!.input, 0.1 / 1e6);
  assert.equal(ratesFor(call({ model: 'claude-haiku-5-5', input: 150_000 }))!.input, 0.5 / 1e6);
  const std = call({ input: 1000, cacheRead: 1000, cacheWrite: 1000, cacheWrite1h: 1000, output: 1000 });
  near(callCost({ ...std, fast: true })!, 2 * callCost(std)!);
  assert.equal(ratesFor({ ...call({ model: 'gpt-6.1-sol' }), fast: true })!.input, 2 / 1e6, 'fast mode is Anthropic only');
});

test('Claude Code parser: fast mode is read from usage.speed, and ids that are not strings are skipped', async () => {
  const p = path.join(tempDir(), 's.jsonl');
  const line = (id: unknown, speed: string) => JSON.stringify({ type: 'assistant', timestamp: '2026-12-10T10:00:00Z', message: { id, model: 'claude-opus-5-5', usage: { input_tokens: 10, output_tokens: 1, speed } } });
  fs.writeFileSync(p, [line('m1', 'fast'), line('m2', 'standard'), line({ x: 1 }, 'fast'), line(7, 'fast')].join('\n'));
  const ch = (await parseFile(p))!;
  assert.deepEqual(ch.calls.map((c) => [c.id, c.fast]), [['m1', true], ['m2', false]]);
});

test('a response copied into a resumed session with zeroed usage is counted at its real usage', () => {
  const real = call({ id: 'm', input: 1000, output: 10 });
  const zero = call({ id: 'm' });
  const chains = [
    { agent: 'claude' as const, file: 'a', sessionId: 'resumed', project: '/p', isSubagent: false, calls: [zero] },
    { agent: 'claude' as const, file: 'b', sessionId: 'original', project: '/p', isSubagent: false, calls: [real] },
  ];
  markDuplicates(chains);
  const s = summarize(chains, 0);
  assert.equal(s.calls, 1);
  assert.equal(s.inputTokens, 1000);
  assert.deepEqual(Object.keys(s.agents), ['claude']);
  assert.equal(windowOf({ chains, findings: [], skipped: 0, unreadable: 0 }, 0).sessions[0]!.sessionId, 'original');
});

test('daily rows: one per calendar day when clocks go back (New York, November)', () => {
  const tz = process.env.TZ;
  process.env.TZ = 'America/New_York';
  try {
    const calls = Array.from({ length: 30 }, (_, d) => call({ id: 'c' + d, ts: new Date(2026, 9, 20 + d, 23, 30).getTime(), input: 1e6 }));
    const a = windowOf({ chains: [{ agent: 'claude', file: 'f', sessionId: 's', project: '/p', isSubagent: false, calls }], findings: [], skipped: 0, unreadable: 0 }, new Date(2026, 9, 20).getTime(), new Date(2026, 10, 19).getTime());
    assert.equal(a.days.length, 30);
    assert.equal(a.days.at(-1)!.day, '2026-11-18');
    assert.ok(a.days.every((d) => d.costUsd > 0));
  } finally {
    if (tz === undefined) delete process.env.TZ;
    else process.env.TZ = tz;
  }
});

test('text from logs loses invisible and bidirectional characters', () => {
  assert.equal(clean('a\u202egnp.exe\u200b\u2066b\ufeff'), 'agnp.exeb');
});

test('the hook exits 0 even on options it does not know, since exit 2 would block the prompt', () => {
  const r = spawnSync(process.execPath, [CLI, 'hook', '--no-such-flag'], { input: '{}', encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.equal(r.stderr, '');
});

test('command labels name the program, never variables, folders or code', () => {
  for (const [command, label] of Object.entries({
    'DB_PASSWORD=hunter2 ./run.sh --all': 'run.sh',
    'export TOKEN="sk a" B=$(cat x)\ncurl https://x': 'curl',
    'S=/Users/me/private; ls $S': 'ls',
    'KEY=sk-123': 'shell command',
    'cd /Users/me/secret\nnpm test': 'npm test',
    'cd /a\\ b && git -C /Users/me/client log -5': 'git log',
    '(cd /x && make all)': 'make all',
    '# look at the notes\nset -e\nls': 'ls',
    '"/Users/me/My App/tool" go': 'tool',
    'timeout 60 npm --silent test': 'npm test',
    'python3 -c "import secret"': 'python3',
    'python3 - <<EOF': 'python3',
    'npm test; echo done': 'npm test',
    '[ -f x ] && cat x': 'shell command',
    'pwd; ls': 'pwd',
  })) assert.equal(commandLabel(command), label, command);
});

test('details show the command itself, not folders or variable values', async () => {
  const dir = tempDir();
  const t = new Transcript('s', '/w')
    .assistant('m1', '2026-12-01T10:00:00Z', { write: 10_000 }, { tools: [{ id: 'b', name: 'Bash', input: { command: 'cd /w/x\nAPI_KEY=hunter2 npm test -- --all' } }] })
    .toolResult('b', '2026-12-01T10:00:01Z', tokensOf(9000))
    .assistant('m2', '2026-12-01T10:00:02Z', { read: 10_000, write: 9000 });
  write(dir, 'p/s.jsonl', t);
  const a = await analyze({ agents: ['claude'], dir, sinceMs: 0, minOutputTokens: 2000 });
  assert.equal(a.groups[0]!.findings[0]!.detail, 'npm test: 9.0k tokens, carried 0 more turns — npm test -- --all');
});

test('odd command lines are labelled quickly', () => {
  for (const s of ['cd ' + '$(a)'.repeat(50) + '"', 'A=' + 'B='.repeat(100) + '"', '('.repeat(200), 'cd ' + '\\'.repeat(197), 'x "' + '\\"'.repeat(98), 'export ' + 'A=$( '.repeat(38)]) {
    const t = performance.now();
    commandLabel(s.slice(0, 200));
    assert.ok(performance.now() - t < 50, s.slice(0, 20));
  }
});

test('redact lets nothing of a command line through', async () => {
  const dir = tempDir();
  const commands = [
    'cat a.txt\nSECRET two', 'DB_PASSWORD=SECRET ./run.sh', 'export T=SECRET\ncurl x', 'S=/Users/SECRET; ls $S', 'cd /Users/me/SECRET\nnpm test', '# SECRET\nls',
    '/Users/me/bin/SECRET-deploy now', 'SECRET-tool', 'npx SECRET-cli', 'npm run SECRET', 'make SECRET', 'python3 SECRET.py', 'git -C /SECRET log', 'cat x — SECRET: 1k tokens', '"SECRET dir/x"',
  ];
  const t = new Transcript('s', '/Users/me/SECRET').assistant('m0', '2026-12-01T10:00:00Z', { write: 10_000 });
  let read = 10_000;
  commands.forEach((command, i) => {
    const mm = String(i + 1).padStart(2, '0');
    t.assistant(`a${i}`, `2026-12-01T10:${mm}:00Z`, { read, write: 10 }, { tools: [{ id: `b${i}`, name: 'Bash', input: { command } }] });
    read += 10;
    t.toolResult(`b${i}`, `2026-12-01T10:${mm}:01Z`, tokensOf(9000));
    t.assistant(`c${i}`, `2026-12-01T10:${mm}:02Z`, { read, write: 9000 });
    read += 9000;
  });
  write(dir, 'p/s.jsonl', t);
  const a = redact(await analyze({ agents: ['claude'], dir, sinceMs: 0, minOutputTokens: 2000 }));
  assert.equal(a.groups.find((g) => g.kind === 'large_output')!.count, commands.length);
  const all = JSON.stringify(a) + renderHtml(a, { version: '1', sinceLabel: 'x', top: 9 }) + render(a, { top: 9, details: true, sinceLabel: 'x', style: plain });
  assert.ok(!all.includes('SECRET'), all.match(/.{60}SECRET.{20}/s)?.[0]);
  assert.match(all, /npm test: 9\.0k tokens, carried \d+ more turns/);
  assert.match(all, /command 1: 9\.0k tokens/);
});

test('the hook that fix installs still exists after npx has finished', () => {
  const bin = (dir: string): string => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, process.platform === 'win32' ? 'token-doctor.cmd' : 'token-doctor'), '', { mode: 0o755 });
    return dir;
  };
  const temporary = bin(path.join(tempDir(), '_npx', 'abc', 'node_modules', '.bin'));
  const global = bin(path.join(tempDir(), 'bin'));
  const env = (...dirs: string[]) => ({ PATH: dirs.join(path.delimiter) });
  assert.equal(fix.hookCommand('9.9.9', env(temporary)), 'npx -y token-doctor@9.9.9 hook');
  assert.equal(fix.hookCommand('9.9.9', env(temporary, global)), 'token-doctor hook');
  assert.equal(fix.self(env(temporary)), 'npx token-doctor');
  assert.equal(fix.self(env(global)), 'token-doctor');
  // The dead hook older versions installed that way is offered for an update.
  const dead = { settings: fix.addHooks({}, 'token-doctor hook', false), claudeMd: '' };
  const none = { groups: [] } as unknown as Parameters<typeof fix.plan>[0];
  assert.deepEqual(fix.plan(none, dead, 'npx -y token-doctor@9.9.9 hook', false).map((c) => c.title), ['Update the token-doctor hook']);
});

test('comparing says so when the period before is empty or its logs start late', async () => {
  const dir = tempDir();
  const now = Date.now();
  const ago = (days: number) => new Date(now - days * 86_400_000).toISOString();
  const show = async () => {
    const col = await collect({ agents: ['claude'], dir, sinceMs: now - 60 * 86_400_000, minOutputTokens: 2000 });
    const cur = windowOf(col, now - 30 * 86_400_000);
    const c = compare(cur, windowOf(col, now - 60 * 86_400_000, now - 30 * 86_400_000));
    return render(cur, { top: 5, details: false, sinceLabel: 'x', style: plain, comparison: c, previousLabel: 'the 30d before' }) + renderHtml(cur, { version: '1', sinceLabel: 'x', top: 5, comparison: c });
  };
  write(dir, 'p/a.jsonl', new Transcript('a', '/w').assistant('m1', ago(5), { write: 90_000 }).assistant('m2', ago(3), { write: 90_000 }));
  const empty = await show();
  assert.match(empty, /vs the 30d before: nothing logged then, so nothing to compare/);
  assert.doesNotMatch(empty, /No change|no change in habits|\(was |was 0%/);
  write(dir, 'p/b.jsonl', new Transcript('b', '/w').assistant('n1', ago(35), { write: 90_000 }));
  assert.match(await show(), /the logs for the period before only start on .*, so its numbers may be too low/);
  write(dir, 'p/c.jsonl', new Transcript('c', '/w').assistant('n2', ago(58), { write: 90_000 }));
  assert.doesNotMatch(await show(), /may be too low/);
});

test('--project ignores case, and a miss says what was searched for', async () => {
  const dir = tempDir();
  write(dir, 'p/s.jsonl', new Transcript('s', '/work/Web-App').assistant('m', '2026-12-01T10:00:00Z', { write: 10_000 }));
  const opt = { agents: ['claude' as const], dir, sinceMs: 0, minOutputTokens: 2000 };
  assert.equal((await analyze({ ...opt, project: 'web-app' })).summary.calls, 1);
  const miss = render(await analyze({ ...opt, project: 'shop' }), { top: 5, details: false, sinceLabel: 'in the last 7d', style: plain, searched: 'Claude Code', project: 'shop' });
  assert.match(miss, /No Claude Code activity found in the last 7d in projects matching "shop"\./);
});

test('damaged entries: a tool call without a name, and one without a time', async () => {
  const dir = tempDir();
  const t = new Transcript('s', '/w')
    .assistant('m1', '2026-12-01T10:00:00Z', { write: 10_000 }, { tools: [{ id: 'x', name: undefined as unknown as string, input: {} }] })
    .toolResult('x', '2026-12-01T10:00:01Z', tokensOf(9000))
    .assistant('m2', '2026-12-01T10:00:02Z', { read: 10_000, write: 9000 })
    .assistant('m3', 'not a time', { read: 19_000, write: 10 });
  write(dir, 'p/s.jsonl', t);
  const a = await analyze({ agents: ['claude'], dir, sinceMs: parseSince('99999999d'), minOutputTokens: 2000 });
  assert.equal(a.groups[0]!.findings[0]!.group, 'unknown tool');
  assert.equal(a.summary.calls, 2);
  assert.ok(a.days.length < 400, String(a.days.length));
});

test('a period that starts long before the logs does not squash the chart', async () => {
  const dir = tempDir();
  write(dir, 'p/s.jsonl', new Transcript('s', '/w').assistant('m', new Date(Date.now() - 5 * 86_400_000).toISOString(), { write: 10_000 }));
  const days = async (sinceMs: number) => (await analyze({ agents: ['claude'], dir, sinceMs, minOutputTokens: 2000 })).days.length;
  assert.equal(await days(Date.parse('2020-01-01T00:00:00Z')), 6);
  assert.equal(await days(Date.now() - 30 * 86_400_000), 31);
});

test('redact turns paths inside command labels into "file"', async () => {
  const dir = tempDir();
  const t = new Transcript('s', '/Users/me/x')
    .assistant('m1', '2026-12-01T10:00:00Z', { write: 10_000 }, { tools: [{ id: 'b', name: 'Bash', input: { command: 'python3 /Users/me/secret/run.py --all' } }, { id: 'c', name: 'Bash', input: { command: '/opt/me/bin/tool x' } }] })
    .toolResult('b', '2026-12-01T10:00:01Z', tokensOf(9000))
    .toolResult('c', '2026-12-01T10:00:01Z', tokensOf(9000))
    .assistant('m2', '2026-12-01T10:00:02Z', { read: 10_000, write: 18_000 })
    .assistant('m3', '2026-12-01T10:00:03Z', { read: 28_000, write: 10 });
  write(dir, 'p/s.jsonl', t);
  const json = JSON.stringify(redact(await analyze({ agents: ['claude'], dir, sinceMs: 0, minOutputTokens: 2000 })));
  assert.ok(!/secret|\/opt\/me|run\.py/.test(json), json);
  assert.match(json, /python3 file/);
});

test('fix only treats token-doctor itself as its hook', () => {
  assert.equal(fix.isOurHook({ command: 'my-token-doctor hook' }), false);
  assert.equal(fix.isOurHook({ command: 'token-doctor hooks-report' }), false);
  for (const c of ['token-doctor hook', 'npx -y token-doctor@0.2.0 hook --block', '/usr/local/bin/token-doctor hook', 'C:\\npm\\token-doctor.cmd hook']) assert.equal(fix.isOurHook({ command: c }), true, c);
});

test('HTML: the CSP allows exactly the page script, by hash', async () => {
  const html = renderHtml(await emptyAnalysis(), { version: '0', sinceLabel: 'x', top: 5 });
  const body = /<script>([\s\S]*?)<\/script>/.exec(html)![1]!;
  const hash = (await import('node:crypto')).createHash('sha256').update(body).digest('base64');
  assert.ok(html.includes(`script-src 'sha256-${hash}'`));
  assert.ok(!/script-src[^;"]*unsafe-inline/.test(html));
});

test('Gemini: prompt tokens of built-in tools count as input', async () => {
  const chats = path.join(tempDir(), 'tmp', 'h', 'chats');
  fs.mkdirSync(chats, { recursive: true });
  const f = path.join(chats, 'session-x.jsonl');
  fs.writeFileSync(f, [{ sessionId: 'g' }, { id: 'm', type: 'gemini', timestamp: '2026-12-10T10:00:00Z', model: 'gemini-3.1-pro', tokens: { input: 100, cached: 0, output: 1, tool: 40 } }].map((x) => JSON.stringify(x)).join('\n'));
  assert.equal((await parseGeminiFile(f, new Map()))!.calls[0]!.input, 140);
});

test('the empty report names the agents searched', () => {
  const r = spawnSync(process.execPath, [CLI, '--agent', 'codex', '--codex-dir', tempDir()], { encoding: 'utf8' });
  assert.match(r.stdout, /^No Codex activity found/);
  const all = spawnSync(process.execPath, [CLI, '--dir', tempDir(), '--codex-dir', tempDir(), '--gemini-dir', tempDir(), '--project', 'shop'], { encoding: 'utf8' });
  assert.match(all.stdout, /^No Claude Code, Codex or Gemini CLI activity found in the last 30d in projects matching "shop"/);
});

// ---------- deep scan, round 3

import { findLogFiles } from '../src/parse.ts';

const usageLine = (id: string) =>
  JSON.stringify({ type: 'assistant', sessionId: 's-' + id, timestamp: '2026-12-10T10:00:00Z', message: { id, model: 'claude-opus-5-5', usage: { input_tokens: 1000, output_tokens: 10 } } });

test('an unreadable log file is skipped and counted instead of stopping the report', async (t) => {
  if (process.getuid?.() === 0) return t.skip('root can read any file');
  if (process.platform === 'win32') return t.skip('chmod cannot make a file unreadable on Windows');
  const dir = tempDir();
  fs.mkdirSync(path.join(dir, 'p'));
  fs.writeFileSync(path.join(dir, 'p', 'ok.jsonl'), usageLine('ok'));
  fs.writeFileSync(path.join(dir, 'p', 'locked.jsonl'), usageLine('locked'));
  fs.chmodSync(path.join(dir, 'p', 'locked.jsonl'), 0);
  try {
    const col = await collect({ agents: ['claude'], dir, sinceMs: 0, minOutputTokens: 2000 });
    assert.equal(col.unreadable, 1);
    assert.deepEqual(col.chains.map((c) => c.calls[0]!.id), ['ok']);
    assert.match(render(windowOf(col, 0), { top: 5, details: false, sinceLabel: 'x', style: plain }), /1 log file could not be read/);
  } finally {
    fs.chmodSync(path.join(dir, 'p', 'locked.jsonl'), 0o600);
  }
});

test('log files: a byte order mark, links to files and folders, and link loops', async () => {
  const dir = tempDir();
  const elsewhere = tempDir();
  fs.mkdirSync(path.join(dir, 'p'));
  fs.writeFileSync(path.join(dir, 'p', 'bom.jsonl'), '﻿' + usageLine('bom'));
  fs.writeFileSync(path.join(elsewhere, 'f.jsonl'), usageLine('linked-file'));
  fs.mkdirSync(path.join(elsewhere, 'proj'));
  fs.writeFileSync(path.join(elsewhere, 'proj', 'g.jsonl'), usageLine('linked-dir'));
  fs.symlinkSync(path.join(elsewhere, 'f.jsonl'), path.join(dir, 'p', 'link.jsonl'));
  fs.symlinkSync(path.join(elsewhere, 'f.jsonl'), path.join(dir, 'p', 'same-file-again.jsonl'));
  fs.symlinkSync(path.join(elsewhere, 'proj'), path.join(dir, 'linked-proj'));
  fs.symlinkSync(dir, path.join(dir, 'p', 'loop'));
  fs.symlinkSync(path.join(dir, 'missing'), path.join(dir, 'p', 'broken.jsonl'));
  assert.equal(findLogFiles(dir).length, 3, 'each real file once, the loop and the broken link skipped');
  const col = await collect({ agents: ['claude'], dir, sinceMs: 0, minOutputTokens: 2000 });
  assert.deepEqual(col.chains.flatMap((c) => c.calls.map((x) => x.id)).sort(), ['bom', 'linked-dir', 'linked-file']);
});

test('tool output tokens may be up to 2x the 4-characters-per-token estimate', () => {
  const ch = {
    agent: 'claude' as const, file: 'f', sessionId: 's', project: '/p', isSubagent: false,
    calls: [call({ id: 'a', cacheRead: 10_000, output: 100 }), call({ id: 'b', cacheRead: 10_100, cacheWrite: 30_000, incoming: [{ toolUseId: 't', weight: 10_000, tokens: 0 }] })],
  };
  attributeResults(ch);
  assert.equal(ch.calls[1]!.incoming[0]!.tokens, 20_000);
});

test('Anthropic prices match the published list (input, output, cache read per million tokens)', () => {
  const list: Array<[string, number, number, number]> = [
    ['claude-fable-5-2', 8, 40, 0.2], ['claude-mythos-5-2', 8, 40, 0.2], ['claude-fable-5-1', 10, 50, 0.25], ['claude-fable-5', 10, 50, 1],
    ['claude-opus-5-5', 4, 20, 0.2], ['claude-opus-5', 5, 25, 0.5], ['claude-opus-4-8', 5, 25, 0.5], ['claude-opus-4-7', 5, 25, 0.5],
    ['claude-opus-4-6', 5, 25, 0.5], ['claude-opus-4-5-20251101', 5, 25, 0.5], ['claude-opus-4-1-20250805', 15, 75, 1.5], ['claude-opus-4-20250514', 15, 75, 1.5],
    ['claude-sonnet-5-5', 2, 10, 0.1], ['claude-sonnet-5', 2, 10, 0.2], ['claude-sonnet-4-6', 3, 15, 0.3], ['claude-sonnet-4-5-20250929', 3, 15, 0.3],
    ['claude-haiku-5-5', 0.1, 0.5, 0.01], ['claude-haiku-4-5-20251001', 1, 5, 0.1],
  ];
  for (const [model, input, output, read] of list) {
    const r = ratesFor(call({ model, input: 1000 }))!;
    assert.deepEqual([r.input, r.output, r.cacheRead].map((x) => +(x * 1e6).toFixed(6)), [input, output, read], model);
    near(r.write5m, r.input * 1.25, 1e-15);
    near(r.write1h, r.input * 2, 1e-15);
  }
});

// ---------- gaps found by mutation testing

test('CLAUDE.md: our block is replaced in place, keeping the text before and after it exactly', () => {
  const old = fix.claudeMdBlock(['old tip']);
  const md = `# Project\n\nIntro line.\n\n${old}\n\n## Notes\nkeep me\n`;
  const next = fix.claudeMdBlock(['new tip']);
  assert.equal(fix.withBlock(md, next), `# Project\n\nIntro line.\n\n${next}\n\n## Notes\nkeep me\n`);
  assert.equal(fix.withBlock('', next), `${next}\n`);
  assert.equal(fix.withBlock('# Mine\n\n\n', next), `# Mine\n\n${next}\n`);
});

test('fix: large-output waste is split exactly into shell commands and MCP tools; built-in tools count as neither', () => {
  const f = (group: string, costUsd: number) => ({ key: group, kind: 'large_output' as const, group, costUsd, tokens: 1, sessionId: 's', project: '', ts: 0, detail: '' });
  const a: any = { groups: [{ kind: 'large_output', group: '', costUsd: 3.75, findings: [f('npm test', 1), f('mcp__github__search', 2), f('WebFetch', 0.5), f('unknown tool', 0.25)] }, { kind: 'idle_expiry', group: '1h', costUsd: 9, findings: [f('1h', 9)] }] };
  assert.deepEqual(fix.outputWaste(a), { shell: 1, mcp: 2 });
  const tips = (kind: string, costUsd: number) => fix.tipsFor({ groups: [{ kind, group: '', costUsd, findings: [] }] } as any).length;
  assert.deepEqual([tips('large_output', 0.5), tips('large_output', 0.49), tips('repeated_read', 0.5), tips('cache_rebuild', 0.5), tips('cache_rebuild', 0.49), tips('idle_expiry', 99)], [1, 0, 1, 1, 0, 0]);
});

test('repeated reads: different ranges are different reads, an edit resets ranged reads, tiny results are ignored', async () => {
  const dir = tempDir();
  const read = (id: string, input: Record<string, unknown>) => ({ id, name: 'Read', input: { file_path: '/w/a.ts', ...input } });
  const t = new Transcript('s', '/w')
    .assistant('m1', '2026-12-01T10:00:00Z', { write: 10_000 }, { tools: [read('r1', { offset: 1, limit: 100 })] })
    .toolResult('r1', '2026-12-01T10:00:01Z', tokensOf(3000))
    .assistant('m2', '2026-12-01T10:00:02Z', { read: 10_000, write: 3000 }, { tools: [read('r2', { offset: 200, limit: 100 })] })
    .toolResult('r2', '2026-12-01T10:00:03Z', tokensOf(3000))
    .assistant('m3', '2026-12-01T10:00:04Z', { read: 13_000, write: 3000 }, { tools: [{ id: 'e1', name: 'Edit', input: { file_path: '/w/a.ts', old_string: 'a', new_string: 'b' } }] })
    .toolResult('e1', '2026-12-01T10:00:05Z', 'ok')
    .assistant('m4', '2026-12-01T10:00:06Z', { read: 16_000, write: 10 }, { tools: [read('r3', { offset: 1, limit: 100 })] })
    .toolResult('r3', '2026-12-01T10:00:07Z', tokensOf(3000))
    .assistant('m5', '2026-12-01T10:00:08Z', { read: 16_010, write: 3000 }, { tools: [read('r4', { offset: 1, limit: 100 })] })
    .toolResult('r4', '2026-12-01T10:00:09Z', tokensOf(3000))
    .assistant('m6', '2026-12-01T10:00:10Z', { read: 19_010, write: 3000 }, { tools: [{ id: 'r5', name: 'Read', input: { file_path: '/w/tiny.ts' } }] })
    .toolResult('r5', '2026-12-01T10:00:11Z', tokensOf(100))
    .assistant('m7', '2026-12-01T10:00:12Z', { read: 22_010, write: 100 }, { tools: [{ id: 'r6', name: 'Read', input: { file_path: '/w/tiny.ts' } }] })
    .toolResult('r6', '2026-12-01T10:00:13Z', tokensOf(100))
    .assistant('m8', '2026-12-01T10:00:14Z', { read: 22_110, write: 100 });
  write(dir, 'p/s.jsonl', t);
  const a = await analyze({ agents: ['claude'], dir, sinceMs: 0, minOutputTokens: 2000 });
  const reads = a.groups.filter((g) => g.kind === 'repeated_read').flatMap((g) => g.findings);
  assert.deepEqual(reads.map((f) => [f.key, f.tokens]), [['read|r4', 3000]], 'only the same range read twice after the edit');
});

test('cache misses smaller than 2000 tokens are not reported, even when the server names a reason', () => {
  const ch = { agent: 'claude' as const, file: 'f', sessionId: 's', project: '', isSubagent: false, calls: [call({ id: 'a', cacheRead: 50_000 }), call({ id: 'b', ts: Date.parse('2026-12-10T10:00:10Z'), cacheRead: 48_500, cacheWrite: 1_500, missReason: 'tools_changed', missTokens: 1_500 })] };
  assert.deepEqual(detectCacheMisses(ch, { sinceMs: 0, minOutputTokens: 2000 }), []);
  ch.calls[1]!.missTokens = 2_000;
  assert.equal(detectCacheMisses(ch, { sinceMs: 0, minOutputTokens: 2000 }).length, 1);
});

test('hook: quiet unless both the token and the dollar thresholds are met; uses Claude Code figures without a transcript', () => {
  const dir = tempDir();
  const f = path.join(dir, 's.jsonl');
  fs.writeFileSync(f, new Transcript('s').assistant('m', '2026-12-10T08:00:00Z', { read: 100_000, write: 1000, output: 100 }).text());
  const now = Date.parse('2026-12-10T10:00:00Z');
  const run = (minTokens: number, minUsd: number, input: object = { transcript_path: f }) =>
    runHook({ hook_event_name: 'UserPromptSubmit', prompt: 'x', session_id: 's', ...input }, { block: false, minTokens, minUsd, now, stateFile: path.join(tempDir(), 'st.json') });
  // 101,100 tokens re-sent: $0.79 at Opus 5.5 one-hour write minus read rates.
  assert.ok(run(100_000, 0.78));
  assert.equal(run(102_000, 0.1), undefined, 'below the token threshold');
  assert.equal(run(1000, 0.8), undefined, 'below the dollar threshold');
  const fromClaude = run(0, 0, { seconds_since_last_response: 7200, context_tokens: 90_000, prompt_cache_likely_expired: true, estimated_cache_write_usd: 1.23 }) as any;
  assert.match(fromClaude.systemMessage, /2 hours.*90k tokens.*\$1\.23/);
  assert.equal(run(0, 0, { context_tokens: 90_000, estimated_cache_write_usd: 1.23 }), undefined, 'no transcript and no expiry flag: nothing to say');
});

// ---------- subscription mode

import { detectPlan, planOf } from '../src/plan.ts';
import { amount, share, usd } from '../src/units.ts';

test('amounts read well: dollars with separators, shares with sensible precision', () => {
  assert.equal(usd(1825.4), '$1,825');
  assert.equal(usd(86.5), '$86.50');
  assert.equal(share(0.19), '19%');
  assert.equal(share(0.042), '4.2%');
  assert.equal(share(0.0004), '<0.1%');
  assert.equal(share(0), '0%');
  assert.equal(amount(50, { plan: 'subscription', totalUsd: 200 }), '25%');
  assert.equal(amount(50, { plan: 'api', totalUsd: 200 }), '$50.00');
});

test('the plan is read from each agent\'s login files, by the presence of a field only', () => {
  const home = tempDir();
  const env = {};
  assert.equal(planOf('claude', env, home), undefined);
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'x' } }));
  assert.equal(planOf('claude', env, home), 'subscription');
  assert.equal(planOf('claude', { ANTHROPIC_API_KEY: 'k' }, home), 'api');
  const cfg = tempDir();
  fs.writeFileSync(path.join(cfg, '.claude.json'), JSON.stringify({ numStartups: 3 }));
  assert.equal(planOf('claude', { CLAUDE_CONFIG_DIR: cfg }, home), undefined);

  fs.mkdirSync(path.join(home, '.codex'));
  fs.writeFileSync(path.join(home, '.codex', 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt' }));
  assert.equal(planOf('codex', env, home), 'subscription');
  fs.writeFileSync(path.join(home, '.codex', 'auth.json'), JSON.stringify({ auth_mode: 'apikey' }));
  assert.equal(planOf('codex', env, home), 'api');

  fs.mkdirSync(path.join(home, '.gemini'));
  fs.writeFileSync(path.join(home, '.gemini', 'settings.json'), JSON.stringify({ security: { auth: { selectedType: 'oauth-personal' } } }));
  assert.equal(planOf('gemini', env, home), 'subscription');
  fs.writeFileSync(path.join(home, '.gemini', 'settings.json'), '{not json');
  assert.equal(planOf('gemini', env, home), undefined);

  // The agent with the most usage decides; unknown means API.
  assert.equal(detectPlan({ claude: { costUsd: 90 }, codex: { costUsd: 10 } }, env, home), 'subscription');
  assert.equal(detectPlan({ codex: { costUsd: 90 }, claude: { costUsd: 10 } }, env, home), 'api');
  assert.equal(detectPlan({}, env, home), 'api');
});

test('--plan switches the unit, rejects unknown values, and JSON says which plan was used', () => {
  const dir = path.join(import.meta.dirname, 'fixtures', 'golden', 'claude', 'projects');
  const args = [CLI, '--dir', dir, '--agent', 'claude', '--since', '2026-12-01'];
  const sub = spawnSync(process.execPath, [...args, '--plan', 'subscription'], { encoding: 'utf8' });
  assert.match(sub.stdout, /^Usage .* subscription \(≈ \$/m);
  assert.match(sub.stdout, /Avoidable usage/);
  const api = spawnSync(process.execPath, [...args, '--plan', 'api'], { encoding: 'utf8' });
  assert.match(api.stdout, /^Spend \$.* at API prices/m);
  const bad = spawnSync(process.execPath, [...args, '--plan', 'pro'], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /--plan must be auto, subscription or api/);
  const json = spawnSync(process.execPath, [...args, '--plan', 'subscription', '--json'], { encoding: 'utf8' });
  assert.equal(JSON.parse(json.stdout).plan, 'subscription');
});

// ---------- plugin

test('fix adds no hook when the token-doctor plugin is enabled, since the plugin brings its own', async () => {
  const a = await emptyAnalysis();
  const files: fix.Files = { settings: { enabledPlugins: { 'token-doctor@token-doctor': true } }, claudeMd: '' };
  assert.ok(!fix.plan(a, files, 'token-doctor hook', false).some((c) => c.id === 'hook'));
  const off: fix.Files = { settings: { enabledPlugins: { 'token-doctor@token-doctor': false } }, claudeMd: '' };
  assert.ok(fix.plan(a, off, 'token-doctor hook', false).some((c) => c.id === 'hook'));
});

test('hook --plugin stays silent when fix installed the hook in settings, so warnings never repeat', () => {
  const p = path.join(tempDir(), 't.jsonl');
  fs.writeFileSync(p, new Transcript('s', '/w').assistant('m1', '2020-01-01T00:00:00Z', { write: 100 }).text());
  const run = (home: string, id: string) =>
    spawnSync(process.execPath, [CLI, 'hook', '--plugin', '--min-tokens', '0', '--min-usd', '0'], {
      input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'resume', session_id: id, transcript_path: p }),
      encoding: 'utf8',
      env: { ...process.env, CLAUDE_CONFIG_DIR: home },
    });
  const plain = tempDir();
  assert.match(run(plain, 'a').stdout, /systemMessage/, 'no other hook: the plugin speaks');
  const withFix = tempDir();
  fs.writeFileSync(path.join(withFix, 'settings.json'), JSON.stringify({ hooks: fix.hookEntries('npx -y token-doctor@0.3.0 hook', false) }));
  const r = run(withFix, 'b');
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '', 'the settings hook speaks instead');
});

test('fix --only applies just the chosen changes without asking, and rejects numbers not in the list', () => {
  const home = tempDir();
  const env = { ...process.env, CLAUDE_CONFIG_DIR: home, PATH: '' };
  const run = (...a: string[]) => spawnSync(process.execPath, [CLI, 'fix', '--dir', tempDir(), ...a], { env, encoding: 'utf8' });
  const bad = run('--only', '1,x');
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /--only takes numbers or names/);
  const missing = run('--only', '7');
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /There is no change 7/);
  assert.ok(!fs.existsSync(path.join(home, 'settings.json')), 'nothing written on an error');
  const ok = run('--only', '1');
  assert.equal(ok.status, 0, ok.stderr);
  assert.ok(fix.hasHook(JSON.parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8'))));
});

test('fix --only lists just the changes it applies; a dry run lists them all', () => {
  const home = tempDir();
  const env = { ...process.env, CLAUDE_CONFIG_DIR: home, PATH: '' };
  const logs = path.join(import.meta.dirname, 'fixtures', 'golden', 'claude', 'projects');
  const run = (...a: string[]) => spawnSync(process.execPath, [CLI, 'fix', '--dir', logs, '--since', '2026-12-01', ...a], { env, encoding: 'utf8' });
  const dry = run('--dry-run');
  assert.match(dry.stdout, /^1\. /m);
  assert.match(dry.stdout, /^2\. Add token-hygiene/m);
  const one = run('--only', 'claude_md');
  assert.equal(one.status, 0, one.stderr);
  assert.doesNotMatch(one.stdout, /^1\. /m, 'the change not chosen is not listed');
  assert.match(one.stdout, /^2\. Add token-hygiene[\s\S]*Applied 1 change\./m);
});

test('fix --uninstall deletes a CLAUDE.md that held only its block, and keeps one with other text', () => {
  for (const [start, left] of [[undefined, false], ['# Mine\n', true]] as const) {
    const home = tempDir();
    const md = path.join(home, 'CLAUDE.md');
    if (start) fs.writeFileSync(md, start);
    const files = fix.readFiles(home);
    fix.writeFiles(home, files, { ...files, claudeMd: fix.withBlock(files.claudeMd, fix.claudeMdBlock([])) });
    const added = fix.readFiles(home);
    fix.writeFiles(home, added, fix.uninstall(added));
    assert.equal(fs.existsSync(md), left);
    if (left) assert.equal(fs.readFileSync(md, 'utf8').trim(), '# Mine');
  }
});

test('fix --uninstall also removes the hook memory, unless the plugin still runs the hook', () => {
  const home = tempDir();
  const env = { ...process.env, CLAUDE_CONFIG_DIR: home, PATH: '' };
  const state = path.join(home, 'token-doctor', 'hook-state.json');
  const un = () => spawnSync(process.execPath, [CLI, 'fix', '--uninstall', '--yes'], { env, encoding: 'utf8' });
  fs.mkdirSync(path.dirname(state));
  fs.writeFileSync(state, '{}');
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ enabledPlugins: { 'token-doctor@token-doctor': true } }));
  assert.match(un().stdout, /Nothing to remove/);
  assert.ok(fs.existsSync(state), 'kept while the plugin is enabled');
  fs.writeFileSync(path.join(home, 'settings.json'), '{}');
  const r = un();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /memory of past warnings[\s\S]*Removed\./);
  assert.ok(!fs.existsSync(path.dirname(state)), 'the token-doctor folder is gone');
  assert.equal(fs.readFileSync(path.join(home, 'settings.json'), 'utf8'), '{}', 'settings untouched');
  assert.match(un().stdout, /Nothing to remove/);
});

test('plugin files agree with the package: version, hook command and pre-approved commands', () => {
  const root = path.join(import.meta.dirname, '..');
  const read = (f: string) => fs.readFileSync(path.join(root, f), 'utf8');
  const pkg = JSON.parse(read('package.json'));
  const plugin = JSON.parse(read('.claude-plugin/plugin.json'));
  const market = JSON.parse(read('.claude-plugin/marketplace.json'));
  assert.equal(plugin.version, pkg.version);
  assert.equal(market.plugins[0].name, plugin.name);
  assert.equal(market.plugins[0].source.package, pkg.name);
  assert.equal(market.plugins[0].source.version, `^${pkg.version}`);
  for (const f of ['.claude-plugin/plugin.json', 'skills', 'hooks', 'dist']) assert.ok(pkg.files.includes(f), `package.json files must ship ${f}`);
  const hooks = JSON.parse(read('hooks/hooks.json')).hooks;
  for (const ev of ['SessionStart', 'UserPromptSubmit']) {
    // Exec form: no shell, so it runs the same under bash, zsh and PowerShell.
    const h = hooks[ev][0].hooks[0];
    assert.deepEqual([h.command, ...h.args], ['node', '${CLAUDE_PLUGIN_ROOT}/dist/cli.js', 'hook', '--plugin'], ev);
  }
  for (const name of fs.readdirSync(path.join(root, 'skills'))) {
    const s = read(`skills/${name}/SKILL.md`);
    const front = s.match(/^---\n([\s\S]*?)\n---\n/)?.[1] ?? '';
    for (const line of front.split('\n')) {
      const value = line.slice(line.indexOf(':') + 1).trim();
      // An unquoted YAML value with ": " in it breaks the whole header, and Claude Code then drops every field.
      assert.ok(/^["']/.test(value) || !value.includes(': '), `${name}: quote this value or drop the ": " (${line})`);
    }
    const allowed = s.match(/^allowed-tools: Bash\((.*)\)$/m)?.[1];
    const injected = s.match(/^!`(.*)`$/m)?.[1];
    assert.ok(allowed && injected, name);
    const prefix = allowed.replace(/\*$/, '');
    assert.ok(injected.startsWith(prefix), `${name}: the injected command must be pre-approved`);
  }
});

test('with the plugin on, fix offers to remove an older settings hook, which would keep the plugin quiet', async () => {
  const a = await emptyAnalysis();
  const before: fix.Files = {
    settings: {
      enabledPlugins: { 'token-doctor@token-doctor': true },
      hooks: { ...fix.hookEntries('npx -y token-doctor@0.2.0 hook', false), Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] },
    },
    claudeMd: '',
  };
  const changes = fix.plan(a, before, 'npx -y token-doctor@0.4.0 hook', false);
  assert.deepEqual(changes.map((c) => c.id), ['hook_remove']);
  assert.match(changes[0]!.why, /token-doctor@0\.2\.0/);
  assert.ok(!changes[0]!.preview.includes('say done'), 'the preview shows only what goes');
  const after = fix.apply(changes, before, 'npx -y token-doctor@0.4.0 hook', false, a);
  assert.ok(!fix.hasHook(after.settings));
  assert.equal(after.settings.hooks.Stop.length, 1, 'other hooks stay');
  assert.deepEqual(fix.plan(a, after, 'npx -y token-doctor@0.4.0 hook', false), []);
});

test('fix --only takes names, lists them in a dry run, and is refused with --uninstall', () => {
  const home = tempDir();
  const env = { ...process.env, CLAUDE_CONFIG_DIR: home, PATH: '' };
  const run = (...a: string[]) => spawnSync(process.execPath, [CLI, 'fix', '--dir', tempDir(), ...a], { env, encoding: 'utf8' });
  assert.match(run('--dry-run').stdout, /--only <numbers or names> \(names: 1 hook\)/);
  assert.match(run('--only', 'claude_md').stderr, /There is no change claude_md in the list/);
  const un = run('--uninstall', '--only', '1');
  assert.notEqual(un.status, 0);
  assert.match(un.stderr, /--uninstall removes everything/);
  assert.equal(run('--only', 'hook').status, 0);
  assert.ok(fix.hasHook(JSON.parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8'))));
});

test('report --read-only refuses every option that writes a file; --temp writes to the temp folder', () => {
  const tmp = tempDir();
  const run = (...a: string[]) =>
    spawnSync(process.execPath, [CLI, '--agent', 'claude', '--dir', tempDir(), ...a], { encoding: 'utf8', env: { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp, PATH: '' } });
  for (const bad of [['--html'], ['--open'], ['--temp'], ['--out', path.join(tmp, 'x.html')]]) {
    const r = run('--read-only', ...bad);
    assert.notEqual(r.status, 0, bad.join(' '));
    assert.match(r.stderr, /read-only/);
  }
  assert.equal(fs.readdirSync(tmp).length, 0, 'nothing written');
  assert.equal(run('--read-only').status, 0);
  const t = run('--temp');
  assert.equal(t.status, 0, t.stderr);
  assert.ok(fs.existsSync(path.join(tmp, 'token-doctor-report.html')));
  assert.match(run('--temp', '--out', 'x.html').stderr, /--out or --temp, not both/);
});

test('fix --plugin treats the plugin as present: an older settings hook is offered for removal, never an update', () => {
  const home = tempDir();
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ hooks: fix.hookEntries('npx -y token-doctor@0.2.0 hook', false) }));
  const env = { ...process.env, CLAUDE_CONFIG_DIR: home, PATH: '' };
  const out = execFileSync(process.execPath, [CLI, 'fix', '--plugin', '--dry-run', '--dir', tempDir()], { env, encoding: 'utf8' });
  assert.match(out, /names: 1 hook_remove\)/);
  const plain = execFileSync(process.execPath, [CLI, 'fix', '--dry-run', '--dir', tempDir()], { env, encoding: 'utf8' });
  assert.match(plain, /names: 1 hook\)/, 'outside the plugin, the old hook is updated');
});

test('the directory edition ships only the report and the warning, and its files keep to the directory rules', () => {
  const root = path.join(import.meta.dirname, '..');
  const out = path.join(tempDir(), 'edition');
  execFileSync(process.execPath, [path.join(root, 'scripts/build-directory.mjs'), out], { encoding: 'utf8' });
  const files = (fs.readdirSync(out, { recursive: true }) as string[]).map((f) => f.replaceAll('\\', '/')).filter((f) => fs.statSync(path.join(out, f)).isFile());
  for (const f of ['.claude-plugin/plugin.json', 'README.md', 'LICENSE', 'dist/plugin.js', 'hooks/hooks.json', 'skills/report/SKILL.md', 'skills/open/SKILL.md']) assert.ok(files.includes(f), f);
  // Settings editing, other agents' logs and logins, and the command line stay out.
  for (const f of files) assert.doesNotMatch(f, /fix|codex|gemini|plan\.js|cli\.js|node_modules|lock/, f);
  const read = (f: string) => fs.readFileSync(path.join(out, f), 'utf8');
  for (const f of files) {
    assert.doesNotMatch(read(f), /\bnpx (-y )?token-doctor|auth\.json|node:https?|node:net|\bfetch\(/, `${f}: no launcher, other login files or network code`);
    assert.ok(fs.statSync(path.join(out, f)).size < 256 * 1024, f);
  }
  for (const f of ['skills/report/SKILL.md', 'skills/open/SKILL.md', 'hooks/hooks.json']) {
    assert.ok(read(f).includes('${CLAUDE_PLUGIN_ROOT}/dist/plugin.js'), f);
    assert.ok(!read(f).includes('..'), `${f}: paths must not climb`);
  }
  assert.equal(JSON.parse(read('package.json')).version, JSON.parse(read('.claude-plugin/plugin.json')).version);
});

test('directory plugin: report and open read only Claude Code logs, refuse other options, and write one private page', () => {
  const home = tempDir();
  const plugin = path.join(import.meta.dirname, '..', 'src', 'plugin.ts');
  const run = (...args: string[]) => spawnSync(process.execPath, [plugin, ...args], { encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: home, PATH: '', Path: '' } });
  assert.match(run('report').stdout, /^No Claude Code activity found in the last 30d\.\nTry --since 90d\.\n$/);
  for (const bad of [['report', '--out', 'x'], ['report', '--dir', '/'], ['report', '--plan', 'free'], ['fix'], []]) assert.equal(run(...bad).status, 2, bad.join(' '));
  assert.equal(fs.existsSync(path.join(home, 'token-doctor')), false, 'report writes nothing');
  assert.equal(run('open', '--since', '7d').status, 0);
  const page = path.join(home, 'token-doctor', 'report.html');
  assert.match(fs.readFileSync(page, 'utf8'), /\/token-doctor:open/);
  if (process.platform !== 'win32') assert.equal(fs.statSync(page).mode & 0o777, 0o600);
});

test('fix treats a token-doctor plugin from any marketplace as the plugin', () => {
  assert.equal(fix.pluginEnabled({ enabledPlugins: { 'token-doctor@claude-plugins-community': true } }), true);
  assert.equal(fix.pluginEnabled({ enabledPlugins: { 'token-doctor@x': false, 'other@token-doctor': true } }), false);
});

test('the community edition holds only text and an icon, and leaves running the tool to the user', () => {
  const root = path.join(import.meta.dirname, '..', 'community');
  const files = (fs.readdirSync(root, { recursive: true }) as string[]).map((f) => f.replaceAll('\\', '/')).filter((f) => fs.statSync(path.join(root, f)).isFile());
  assert.deepEqual(files.sort(), ['.claude-plugin/icon.png', '.claude-plugin/plugin.json', 'LICENSE', 'README.md', 'skills/report/SKILL.md']);
  const skill = fs.readFileSync(path.join(root, 'skills/report/SKILL.md'), 'utf8');
  assert.doesNotMatch(skill, /^allowed-tools|!`|\bnpx\b|npm install/m);
  assert.match(skill, /Do not run token-doctor or any other command/);
  // The directory refuses commands that download and run a package, in the README too.
  assert.doesNotMatch(fs.readFileSync(path.join(root, 'README.md'), 'utf8'), /\b(npx|bunx|dlx)\b|npm install/);
  assert.doesNotMatch(skill, /Bash tool/);
  // The commands it gives the user must be ones the tool accepts.
  const commands = [...skill.matchAll(/^\|[^|]*\| `token-doctor ([^`]*)`/gm)].map((m) => m[1]!.split(' '));
  assert.equal(commands.length, 2);
  for (const args of commands) {
    const none = tempDir();
    const r = spawnSync(process.execPath, [CLI, ...args, '--dir', none, ...(args[0] === 'limit' ? [] : ['--codex-dir', none, '--gemini-dir', none])], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  }
});
