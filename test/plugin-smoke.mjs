// Runs the packed Claude Code plugin the way Claude Code does: each hook from hooks/hooks.json
// (exec form, ${CLAUDE_PLUGIN_ROOT} filled in, the event JSON on stdin, no shell) and each
// command's injected line. Plain JavaScript, so it also runs on Node versions older than the
// one the package asks for.
// Usage: node test/plugin-smoke.mjs <unpacked package root, or a scripts/build-directory.mjs folder>
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const root = path.resolve(process.argv[2] ?? '.');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'td-smoke-'));
const home = path.join(tmp, 'home');
const logs = path.join(home, 'projects');
// The edition for Anthropic's directory has its own entry point, which takes no log folders.
const directory = fs.existsSync(path.join(root, 'dist', 'plugin.js')) && !fs.existsSync(path.join(root, 'dist', 'cli.js'));
fs.mkdirSync(path.join(logs, 'proj'), { recursive: true });

// A session whose last turn was two hours ago, with a 400k-token cached context.
const ts = new Date(Date.now() - 2 * 3600_000).toISOString();
const line = {
  sessionId: 'smoke', cwd: '/w', timestamp: ts, version: '2.1.300', type: 'assistant', requestId: 'r1',
  message: {
    id: 'm1', model: 'claude-opus-5-5', role: 'assistant', content: [{ type: 'text', text: 'ok' }],
    usage: { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 400_000, cache_creation: { ephemeral_5m_input_tokens: 400_000, ephemeral_1h_input_tokens: 0 }, output_tokens: 10 },
  },
};
const transcript = path.join(logs, 'proj', 'smoke.jsonl');
fs.writeFileSync(transcript, JSON.stringify(line) + '\n');

// Another session, stopped by the 5-hour limit an hour later.
fs.writeFileSync(path.join(logs, 'proj', 'limit.jsonl'), JSON.stringify({
  sessionId: 'limit', cwd: '/w', timestamp: new Date(Date.now() - 3600_000).toISOString(), type: 'assistant', isApiErrorMessage: true, error: 'rate_limit',
  quotaLimits: { rateLimitType: 'five_hour', resetsAt: Math.round(Date.now() / 1000) + 2 * 3600 }, message: { id: 'l1', model: '<synthetic>', content: [] },
}) + '\n');

const env = { ...process.env, CLAUDE_CONFIG_DIR: home, CLAUDE_PLUGIN_ROOT: root };
const fill = (s) => s.replaceAll('${CLAUDE_PLUGIN_ROOT}', root);

// Hooks: spawned directly, as Claude Code does for the exec form.
const hooks = JSON.parse(fs.readFileSync(path.join(root, 'hooks', 'hooks.json'), 'utf8')).hooks;
const events = {
  SessionStart: { hook_event_name: 'SessionStart', source: 'resume', session_id: 'a', transcript_path: transcript },
  UserPromptSubmit: { hook_event_name: 'UserPromptSubmit', prompt: 'hi', session_id: 'b', transcript_path: transcript },
};
for (const [event, groups] of Object.entries(hooks)) {
  const h = groups[0].hooks[0];
  assert.ok(Array.isArray(h.args), `${event}: exec form, so no shell (PowerShell on Windows) is involved`);
  const r = spawnSync(h.command, h.args.map(fill), { input: JSON.stringify(events[event]), encoding: 'utf8', env, timeout: h.timeout * 1000 });
  assert.equal(r.error, undefined, `${event}: ${r.error}`);
  assert.equal(r.status, 0, `${event} exit ${r.status}: ${r.stderr}`);
  const out = JSON.parse(r.stdout);
  assert.match(out.systemMessage, /^Token Doctor: this session's prompt cache/, event);
  console.log(`ok hook ${event}: ${out.systemMessage.slice(0, 70)}…`);
}

// With the hook also in settings (from `fix`), the plugin's copy stays quiet.
fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'npx -y token-doctor@0.3.0 hook' }] }] } }));
{
  const h = hooks.UserPromptSubmit[0].hooks[0];
  const r = spawnSync(h.command, h.args.map(fill), { input: JSON.stringify({ ...events.UserPromptSubmit, session_id: 'c' }), encoding: 'utf8', env });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '', 'defers to the settings hook');
  console.log('ok hook defers to a settings hook');
}
fs.rmSync(path.join(home, 'settings.json'));

// Commands: the line each one injects, with the skill folder filled in.
for (const name of fs.readdirSync(path.join(root, 'skills'))) {
  const skillDir = path.join(root, 'skills', name);
  const text = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8');
  const cmd = text.match(/^!`node "(\$\{CLAUDE_(?:SKILL_DIR|PLUGIN_ROOT)\}\/[^"]+)" (.*)`$/m);
  assert.ok(cmd, `${name}: injected command`);
  const script = path.normalize(fill(cmd[1]).replace('${CLAUDE_SKILL_DIR}', skillDir));
  let args = cmd[2].replace(' $ARGUMENTS', '').split(' ');
  if (!directory) {
    if (name === 'open') args = args.filter((a) => a !== '--open').concat('--html'); // no browser in CI
    args.push('--dir', logs);
    if (name !== 'limit') args.push('--codex-dir', path.join(tmp, 'none'), '--gemini-dir', path.join(tmp, 'none'));
  }
  const r = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { ...env, TMPDIR: tmp, TEMP: tmp, TMP: tmp, ...(directory ? { PATH: '', Path: '' } : {}) } }); // no PATH, no browser
  assert.equal(r.status, 0, `${name} exit ${r.status}: ${r.stderr}`);
  assert.ok(r.stdout.length > 0, name);
  if (name === 'limit') assert.match(r.stdout, /what used up your 5-hour limit[\s\S]*100%  w /);
  console.log(`ok command ${name}: ${r.stdout.split('\n')[0].slice(0, 70)}`);
}
const page = directory ? path.join(home, 'token-doctor', 'report.html') : path.join(tmp, 'token-doctor-report.html');
assert.match(fs.readFileSync(page, 'utf8'), /<html/, 'open writes its report');
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`plugin smoke test passed on ${process.platform}, Node ${process.version}`);
