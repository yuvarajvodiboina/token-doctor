#!/usr/bin/env node
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { analyze } from './analyze.ts';
import { color, plain, render, toJson } from './report.ts';
import { parseSince } from './since.ts';

// Same relative path from src/ and dist/.
const VERSION: string = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

// A closed pipe (token-doctor | head) is not an error.
process.stdout.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EPIPE') process.exit(0);
  throw err;
});

const HELP = `token-doctor: find out why your AI coding agent burns tokens, and what to change.

Usage: token-doctor [options]

Options:
  --since <when>        7d, 24h, 90d or a date like 2026-12-01 (default 30d)
  --project <text>      only sessions whose project path contains <text>
  --top <n>             how many waste items to show (default 5)
  --details             show the biggest examples for each item
  --json                print machine-readable JSON
  --min-output <n>      token size at which a tool result counts as large (default 2000)
  --dir <path>          Claude Code projects folder (default ~/.claude/projects)
  -h, --help            show this help
  -v, --version         show the version

Everything runs locally; nothing is sent anywhere.
`;

function defaultDir(): string {
  const base = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  return path.join(base, 'projects');
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      since: { type: 'string', default: '30d' },
      project: { type: 'string' },
      top: { type: 'string', default: '5' },
      details: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      'min-output': { type: 'string', default: '2000' },
      dir: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
      version: { type: 'boolean', short: 'v', default: false },
    },
    strict: true,
  });
  if (values.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (values.version) {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  const dir = values.dir ?? defaultDir();
  if (!fs.existsSync(dir)) {
    process.stderr.write(`No Claude Code logs found at ${dir}. Use --dir to point at them.\n`);
    return 1;
  }
  const top = Number(values.top);
  const minOutput = Number(values['min-output']);
  if (!Number.isInteger(top) || top < 1) throw new Error('--top must be a whole number of 1 or more.');
  if (!Number.isFinite(minOutput) || minOutput < 1) throw new Error('--min-output must be a positive number.');

  const sinceMs = parseSince(values.since!);
  const tty = process.stderr.isTTY;
  const analysis = await analyze({
    dir,
    sinceMs,
    project: values.project,
    minOutputTokens: minOutput,
    onProgress: tty
      ? (done, total) => {
          if (done === total || done % 10 === 0) process.stderr.write(`\rReading logs… ${done}/${total}`);
          if (done === total) process.stderr.write('\r\x1b[K');
        }
      : undefined,
  });

  if (values.json) {
    process.stdout.write(toJson(analysis) + '\n');
    return 0;
  }
  const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
  process.stdout.write(
    render(analysis, {
      top,
      details: values.details!,
      sinceLabel: /^\d+[hdw]$/.test(values.since!) ? `in the last ${values.since}` : `since ${values.since}`,
      style: useColor ? color : plain,
    }),
  );
  return 0;
}

// Set the exit code instead of calling process.exit, which can cut off output still
// being written to a slow pipe.
main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    process.stderr.write(`token-doctor: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  },
);
