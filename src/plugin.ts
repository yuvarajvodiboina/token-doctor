// Entry point of the edition in Anthropic's plugin directory (see directory/README.md): the
// report, the same report in the browser, what used up a plan limit, and the expired-cache warning. It reads Claude Code's
// own logs only, never changes settings or instructions, and makes no network requests.
// Built by scripts/build-directory.mjs, which ships only the modules imported from here.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { compare } from './compare.ts';
import { collectFrom, windowOf } from './core.ts';
import { runHookCommand } from './hook-command.ts';
import { renderHtml } from './html.ts';
import { NO_LIMIT, WEEK, limitHits, limitReport, pickHit, renderLimit } from './limit.ts';
import { openFile } from './open.ts';
import { findLogFiles, parseFile } from './parse.ts';
import { redact } from './redact.ts';
import { plain, render } from './report.ts';
import { claudeHome } from './settings.ts';
import { parseSince } from './since.ts';
import { PLANS, claudePlan, type Plan, type Units } from './units.ts';

const VERSION: string = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const TOP = 5;

const OPTIONS = {
  since: { type: 'string', default: '30d' },
  project: { type: 'string' },
  plan: { type: 'string', default: 'auto' },
  redact: { type: 'boolean', default: false },
} as const;

/** Claude Code's logs changed since a time; older ones cannot hold newer calls. */
const logsSince = (ms: number): string[] =>
  findLogFiles(path.join(claudeHome(), 'projects')).filter((f) => {
    try {
      return fs.statSync(f).mtimeMs >= ms;
    } catch {
      return false; // removed since it was listed
    }
  });

const labelOf = (since: string): string => (/^\d+\s*[hdw]$/.test(since) ? `last ${since}` : `period since ${since}`);

const LIMIT_OPTIONS = {
  since: { type: 'string', default: '30d' },
  back: { type: 'string', default: '0' },
  weekly: { type: 'boolean', default: false },
  redact: { type: 'boolean', default: false },
} as const;

async function limit(args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: LIMIT_OPTIONS, strict: true, allowPositionals: false });
  if (!/^\d+$/.test(values.back.trim())) throw new Error('--back must be a whole number of 0 or more.');
  const back = Number(values.back);
  const since = values.since.trim();
  const sinceMs = parseSince(since);
  const sinceLabel = `in the ${labelOf(since)}`;
  // A weekly limit counts use from up to a week before it was hit.
  const col = await collectFrom(logsSince(sinceMs - WEEK), parseFile, { sinceMs: sinceMs - WEEK, minOutputTokens: 2000 });
  const hits = limitHits(col.chains, sinceMs);
  const hit = pickHit(hits, { weekly: values.weekly, back });
  if (!hit) {
    if (back && pickHit(hits, { weekly: values.weekly })) throw new Error(`There are not that many limits ${sinceLabel}: use a smaller --back, or a longer --since.`);
    process.stdout.write(NO_LIMIT(sinceLabel, values.weekly));
    return;
  }
  const r = await limitReport(col, hit, hits, parseFile);
  const earlier = pickHit(hits, { weekly: values.weekly, back: back + 1 }) && `For an earlier one: /token-doctor:limit${values.weekly ? ' --weekly' : ''} --back ${back + 1}`;
  process.stdout.write(renderLimit(values.redact ? redact(r) : r, { style: plain, sinceLabel, hits, earlier }));
}

async function report(args: string[], inBrowser: boolean): Promise<void> {
  const { values } = parseArgs({ args, options: OPTIONS, strict: true, allowPositionals: false });
  const planArg = values.plan.trim().toLowerCase();
  if (planArg !== 'auto' && !(PLANS as string[]).includes(planArg)) throw new Error(`--plan must be auto, subscription or api, not "${values.plan}".`);
  const since = values.since.trim();
  const sinceMs = parseSince(since);
  const span = Date.now() - sinceMs;
  const fromMs = sinceMs - span; // the period before, to compare with
  const col = await collectFrom(logsSince(fromMs), parseFile, { sinceMs: fromMs, minOutputTokens: 2000, project: values.project });
  let a = windowOf(col, sinceMs);
  let prev = windowOf(col, fromMs, sinceMs);
  if (values.redact) {
    a = redact(a);
    prev = redact(prev);
  }
  const comparison = compare(a, prev);
  const plan: Plan = planArg === 'auto' ? (claudePlan() ?? 'api') : (planArg as Plan);
  const units: Units = { plan, totalUsd: a.summary.costUsd };
  const relative = /^\d+\s*[hdw]$/.test(since);
  const sinceLabel = labelOf(since);

  if (inBrowser) {
    const out = path.join(claudeHome(), 'token-doctor', 'report.html');
    fs.mkdirSync(path.dirname(out), { recursive: true });
    // Holds project and command names, so only this user may read it.
    fs.writeFileSync(out, renderHtml(a, { version: VERSION, sinceLabel, comparison, top: TOP, units, command: '/token-doctor:open' }), { mode: 0o600 });
    process.stdout.write(`Report written to ${out}${values.redact ? ' (project, file and command names hidden)' : ''}\n`);
    openFile(out);
    return;
  }
  process.stdout.write(
    render(a, {
      top: TOP,
      details: true,
      sinceLabel: `in the ${sinceLabel}`,
      style: plain,
      searched: 'Claude Code' + (values.project ? ` (project matching "${values.project}")` : ''),
      comparison,
      previousLabel: relative ? `the ${since} before` : 'the period before',
      units,
      planDetected: planArg === 'auto',
      plugin: true,
    }),
  );
}

const [command, ...rest] = process.argv.slice(2);
if (command === 'hook') {
  await runHookCommand({ block: false, plugin: true, minTokens: 50_000, minUsd: 0.5 });
} else {
  try {
    if (command === 'limit') await limit(rest);
    else if (command === 'report' || command === 'open') await report(rest, command === 'open');
    else throw new Error(`Unknown command "${command ?? ''}": use report, open, limit or hook.`);
  } catch (err) {
    process.stderr.write(`token-doctor: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 2;
  }
}
