/**
 * Golden test: fixed logs for all three agents (test/fixtures/golden, made by golden-make.ts) are
 * analysed and every output is compared with the expected files in test/golden/. Any change to a
 * price, a formula, a threshold or the wording shows up here as a diff.
 * After an intended change, regenerate with: UPDATE_GOLDEN=1 npm test
 */
process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { collect, windowOf } from '../src/analyze.ts';
import { check, renderGithub, renderText } from '../src/check.ts';
import { compare } from '../src/compare.ts';
import { runHook } from '../src/hook.ts';
import { renderHtml } from '../src/html.ts';
import { redact } from '../src/redact.ts';
import { plain, render, toJson } from '../src/report.ts';
import { tempDir } from './helpers.ts';

const fx = path.join(import.meta.dirname, 'fixtures', 'golden');
const out = path.join(import.meta.dirname, 'golden');
const day = (d: number) => Date.UTC(2026, 11, d);

function golden(name: string, actual: string): void {
  const file = path.join(out, name);
  if (process.env.UPDATE_GOLDEN) {
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(file, actual);
    return;
  }
  assert.ok(fs.existsSync(file), `missing ${name}: run UPDATE_GOLDEN=1 npm test`);
  // A checkout with core.autocrlf may have written the expected files with CRLF.
  assert.equal(actual, fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n'), `${name} differs from the expected output`);
}

const col = await collect({
  dirs: { claude: path.join(fx, 'claude', 'projects'), codex: path.join(fx, 'codex'), gemini: path.join(fx, 'gemini') },
  sinceMs: day(1),
  minOutputTokens: 2000,
});
const week = windowOf(col, day(1), day(8));

test('golden: JSON report', () => golden('report.json', toJson(week) + '\n'));

test('golden: text report with details', () => golden('report.txt', render(week, { top: 10, details: true, sinceLabel: 'from Dec 1 to Dec 7', style: plain, searched: 'Claude Code, Codex or Gemini CLI' })));

test('golden: comparison of Dec 4-7 with Dec 1-3', () => {
  const cur = windowOf(col, day(4), day(8));
  const c = compare(cur, windowOf(col, day(1), day(4)));
  golden('compare.json', toJson(cur, c) + '\n');
  golden('compare.txt', render(cur, { top: 10, details: false, sinceLabel: 'from Dec 4', style: plain, comparison: c, previousLabel: 'Dec 1-3' }));
});

test('golden: HTML report, plain and redacted', () => {
  golden('report.html', renderHtml(week, { version: 'golden', command: 'npx token-doctor --open', sinceLabel: 'Dec 1-7', top: 10 }));
  golden('report-redacted.html', renderHtml(redact(week), { version: 'golden', command: 'npx token-doctor --open', sinceLabel: 'Dec 1-7', top: 10 }));
  golden('report-redacted.json', toJson(redact(week)) + '\n');
});

test('golden: subscription mode, text with comparison and HTML', () => {
  const units = { plan: 'subscription' as const, totalUsd: 0 };
  const cur = windowOf(col, day(4), day(8));
  const c = compare(cur, windowOf(col, day(1), day(4)));
  golden('subscription.txt', render(cur, { top: 10, details: true, sinceLabel: 'from Dec 4', style: plain, comparison: c, previousLabel: 'Dec 1-3', units, planDetected: true }));
  golden('subscription.html', renderHtml(cur, { version: 'golden', command: 'npx token-doctor --open', sinceLabel: 'Dec 4-7', top: 10, comparison: c, units }));
});

test('golden: CI check', () => {
  const r = check(week, { maxSpendUsd: 1, maxWasteShare: 0.1, maxWasteUsd: 100 });
  const g = renderGithub(r, 'Dec 1-7');
  golden('check.txt', renderText(r, 'Dec 1-7') + '\n---\n' + g.annotations + '\n---\n' + g.summary + '\n');
});

test('golden: hook messages after a break', () => {
  const transcript = path.join(fx, 'claude', 'projects', '-work-shop', 'sess-a.jsonl');
  const run = (event: string, block: boolean, now: number) =>
    JSON.stringify(runHook({ hook_event_name: event, source: 'resume', prompt: 'next', session_id: 'sess-a', transcript_path: transcript }, { block, minTokens: 0, minUsd: 0, now, stateFile: path.join(tempDir(), 's.json') }) ?? null);
  const later = Date.UTC(2026, 11, 3, 10, 0);
  golden('hook.txt', [run('UserPromptSubmit', false, later), run('UserPromptSubmit', true, later), run('SessionStart', false, later), run('UserPromptSubmit', false, Date.UTC(2026, 11, 3, 8, 30))].join('\n') + '\n');
});

test('golden: the fixtures cover every finding kind and every agent', () => {
  assert.deepEqual([...new Set(week.groups.map((g) => g.kind))].sort(), ['cache_rebuild', 'idle_expiry', 'large_output', 'repeated_read']);
  assert.deepEqual(Object.keys(week.summary.agents).sort(), ['claude', 'codex', 'gemini']);
});
