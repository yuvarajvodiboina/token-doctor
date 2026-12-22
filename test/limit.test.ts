import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { collect } from '../src/analyze.ts';
import { NO_LIMIT, duration, elsewhere, limitHits, limitName, limitReport, pickHit, renderLimit } from '../src/limit.ts';
import { parseFile } from '../src/parse.ts';
import { redact } from '../src/redact.ts';
import { plain } from '../src/report.ts';
import { Transcript, tempDir, tokensOf, write } from './helpers.ts';

const near = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);
const CLI = path.join(import.meta.dirname, '..', 'src', 'cli.ts');
const at = (t: string, day = '10') => `2026-12-${day}T${t}:00Z`;
const M = 1e6;

async function run(dir: string, opt: { weekly?: boolean; back?: number } = {}) {
  const col = await collect({ dir, dirs: { claude: dir }, agents: ['claude'], sinceMs: 0, minOutputTokens: 2000 });
  const hits = limitHits(col.chains);
  const hit = pickHit(hits, opt)!;
  return { hits, col, r: await limitReport(col, hit, hits, parseFile) };
}
const show = (x: Awaited<ReturnType<typeof run>>) => renderLimit(x.r, { style: plain, sinceLabel: 'in the last 30d', hits: x.hits });

test('a limit report counts only the use between the start of the window and the limit', async () => {
  const dir = tempDir();
  // Window 10:00–15:00, hit at 12:00.
  write(dir, 'p/a.jsonl', new Transcript('a', '/w/app')
    .assistant('before', at('09:59'), { write: 100_000, output: 10 })
    .assistant('in1', at('10:05'), { read: 100_000, write: 1000, output: 1000 })
    .assistant('in2', at('11:00'), { read: 101_000, write: 2000, output: 500 })
    .limit(at('12:00'), at('15:00'))
    .assistant('after', at('15:10'), { read: 103_000, write: 100, output: 10 }));
  const { r, hits } = await run(dir);
  assert.equal(hits.length, 1);
  assert.equal(r.name, '5-hour');
  assert.equal(r.fromMs, Date.parse(at('10:00')));
  assert.equal(r.firstTs, Date.parse(at('10:05')));
  assert.equal(r.calls, 2);
  // Opus 5.5: read $0.20, 1-hour write $8, output $20 per million tokens.
  near(r.costUsd, (201_000 * 0.2 + 3000 * 8 + 1500 * 20) / M);
  near(r.parts.reread, (201_000 * 0.2) / M);
  near(r.parts.sent, (3000 * 8) / M);
  near(r.parts.replies, (1500 * 20) / M);
  assert.equal(r.sessions[0]!.maxContext, 103_000);
});

test('a large output is charged only for the turns inside the window', async () => {
  const dir = tempDir();
  const t = new Transcript('a', '/w/app')
    .assistant('c1', at('09:00'), { write: 50_000, output: 0 }, { tools: [{ id: 't1', name: 'Bash', input: { command: 'npm test' } }] })
    .toolResult('t1', at('09:01'), tokensOf(12_000))
    .assistant('c2', at('09:02'), { read: 50_000, write: 12_000 }) // written before the window
    .assistant('c3', at('10:10'), { read: 62_000, write: 10 })
    .assistant('c4', at('10:11'), { read: 62_010, write: 10 })
    .limit(at('12:00'), at('15:00'))
    .assistant('c5', at('15:01'), { read: 62_020, write: 10 });
  write(dir, 'p/a.jsonl', t);
  const { r } = await run(dir);
  const g = r.groups.find((x) => x.kind === 'large_output')!;
  near(g.costUsd, (10_000 * 0.2 * 2) / M); // 10k above the size limit, re-read on two turns
  assert.match(g.findings[0]!.detail, /carried 2 more turns/);
  assert.match(show(await run(dir)), /still in the context/);
});

test('avoidable use says how much longer the limit would have lasted, at the same pace', async () => {
  const dir = tempDir();
  write(dir, 'p/a.jsonl', new Transcript('a', '/w/app')
    .assistant('old', at('02:00'), { write: 400_000 })
    .assistant('back', at('10:00'), { write: 400_000 }) // the 1-hour cache is long gone
    .assistant('work', at('10:30'), { read: 400_000, write: 100_000 })
    .limit(at('12:00'), at('15:00')));
  const { r } = await run(dir);
  const waste = (400_000 * (8 - 0.2)) / M;
  near(r.wasteUsd, waste);
  near(r.extraMs, (2 * 3_600_000 * waste) / (r.costUsd - waste), 1);
  assert.equal(r.avoidable, true, '2h + 5.7h is past the reset');
  const text = show({ r, hits: [], col: undefined as any });
  assert.match(text, /Cache expired while idle/);
  assert.match(text, /probably not have hit the limit before it reset/);
  assert.ok(r.wasteUsd <= r.costUsd);
});

test('one limit logged by several sessions counts once, at the first message', async () => {
  const dir = tempDir();
  write(dir, 'p/a.jsonl', new Transcript('a').assistant('a1', at('10:05'), { write: 1000 }).limit(at('12:03'), at('15:00')).limit(at('12:09'), at('15:00')));
  write(dir, 'p/b.jsonl', new Transcript('b').limit(at('12:00'), at('15:00'))); // a session that did nothing else
  write(dir, 'p/c.jsonl', new Transcript('c').limit(at('18:00'), at('21:00')).limit(at('19:00'), at('08:00', '14'), 'seven_day').limit(at('19:00'), at('19:01'), 'overage'));
  const { hits } = await run(dir);
  assert.deepEqual(hits.map((h) => [h.type, new Date(h.ts).toISOString().slice(11, 16)]), [['five_hour', '12:00'], ['five_hour', '18:00'], ['seven_day', '19:00']]);
  assert.equal(pickHit(hits, {})!.type, 'seven_day');
  assert.equal(pickHit(hits, { back: 2 })!.ts, Date.parse(at('12:00')));
  assert.equal(pickHit(hits, { weekly: true, back: 1 }), undefined);
  // Use logged before 12:00 only; the 18:00 window has none here.
  assert.match(show(await run(dir, { back: 1 })), /No Claude Code use is logged on this computer/);
});

test('copies of a turn in a resumed session count once', async () => {
  const dir = tempDir();
  const turns = (id: string) => new Transcript(id, '/w/app').assistant('x1', at('10:00'), { write: 90_000 }).assistant('x2', at('11:30'), { write: 90_000 });
  write(dir, 'p/a.jsonl', turns('a').limit(at('12:00'), at('15:00')));
  write(dir, 'p/b.jsonl', turns('b'));
  const { r } = await run(dir);
  assert.equal(r.calls, 2);
  near(r.costUsd, (180_000 * 8) / M);
  assert.equal(r.groups[0]!.count, 1);
});

test('a weekly limit of one model counts only that model', async () => {
  const dir = tempDir();
  write(dir, 'p/a.jsonl', new Transcript('a')
    .assistant('o', at('10:00'), { write: 1000 }, { model: 'claude-opus-5-5' })
    .assistant('s', at('10:01'), { write: 9000 }, { model: 'claude-sonnet-5-5' })
    .limit(at('12:00'), at('12:00', '14'), 'seven_day_opus'));
  const { r } = await run(dir);
  assert.equal(r.name, 'weekly Opus');
  assert.deepEqual(r.models.map((m) => m.model), ['claude-opus-5-5']);
  assert.equal(limitName('seven_day'), 'weekly');
  assert.equal(limitName('seven_day_overage_included'), 'weekly');
});

test('much less use than usual before a limit points to use elsewhere', async () => {
  const dir = tempDir();
  const t = new Transcript('a', '/w/app');
  for (const [day, write_, first] of [['05', 100_000, '10:02'], ['06', 110_000, '10:02'], ['07', 90_000, '10:02'], ['08', 30_000, '11:30']] as const) {
    t.assistant(`u${day}`, at(first, day), { write: write_ }).compact(at('11:40', day)).limit(at('12:00', day), at('15:00', day));
  }
  write(dir, 'p/a.jsonl', t);
  const low = await run(dir);
  near(low.r.typicalUsd!, (100_000 * 8) / M);
  assert.equal(elsewhere(low.r), true);
  const text = show(low);
  assert.match(text, /opened 1h 30m before the first Claude Code use/);
  assert.match(text, /about 30% of what you usually log/);
  const normal = await run(dir, { back: 1 });
  assert.equal(elsewhere(normal.r), false);
  assert.doesNotMatch(show(normal), /Something else/);
});

test('windows on other models say nothing about what is usual', async () => {
  const dir = tempDir();
  const t = new Transcript('a', '/w/app');
  for (const day of ['04', '05', '06', '07']) t.assistant(`o${day}`, at('10:02', day), { write: 100_000 }).compact(at('11:40', day)).limit(at('12:00', day), at('15:00', day));
  t.assistant('f08', at('10:02', '08'), { write: 20_000 }, { model: 'claude-fable-5-2' }).limit(at('12:00', '08'), at('15:00', '08'));
  write(dir, 'p/a.jsonl', t);
  const { r } = await run(dir);
  assert.equal(r.typicalUsd, undefined);
  assert.equal(elsewhere(r), false);
});

test('a limit hit again after it was raised is its own hit; replies still arriving are not', async () => {
  const dir = tempDir();
  const t = new Transcript('a', '/w/app').assistant('a0', at('10:05'), { write: 50_000 }).limit(at('11:00'), at('15:00'));
  for (let i = 0; i < 3; i++) t.assistant(`late${i}`, at(`11:0${i + 1}`), { read: 50_000 });
  t.limit(at('11:10'), at('15:00'));
  write(dir, 'p/a.jsonl', t);
  assert.equal((await run(dir)).hits.length, 1);
  for (let i = 10; i < 30; i++) t.assistant(`more${i}`, at(`12:${i}`), { read: 50_000 });
  t.limit(at('13:00'), at('15:00')).limit(at('13:20'), at('15:00'));
  write(dir, 'p/a.jsonl', t);
  const { hits, r } = await run(dir);
  assert.deepEqual(hits.map((h) => new Date(h.ts).toISOString().slice(11, 16)), ['11:00', '13:00']);
  assert.equal(r.calls, 24, 'the whole window counts');
});

test('use on models without a price is not called no use', async () => {
  const dir = tempDir();
  write(dir, 'p/a.jsonl', new Transcript('a', '/w/app').assistant('n', at('10:05'), { write: 50_000 }, { model: 'claude-new-9' }).limit(at('12:00'), at('15:00')));
  const text = show(await run(dir));
  assert.match(text, /1 turn logged in that window, all on models token-doctor has no price for \(claude-new-9\)/);
  assert.doesNotMatch(text, /No Claude Code use/);
});

test('limit times read well', () => {
  assert.equal(duration(45 * 60_000), '45 min');
  assert.equal(duration(157 * 60_000), '2h 37m');
  assert.equal(duration(180 * 60_000), '3h');
  assert.equal(duration(76 * 3_600_000), '3d 4h');
});

test('the limit command: text, JSON, redacted, none found and bad input', async () => {
  const dir = tempDir();
  const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
  const cli = (...a: string[]) => spawnSync(process.execPath, [CLI, 'limit', '--dir', dir, ...a], { encoding: 'utf8' });
  const none = cli();
  assert.equal(none.status, 0);
  assert.match(none.stdout, /^No usage limit found/);
  assert.equal(cli('--json').stdout.trim(), 'null');
  write(dir, 'p/a.jsonl', new Transcript('a', '/w/secret-app')
    .assistant('c1', ago(100), { write: 50_000 }, { tools: [{ id: 't1', name: 'Bash', input: { command: 'npm test --token hunter2' } }] })
    .toolResult('t1', ago(99), tokensOf(20_000))
    .assistant('c2', ago(98), { read: 50_000, write: 20_000 })
    .limit(ago(60), ago(-120)));
  const out = cli();
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /what used up your 5-hour limit/);
  assert.match(out.stdout, /secret-app/);
  assert.match(out.stdout, / resets /);
  const hidden = cli('--redact');
  assert.doesNotMatch(hidden.stdout + cli('--redact', '--json').stdout, /secret-app|hunter2/);
  assert.match(hidden.stdout, /project 1/);
  const j = JSON.parse(cli('--json').stdout);
  assert.equal(j.type, 'five_hour');
  assert.equal(j.hits.length, 1);
  assert.equal(j.waste[0].kind, 'large_output');
  for (const bad of [['--back', 'x'], ['--back', '-1'], ['--back', '3']]) assert.equal(cli(...bad).status, 2, bad.join(' '));
});

test('text from logs cannot carry terminal escapes into the limit report', async () => {
  const dir = tempDir();
  write(dir, 'p/a.jsonl', new Transcript('a', '/w/\u001b]0;x\u0007app').assistant('c1', at('10:00'), { write: 1000 }).limit(at('12:00'), at('15:00'), 'five_hour'));
  assert.doesNotMatch(show(await run(dir)), /[\u001b\u0007]/);
  const { r } = await run(dir);
  assert.equal(redact(r).sessions[0]!.project, 'project 1');
});

test('a limit hit before the period does not turn up as its own later message', async () => {
  const dir = tempDir();
  write(dir, 'p/a.jsonl', new Transcript('a', '/w/app').assistant('a0', at('10:05'), { write: 50_000 }).limit(at('11:00'), at('15:00')).limit(at('12:30'), at('15:00')));
  const { chains } = await collect({ agents: ['claude'], dir, sinceMs: 0, minOutputTokens: 2000 });
  assert.equal(limitHits(chains, Date.parse(at('10:59'))).length, 1);
  assert.equal(limitHits(chains, Date.parse(at('12:00'))).length, 0);
});

test('the hint to look further back is left out when it would not help', () => {
  assert.match(NO_LIMIT('in the last 30d', Date.now() - 30 * 86_400_000), /Try --since 90d/);
  assert.doesNotMatch(NO_LIMIT('in the last 180d', Date.now() - 180 * 86_400_000), /Try --since/);
});
