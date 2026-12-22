import fs from 'node:fs';
import path from 'node:path';
import { defaultStateFile, runHook } from "./hook.js";
import { claudeHome, hasHook } from "./settings.js";
/** The hook must never get in the way: any problem means staying silent. */
export async function runHookCommand(opt) {
    try {
        const chunks = [];
        for await (const c of process.stdin)
            chunks.push(c);
        const input = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        // Run by the plugin: when `fix` also installed the hook in settings, that one speaks, not both.
        if (opt.plugin) {
            try {
                if (hasHook(JSON.parse(fs.readFileSync(path.join(claudeHome(), 'settings.json'), 'utf8'))))
                    return 0;
            }
            catch {
                // no readable settings: no other hook
            }
        }
        const out = runHook(input, {
            block: opt.block,
            minTokens: opt.minTokens,
            minUsd: opt.minUsd,
            now: Date.now(),
            stateFile: defaultStateFile(),
        });
        if (out)
            process.stdout.write(JSON.stringify(out) + '\n');
    }
    catch {
        // stay silent
    }
    return 0;
}
