#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { ALL_AGENTS, collect, windowOf, type AnalyzeOptions } from './analyze.ts';
import { check, parseUsd, parseWasteLimit, renderGithub, renderText, type Limits } from './check.ts';
import { compare } from './compare.ts';
import * as fix from './fix.ts';
import { defaultStateFile } from './hook.ts';
import { runHookCommand } from './hook-command.ts';
import { renderHtml } from './html.ts';
import { NO_LIMIT, WEEK, limitHits, limitJson, limitReport, pickHit, renderLimit } from './limit.ts';
import { openFile } from './open.ts';
import { parseFile } from './parse.ts';
import { detectPlan } from './plan.ts';
import { redact } from './redact.ts';
import { color, plain, render, toJson } from './report.ts';
import { parseSince } from './since.ts';
import { AGENT_NAMES, type Agent } from './types.ts';
import { PLANS, type Plan, type Units } from './units.ts';

// Same relative path from src/ and dist/.
const VERSION: string = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

// A closed pipe (token-doctor | head) is not an error.
process.stdout.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EPIPE') process.exit(0);
  throw err;
});

const HELP = `token-doctor ${VERSION}: find out why your AI coding agent burns tokens, and what to change.

Usage:
  token-doctor [report] [options]   rank the causes of waste, with fixes (default)
  token-doctor limit [options]      explain what used up the last Claude Code limit you hit
  token-doctor fix [options]        apply fixes to your Claude Code setup, after asking
  token-doctor check [options]      fail when spend or waste is over a budget (for CI)
  token-doctor hook [--block]       Claude Code hook: warn before re-sending an expired cache

Reading logs (all commands):
  --since <when>        7d, 24h, 2w or a date like 2026-12-01 (default 30d; check: 7d)
  --agent <list>        claude, codex, gemini, comma-separated (default: all found)
  --project <text>      only sessions whose project path contains <text>, in any case
  --min-output <n>      tokens at which a tool result counts as large (default 2000)
  --dir <path>          Claude Code projects folder (default ~/.claude/projects)
  --codex-dir <path>    Codex home (default $CODEX_HOME or ~/.codex)
  --gemini-dir <path>   Gemini CLI home (default ~/.gemini)

report:
  --top <n>             how many causes to show (default 5)
  --details             show the costliest examples of each cause
  --compare             compare with the period of the same length before
  --plan <p>            auto (default), subscription or api: on a subscription, amounts are
                        shown as shares of your usage instead of dollars
  --open                write the HTML report and open it in your browser
  --html                write a shareable HTML report without opening it
  --out <file>          where to write it (default token-doctor-report.html)
  --temp                write it to your temp folder instead
  --read-only           refuse the options above that write a file (the Claude Code plugin uses this)
  --redact              hide project, file and command names, for sharing
  --json                print machine-readable JSON

limit (Claude Code only; --agent and --project do not apply):
  --back <n>            look at the limit n hits before the latest one (default 0)
  --weekly              only weekly limits
  --redact, --json      as for report

fix:
  --yes                 apply every suggested change without asking
  --dry-run             show the changes without making them
  --only <n,n>          apply only these numbered changes from the list, without asking
  --block               make the hook stop a message once instead of only warning
  --uninstall           remove everything fix added

check:
  --max-spend <usd>     fail above this spend
  --max-waste <limit>   fail above this waste: a share like 20% or dollars like 50
  --format <f>          text (default), github (annotations + job summary) or json

hook (reads Claude Code's hook input on stdin):
  --block               stop a typed message once when the cache has expired
  --min-tokens <n>      stay quiet below this context size (default 50000)
  --min-usd <usd>       stay quiet below this extra cost (default 0.50)

Everything runs locally; nothing is sent anywhere.
`;

const COMMON = {
  since: { type: 'string' },
  agent: { type: 'string' },
  project: { type: 'string' },
  'min-output': { type: 'string', default: '2000' },
  dir: { type: 'string' },
  'codex-dir': { type: 'string' },
  'gemini-dir': { type: 'string' },
  help: { type: 'boolean', short: 'h', default: false },
} as const;

const COMMANDS = {
  report: {
    ...COMMON,
    top: { type: 'string', default: '5' },
    details: { type: 'boolean', default: false },
    compare: { type: 'boolean', default: false },
    html: { type: 'boolean', default: false },
    out: { type: 'string' },
    open: { type: 'boolean', default: false },
    temp: { type: 'boolean', default: false },
    'read-only': { type: 'boolean', default: false },
    redact: { type: 'boolean', default: false },
    json: { type: 'boolean', default: false },
    plan: { type: 'string', default: 'auto' },
    version: { type: 'boolean', short: 'v', default: false },
  },
  limit: {
    since: COMMON.since,
    dir: COMMON.dir,
    'min-output': COMMON['min-output'],
    help: COMMON.help,
    back: { type: 'string', default: '0' },
    weekly: { type: 'boolean', default: false },
    redact: { type: 'boolean', default: false },
    json: { type: 'boolean', default: false },
  },
  fix: {
    ...COMMON,
    yes: { type: 'boolean', short: 'y', default: false },
    'dry-run': { type: 'boolean', default: false },
    only: { type: 'string' },
    plugin: { type: 'boolean', default: false },
    block: { type: 'boolean', default: false },
    uninstall: { type: 'boolean', default: false },
  },
  check: {
    ...COMMON,
    'max-spend': { type: 'string' },
    'max-waste': { type: 'string' },
    format: { type: 'string', default: 'text' },
  },
  hook: {
    block: { type: 'boolean', default: false },
    plugin: { type: 'boolean', default: false },
    'min-tokens': { type: 'string', default: '50000' },
    'min-usd': { type: 'string', default: '0.5' },
    help: { type: 'boolean', short: 'h', default: false },
  },
} as const;

type Command = keyof typeof COMMANDS;

/** A number of 0 or more; anything else falls back, since a hook must never fail. */
const nonNegative = (v: string | undefined, fallback: number): number => {
  const n = Number(v);
  return v !== undefined && v.trim() !== '' && Number.isFinite(n) && n >= 0 ? n : fallback;
};

function parseAgents(v: string | undefined): Agent[] {
  if (!v) return ALL_AGENTS;
  const list = v
    .split(',')
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);
  for (const a of list) if (!(ALL_AGENTS as string[]).includes(a)) throw new Error(`Unknown agent "${a}". Use claude, codex or gemini.`);
  return list as Agent[];
}

function positive(v: string, flag: string): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${flag} must be a positive number.`);
  return n;
}

/** "A", "A or B", "A, B or C". */
const orList = (xs: string[]): string => (xs.length < 3 ? xs.join(' or ') : `${xs.slice(0, -1).join(', ')} or ${xs[xs.length - 1]}`);
const relative = (since: string): boolean => /^\d+\s*[hdw]$/.test(since.trim());
const sinceLabelOf = (since: string): string => (relative(since) ? `last ${since.trim()}` : `period since ${since}`);

/** Options shared by every command that reads logs. */
function readOptions(values: Record<string, any>, sinceDefault: string): AnalyzeOptions & { since: string } {
  const since = (values.since as string | undefined) ?? sinceDefault;
  const tty = process.stderr.isTTY && !values.json && values.format !== 'json';
  return {
    since,
    sinceMs: parseSince(since),
    minOutputTokens: positive(values['min-output'], '--min-output'),
    project: values.project,
    agents: parseAgents(values.agent),
    dirs: {
      ...(values.dir ? { claude: values.dir } : {}),
      ...(values['codex-dir'] ? { codex: values['codex-dir'] } : {}),
      ...(values['gemini-dir'] ? { gemini: values['gemini-dir'] } : {}),
    },
    onProgress: tty
      ? (done, total) => {
          if (done === total || done % 10 === 0) process.stderr.write(`\rReading logs… ${done}/${total}`);
          if (done === total) process.stderr.write('\r\x1b[K');
        }
      : undefined,
  };
}

async function report(values: Record<string, any>): Promise<number> {
  if (values['read-only'] && (values.html || values.open || values.temp || values.out !== undefined)) {
    throw new Error('This report is read-only, so it writes no file: --html, --open, --temp and --out are off. In Claude Code, /token-doctor:open opens the report in the browser.');
  }
  if (values.version) {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  const top = Number(values.top);
  if (!Number.isInteger(top) || top < 1) throw new Error('--top must be a whole number of 1 or more.');
  const planArg = String(values.plan).trim().toLowerCase();
  if (planArg !== 'auto' && !(PLANS as string[]).includes(planArg)) throw new Error(`--plan must be auto, subscription or api, not "${values.plan}".`);
  const opt = readOptions(values, '30d');
  const span = Date.now() - opt.sinceMs;
  // One pass over the logs covers both periods when comparing.
  const col = await collect({ ...opt, sinceMs: values.compare ? opt.sinceMs - span : opt.sinceMs });
  let a = windowOf(col, opt.sinceMs);
  let prev = values.compare ? windowOf(col, opt.sinceMs - span, opt.sinceMs) : undefined;
  if (values.redact) {
    a = redact(a);
    if (prev) prev = redact(prev);
  }
  const comparison = prev ? compare(a, prev) : undefined;
  const previousLabel = relative(opt.since) ? `the ${opt.since.trim()} before` : 'the period before';
  const planDetected = planArg === 'auto';
  const plan: Plan = planDetected ? detectPlan(a.summary.agents) : (planArg as Plan);
  const units: Units = { plan, totalUsd: a.summary.costUsd };

  if (values.json) {
    process.stdout.write(toJson(a, comparison, plan) + '\n');
    return 0;
  }
  if (values.html || values.open || values.temp) {
    if (values.temp && values.out !== undefined) throw new Error('Use --out or --temp, not both.');
    const out = values.temp ? path.join(os.tmpdir(), 'token-doctor-report.html') : path.resolve(values.out ?? 'token-doctor-report.html');
    try {
      fs.writeFileSync(out, renderHtml(a, { version: VERSION, sinceLabel: sinceLabelOf(opt.since), comparison, top, units, command: 'npx token-doctor --open' }));
    } catch (e: any) {
      throw new Error(`Can't write ${out}: ${e?.code === 'ENOENT' ? 'that folder does not exist' : e?.code === 'EACCES' ? 'permission denied' : e?.message}.`);
    }
    process.stdout.write(`Report written to ${out}${values.redact ? ' (project, file and command names hidden)' : ''}\n`);
    if (values.open) openFile(out);
    return 0;
  }
  const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
  process.stdout.write(
    render(a, {
      top,
      details: values.details,
      sinceLabel: `in the ${sinceLabelOf(opt.since)}`,
      style: useColor ? color : plain,
      searched: orList((opt.agents ?? ALL_AGENTS).map((x) => AGENT_NAMES[x])),
      project: values.project,
      self: fix.self(),
      comparison,
      previousLabel,
      units,
      planDetected,
    }),
  );
  return 0;
}

async function runLimit(values: Record<string, any>): Promise<number> {
  const back = Number(values.back);
  if (!/^\d+$/.test(String(values.back).trim())) throw new Error('--back must be a whole number of 0 or more.');
  const opt = readOptions(values, '30d');
  const sinceLabel = `in the ${sinceLabelOf(opt.since)}`;
  // A weekly limit counts use from up to a week before it was hit.
  const col = await collect({ ...opt, agents: ['claude'], sinceMs: opt.sinceMs - WEEK });
  const hits = limitHits(col.chains, opt.sinceMs);
  const hit = pickHit(hits, { weekly: values.weekly, back });
  if (!hit) {
    if (back && pickHit(hits, { weekly: values.weekly })) throw new Error(`There are not that many limits ${sinceLabel}: use a smaller --back, or a longer --since.`);
    process.stdout.write(values.json ? 'null\n' : NO_LIMIT(sinceLabel, opt.sinceMs, values.weekly));
    return 0;
  }
  let r = await limitReport(col, hit, hits, parseFile, opt.minOutputTokens);
  if (values.redact) r = redact(r);
  if (values.json) {
    process.stdout.write(limitJson(r, hits) + '\n');
    return 0;
  }
  const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
  process.stdout.write(renderLimit(r, { style: useColor ? color : plain, sinceLabel, hits, earlier: pickHit(hits, { weekly: values.weekly, back: back + 1 }) && `For an earlier one: ${fix.self()} limit${values.weekly ? ' --weekly' : ''} --back ${back + 1}` }));
  return 0;
}

/** "1,3", "1 3" or "hook,claude_md": the changes to apply, by number in the list or by name. */
function parseOnly(v: string): Set<number | string> {
  const parts = v.split(/[\s,]+/).filter(Boolean);
  const ok = (x: string) => /^[1-9]\d*$/.test(x) || (fix.CHANGE_IDS as readonly string[]).includes(x);
  if (!parts.length || !parts.every(ok)) {
    throw new Error(`--only takes numbers or names from the list, like --only 1,3 or --only ${fix.CHANGE_IDS.join(',')} (got "${v}").`);
  }
  return new Set(parts.map((x) => (/^\d+$/.test(x) ? Number(x) : x)));
}

/** The user left a question with Ctrl-C or Ctrl-D. Changes are only made after the last one. */
class Stopped extends Error {}

async function ask(rl: readline.Interface | undefined, q: string): Promise<boolean> {
  if (!rl) return true;
  let a: string;
  try {
    a = (await rl.question(`${q} [y/N] `)).trim().toLowerCase();
  } catch (e: any) {
    if (e?.name === 'AbortError') throw new Stopped(); // Ctrl-C or Ctrl-D
    throw e;
  }
  return a === 'y' || a === 'yes';
}

async function runFix(values: Record<string, any>): Promise<number> {
  const home = fix.claudeHome();
  const before = fix.readFiles(home);
  const only = values.only === undefined ? undefined : parseOnly(values.only);
  if (only && values.uninstall) throw new Error('--only picks changes to apply; fix --uninstall removes everything token-doctor added.');
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY) && !values.yes && !values['dry-run'] && !only;
  if (!interactive && !values.yes && !values['dry-run'] && !only) {
    throw new Error('fix changes your Claude Code settings: run it in a terminal to choose changes, or pass --yes (or --dry-run to preview).');
  }
  const rl = interactive ? readline.createInterface({ input: process.stdin, output: process.stdout }) : undefined;
  try {
    if (values.uninstall) {
      const after = fix.uninstall(before);
      const same = JSON.stringify(after) === JSON.stringify(before);
      // The hook's memory of reported gaps; kept while the plugin still runs the hook.
      const state = defaultStateFile();
      const dropState = !fix.pluginEnabled(before.settings) && fs.existsSync(state);
      if (same && !dropState) {
        process.stdout.write('Nothing to remove: token-doctor has not changed your Claude Code setup.\n');
        return 0;
      }
      const parts = same ? [] : ['the token-doctor hook, the output limits it set (if still unchanged) and its CLAUDE.md block'];
      if (dropState) parts.push(`the hook's memory of past warnings (${state})`);
      process.stdout.write(`This removes ${parts.join(', and ')}, in ${home}.\n`);
      if (values['dry-run'] || !(await ask(rl, 'Remove them?'))) return 0;
      const backups = same ? [] : fix.writeFiles(home, before, after);
      if (dropState) {
        fs.rmSync(state, { force: true });
        try { fs.rmdirSync(path.dirname(state)); } catch { /* not empty, or already gone */ }
      }
      process.stdout.write(`Removed.${backups.length ? ` Backups: ${backups.join(', ')}` : ''}\n`);
      return 0;
    }

    const opt = readOptions(values, '30d');
    process.stdout.write(`Looking at your Claude Code use in the ${sinceLabelOf(opt.since)}…\n`);
    const a = windowOf(await collect({ ...opt, agents: ['claude'] }), opt.sinceMs);
    const cmd = fix.hookCommand(VERSION);
    // Once installed in blocking mode, a later fix keeps it blocking.
    const block = values.block || fix.hookBlocks(before.settings);
    const changes = fix.plan(a, before, cmd, block, values.plugin);
    if (values.plugin || fix.pluginEnabled(before.settings)) {
      process.stdout.write('The token-doctor plugin is enabled and already warns before an expired cache, so fix adds no hook.\n');
    }
    if (before.settings.disableAllHooks === true) {
      process.stdout.write('Note: "disableAllHooks" is on in your settings, so Claude Code runs no hooks, the token-doctor one included.\n');
    }
    if (!changes.length) {
      process.stdout.write('Nothing to fix: your setup already has everything token-doctor would add.\n');
      return 0;
    }
    const chosen: fix.Change[] = [];
    for (const [i, c] of changes.entries()) {
      // With --only, list just the changes being applied (a dry run still lists them all).
      if (only && !values['dry-run'] && !only.has(i + 1) && !only.has(c.id)) continue;
      const where = path.join(home, c.file === 'settings' ? 'settings.json' : 'CLAUDE.md');
      process.stdout.write(`\n${i + 1}. ${c.title}\n   ${c.why}\n   ${c.id === 'hook_remove' ? 'Removes from' : 'Adds to'} ${where}:\n${c.preview.replace(/^/gm, '     ')}\n`);
      if (c.id === 'hook' && cmd.startsWith('npx')) process.stdout.write('   Tip: npm install -g token-doctor makes the hook start faster.\n');
      if (only) {
        if (!values['dry-run']) chosen.push(c);
      } else if (!values['dry-run'] && (await ask(rl, '   Apply this?'))) chosen.push(c);
    }
    const missing = only ? [...only].filter((n) => (typeof n === 'number' ? n > changes.length : !changes.some((c) => c.id === n))) : [];
    if (missing.length) throw new Error(`There is no change ${missing.join(', ')} in the list. Run ${fix.self()} fix --dry-run to see it.`);
    if (values['dry-run']) {
      process.stdout.write('\nDry run: nothing was changed.\n');
      process.stdout.write(`To apply some: ${fix.self()} fix --only <numbers or names> (names: ${changes.map((c, i) => `${i + 1} ${c.id}`).join(', ')}).\n`);
      return 0;
    }
    if (!chosen.length) {
      process.stdout.write('\nNothing changed.\n');
      return 0;
    }
    const after = fix.apply(chosen, before, cmd, block, a);
    const backups = fix.writeFiles(home, before, after);
    process.stdout.write(`\nApplied ${chosen.length} change${chosen.length === 1 ? '' : 's'}.${backups.length ? ` Backups: ${backups.join(', ')}` : ''}\n`);
    process.stdout.write(`New Claude Code sessions pick them up. Undo with: ${fix.self()} fix --uninstall\n`);
    return 0;
  } finally {
    rl?.close();
  }
}

async function runCheck(values: Record<string, any>): Promise<number> {
  const limits: Limits = {};
  if (values['max-spend'] !== undefined) limits.maxSpendUsd = parseUsd(values['max-spend'], '--max-spend');
  if (values['max-waste'] !== undefined) Object.assign(limits, parseWasteLimit(values['max-waste']));
  if (!Object.keys(limits).length) throw new Error('check needs at least one limit: --max-spend or --max-waste.');
  if (!['text', 'github', 'json'].includes(values.format)) throw new Error('--format must be text, github or json.');
  const opt = readOptions(values, '7d');
  const a = windowOf(await collect(opt), opt.sinceMs);
  const results = check(a, limits);
  const label = `in the ${sinceLabelOf(opt.since)}`;
  if (values.format === 'json') process.stdout.write(JSON.stringify({ ok: results.every((r) => r.ok), results }, null, 2) + '\n');
  else if (values.format === 'github') {
    const g = renderGithub(results, label);
    process.stdout.write(g.annotations);
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, g.summary);
  } else process.stdout.write(renderText(results, label));
  return results.every((r) => r.ok) ? 0 : 1;
}

async function main(): Promise<number> {
  // "help" and "version" as words, which people try first.
  const asked = process.argv[2];
  const argv = asked === 'help' || asked === 'version' ? [`--${asked}`] : process.argv.slice(2);
  const first = argv[0];
  const named = first !== undefined && Object.hasOwn(COMMANDS, first);
  if (first && !first.startsWith('-') && !named) throw new Error(`Unknown command "${first}". Run ${fix.self()} --help.`);
  const cmd: Command = named ? (first as Command) : 'report';
  const { values } = parseArgs({ args: named ? argv.slice(1) : argv, options: COMMANDS[cmd] as any, strict: true, allowPositionals: false });
  const v = values as Record<string, any>;
  if (v.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (cmd === 'hook') {
    return runHookCommand({
      block: v.block,
      plugin: v.plugin,
      minTokens: nonNegative(v['min-tokens'], 50_000),
      minUsd: nonNegative(v['min-usd'], 0.5),
    });
  }
  if (cmd === 'limit') return runLimit(v);
  if (cmd === 'fix') return runFix(v);
  if (cmd === 'check') return runCheck(v);
  return report(v);
}

// Set the exit code instead of calling process.exit, which can cut off output still
// being written to a slow pipe. Errors exit 2, so check's "over budget" (1) stays distinct.
main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    // A hook that exits 2 makes Claude Code block the user's prompt: the hook stays silent instead.
    if (process.argv[2] === 'hook') {
      process.exitCode = 0;
      return;
    }
    if (err instanceof Stopped) {
      process.stdout.write('\nStopped: nothing was changed.\n');
      process.exitCode = 130;
      return;
    }
    process.stderr.write(`token-doctor: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 2;
  },
);
