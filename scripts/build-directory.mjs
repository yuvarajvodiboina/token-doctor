// Builds the edition for Anthropic's plugin directory: the files in directory/, the license, and
// the compiled modules that src/plugin.ts imports. The directory installs plugins straight from
// a git branch, so the compiled code has to be committed there (branch: claude-directory).
// Usage: node scripts/build-directory.mjs <new or empty folder>
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = path.join(import.meta.dirname, '..');
if (!process.argv[2]) throw new Error('Usage: node scripts/build-directory.mjs <new or empty folder>');
const out = path.resolve(process.argv[2]);
fs.mkdirSync(out, { recursive: true });
if (fs.readdirSync(out).some((f) => f !== '.git')) throw new Error(`${out} is not empty`);

const { version } = JSON.parse(fs.readFileSync(path.join(root, 'directory/.claude-plugin/plugin.json'), 'utf8'));
for (const f of ['.claude-plugin/plugin.json', 'hooks/hooks.json', 'skills/report/SKILL.md', 'skills/open/SKILL.md', 'skills/limit/SKILL.md', 'README.md']) {
  fs.mkdirSync(path.dirname(path.join(out, f)), { recursive: true });
  fs.copyFileSync(path.join(root, 'directory', f), path.join(out, f));
}
fs.copyFileSync(path.join(root, 'LICENSE'), path.join(out, 'LICENSE'));
// Tells Node that dist holds ES modules, and the report its version. No dependencies, no scripts.
fs.writeFileSync(path.join(out, 'package.json'), JSON.stringify({ name: 'token-doctor-plugin', version, private: true, license: 'MIT', type: 'module' }, null, 2) + '\n');
execFileSync(process.execPath, [path.join(root, 'node_modules/typescript/bin/tsc'), '-p', path.join(root, 'tsconfig.directory.json'), '--outDir', path.join(out, 'dist')], { stdio: 'inherit' });
console.log(`Built token-doctor ${version} for the plugin directory in ${out}`);
