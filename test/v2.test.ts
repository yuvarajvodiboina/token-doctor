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
import { clean } from '../src/report.ts';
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
  assert.equal(windowOf({ chains, findings: [], skipped: 0 }, 0).sessions[0]!.sessionId, 'original');
});

test('daily rows: one per calendar day when clocks go back (New York, November)', () => {
  const tz = process.env.TZ;
  process.env.TZ = 'America/New_York';
  try {
    const calls = Array.from({ length: 30 }, (_, d) => call({ id: 'c' + d, ts: new Date(2026, 9, 20 + d, 23, 30).getTime(), input: 1e6 }));
    const a = windowOf({ chains: [{ agent: 'claude', file: 'f', sessionId: 's', project: '/p', isSubagent: false, calls }], findings: [], skipped: 0 }, new Date(2026, 9, 20).getTime(), new Date(2026, 10, 19).getTime());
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
});
