/**
 * Writes made-up logs for the README screenshot: a week of Claude Code and Codex work on four
 * projects, with the usual causes of waste. No real usage is in them.
 * The week ends yesterday, so the default report window shows it.
 * Run: node test/demo-make.ts <out-dir>, then
 *      node src/cli.ts --dir <out-dir>/claude --codex-dir <out-dir>/codex --agent claude,codex \
 *        --since 7d --plan api --open
 */
import fs from 'node:fs';
import path from 'node:path';
import { Transcript, tokensOf } from './helpers.ts';

const out = path.resolve(process.argv[2] ?? 'demo-logs');
fs.rmSync(path.join(out, 'claude'), { recursive: true, force: true });
fs.rmSync(path.join(out, 'codex'), { recursive: true, force: true });

// A fixed seed, so the screenshot can be made again exactly.
let seed = 20261208;
const rnd = (): number => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
const pick = <T>(xs: T[]): T => xs[Math.floor(rnd() * xs.length)]!;
const between = (a: number, b: number): number => Math.round(a + rnd() * (b - a));

const SMALL = ['ls src', 'git status', 'rg -n "useCart" src', 'npm run lint -- --quiet', 'git log --oneline -5'];
const BIG = ['npm test', 'cat src/server/routes.ts', 'git diff', 'npm run build', 'docker compose logs api'];
const FILES = ['src/cart/checkout.ts', 'src/api/orders.ts', 'src/components/ProductList.tsx', 'README.md', 'src/db/schema.ts'];

// Day 0 is six days ago, day 5 yesterday; times are local, as the report shows them.
const today = new Date();
const dayStart = (d: number): number => new Date(today.getFullYear(), today.getMonth(), today.getDate() - 6 + d).getTime();

interface Plan {
  id: string;
  project: string;
  day: number;
  hour: number;
  turns: number;
  /** Turn numbers after which the session sits idle for this many minutes. */
  pauses: Record<number, number>;
  toolsChangedAt?: number;
}

function session(p: Plan): string {
  const t = new Transcript(p.id, p.project);
  let ms = dayStart(p.day) + (p.hour * 60 + between(0, 40)) * 60_000;
  const iso = () => new Date(ms).toISOString();
  let context = between(30_000, 42_000);
  let pending = 0;
  let lastOut = 0;
  const readFiles: string[] = [];
  for (let i = 0; i < p.turns; i++) {
    const idle = p.pauses[i];
    const id = `${p.id}-m${i}`;
    let usage: { read?: number; write?: number; output: number };
    const output = between(150, 900);
    if (i === 0) usage = { write: context, output };
    else if (idle) usage = { write: context + pending + lastOut, output };
    else usage = { read: context, write: pending + lastOut, output };
    const miss = p.toolsChangedAt === i ? { type: 'tools_changed', tokens: context } : undefined;
    if (miss) usage = { read: 1_500, write: context + pending + lastOut - 1_500, output };
    context += i === 0 ? 0 : pending + lastOut;

    // The next tool call: mostly small, sometimes a big log or a file read again.
    const r = rnd();
    let tool: { id: string; name: string; input: Record<string, unknown> };
    let size: number;
    if (r < 0.015) {
      tool = { id: `${id}-t`, name: 'Bash', input: { command: pick(BIG) } };
      size = between(5_000, 12_000);
    } else if (r < 0.022 && readFiles.length) {
      tool = { id: `${id}-t`, name: 'Read', input: { file_path: `${p.project}/${pick(readFiles)}` } };
      size = between(3_000, 7_000);
    } else if (r < 0.14) {
      // A file not read before in this session: the first of the list, then one per module.
      const f = readFiles.length < FILES.length ? FILES[readFiles.length]! : `src/modules/m${readFiles.length}.ts`;
      readFiles.push(f);
      tool = { id: `${id}-t`, name: 'Read', input: { file_path: `${p.project}/${f}` } };
      size = between(1_500, 6_000);
    } else if (r < 0.16) {
      tool = { id: `${id}-t`, name: 'mcp__browser__screenshot', input: {} };
      size = between(3_000, 5_000);
    } else {
      tool = { id: `${id}-t`, name: 'Bash', input: { command: pick(SMALL) } };
      size = between(80, 900);
    }
    t.assistant(id, iso(), usage, { tools: [tool], ...(miss ? { miss } : {}) });
    ms += between(5, 40) * 1000;
    t.toolResult(tool.id, iso(), tokensOf(size));
    pending = size;
    lastOut = output;
    ms += (idle ? 0 : between(10, 70)) * 1000;
    if (p.pauses[i + 1]) ms += p.pauses[i + 1]! * 60_000;
  }
  return t.text();
}

const plans: Plan[] = [
  { id: 'a1', project: '/work/storefront', day: 0, hour: 9, turns: 260, pauses: { 60: 95, 110: 140 } },
  { id: 'a2', project: '/work/storefront', day: 0, hour: 10, turns: 220, pauses: { 70: 180, 100: 65 }, toolsChangedAt: 30 },
  { id: 'a3', project: '/work/api', day: 0, hour: 15, turns: 90, pauses: { 75: 70 } },
  { id: 'a4', project: '/work/api', day: 1, hour: 9, turns: 280, pauses: { 50: 75, 100: 240, 140: 90 } },
  { id: 'a5', project: '/work/docs-site', day: 1, hour: 16, turns: 60, pauses: {} },
  { id: 'a6', project: '/work/storefront', day: 2, hour: 9, turns: 240, pauses: { 80: 130, 120: 80 } },
  { id: 'a7', project: '/work/mobile-app', day: 3, hour: 10, turns: 110, pauses: { 40: 70 }, toolsChangedAt: 90 },
  { id: 'a8', project: '/work/api', day: 4, hour: 13, turns: 100, pauses: { 60: 150 } },
  { id: 'a9', project: '/work/mobile-app', day: 5, hour: 8, turns: 230, pauses: { 60: 300, 110: 75 } },
  { id: 'a10', project: '/work/storefront', day: 5, hour: 16, turns: 80, pauses: {} },
];
for (const p of plans) {
  const dir = path.join(out, 'claude', `-work-${path.basename(p.project)}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${p.id}.jsonl`), session(p));
}

// Codex: two sessions on the API project, with a long build log and a pause.
const roll = (ms: number, type: string, payload: object) => JSON.stringify({ timestamp: new Date(ms).toISOString(), type, payload });
const cu = (input: number, cached: number, output: number) => ({ input_tokens: input, cached_input_tokens: cached, output_tokens: output, reasoning_output_tokens: 0, total_tokens: input + output });
for (const [n, day, turns, pauseAt] of [[1, 2, 70, 40], [2, 4, 60, 0]] as const) {
  let ms = dayStart(day) + 10 * 3_600_000;
  const id = `cx-${n}`;
  const lines = [roll(ms, 'session_meta', { id, session_id: id, cwd: '/work/api' }), roll(ms + 1000, 'turn_context', { turn_id: 't1', model: 'gpt-5.5', cwd: '/work/api' })];
  let ctx = 15_000;
  let prev = 0;
  for (let i = 0; i < turns; i++) {
    const big = rnd() < 0.1;
    const add = big ? between(6_000, 12_000) : between(200, 1_500);
    const pause = pauseAt && i === pauseAt;
    if (pause) ms += 50 * 60_000;
    ms += between(15, 60) * 1000;
    lines.push(roll(ms, 'response_item', { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: big ? 'cargo test' : 'cargo check -q' }), call_id: `${id}-k${i}` }));
    lines.push(roll(ms + 500, 'token_usage_record', { response_id: `${id}-r${i}`, turn_id: 't1', usage: cu(ctx, pause || i === 0 ? 0 : prev, between(100, 600)) }));
    lines.push(roll(ms + 2000, 'response_item', { type: 'function_call_output', call_id: `${id}-k${i}`, output: tokensOf(add) }));
    prev = ctx;
    ctx += add + 300;
  }
  const d = new Date(dayStart(day));
  const ymd = [String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')];
  const dir = path.join(out, 'codex', 'sessions', ...ymd);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `rollout-${ymd.join('-')}T10-00-00-${id}.jsonl`), lines.join('\n') + '\n');
}
console.log(`Demo logs written to ${out}`);
