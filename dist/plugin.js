// Entry point of the edition in Anthropic's plugin directory (see directory/README.md): the
// report, the same report in the browser, and the expired-cache warning. It reads Claude Code's
// own logs only, never changes settings or instructions, and makes no network requests.
// Built by scripts/build-directory.mjs, which ships only the modules imported from here.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { compare } from "./compare.js";
import { collectFrom, windowOf } from "./core.js";
import { runHookCommand } from "./hook-command.js";
import { renderHtml } from "./html.js";
import { openFile } from "./open.js";
import { findLogFiles, parseFile } from "./parse.js";
import { redact } from "./redact.js";
import { plain, render } from "./report.js";
import { claudeHome } from "./settings.js";
import { parseSince } from "./since.js";
import { PLANS, claudePlan } from "./units.js";
const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const TOP = 5;
const OPTIONS = {
    since: { type: 'string', default: '30d' },
    project: { type: 'string' },
    plan: { type: 'string', default: 'auto' },
    redact: { type: 'boolean', default: false },
};
async function report(args, inBrowser) {
    const { values } = parseArgs({ args, options: OPTIONS, strict: true, allowPositionals: false });
    const planArg = values.plan.trim().toLowerCase();
    if (planArg !== 'auto' && !PLANS.includes(planArg))
        throw new Error(`--plan must be auto, subscription or api, not "${values.plan}".`);
    const since = values.since.trim();
    const sinceMs = parseSince(since);
    const span = Date.now() - sinceMs;
    const fromMs = sinceMs - span; // the period before, to compare with
    const files = findLogFiles(path.join(claudeHome(), 'projects')).filter((f) => {
        try {
            return fs.statSync(f).mtimeMs >= fromMs;
        }
        catch {
            return false; // removed since it was listed
        }
    });
    const col = await collectFrom(files, parseFile, { sinceMs: fromMs, minOutputTokens: 2000, project: values.project });
    let a = windowOf(col, sinceMs);
    let prev = windowOf(col, fromMs, sinceMs);
    if (values.redact) {
        a = redact(a);
        prev = redact(prev);
    }
    const comparison = compare(a, prev);
    const plan = planArg === 'auto' ? (claudePlan() ?? 'api') : planArg;
    const units = { plan, totalUsd: a.summary.costUsd };
    const relative = /^\d+\s*[hdw]$/.test(since);
    const sinceLabel = relative ? `last ${since}` : `period since ${since}`;
    if (inBrowser) {
        const out = path.join(claudeHome(), 'token-doctor', 'report.html');
        fs.mkdirSync(path.dirname(out), { recursive: true });
        // Holds project and command names, so only this user may read it.
        fs.writeFileSync(out, renderHtml(a, { version: VERSION, sinceLabel, comparison, top: TOP, units, command: '/token-doctor:open' }), { mode: 0o600 });
        process.stdout.write(`Report written to ${out}${values.redact ? ' (project, file and command names hidden)' : ''}\n`);
        openFile(out);
        return;
    }
    process.stdout.write(render(a, {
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
    }));
}
const [command, ...rest] = process.argv.slice(2);
if (command === 'hook') {
    await runHookCommand({ block: false, plugin: true, minTokens: 50_000, minUsd: 0.5 });
}
else {
    try {
        if (command !== 'report' && command !== 'open')
            throw new Error(`Unknown command "${command ?? ''}": use report, open or hook.`);
        await report(rest, command === 'open');
    }
    catch (err) {
        process.stderr.write(`token-doctor: ${err instanceof Error ? err.message : String(err)}\n`);
        process.exitCode = 2;
    }
}
