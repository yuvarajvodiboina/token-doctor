import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Analysis } from './analyze.ts';

/** Claude Code's config folder: CLAUDE_CONFIG_DIR or ~/.claude. */
export const claudeHome = (env = process.env): string => env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');

const MARK_START = '<!-- token-doctor:start -->';
const MARK_END = '<!-- token-doctor:end -->';
/** Output limits `fix` may set; removed by --uninstall only while they still hold these values. */
export const LIMITS = { BASH_MAX_OUTPUT_LENGTH: '15000', MAX_MCP_OUTPUT_TOKENS: '10000' } as const;

export const CHANGE_IDS = ['hook', 'hook_remove', 'bash_limit', 'mcp_limit', 'claude_md'] as const;
export type ChangeId = (typeof CHANGE_IDS)[number];

export interface Change {
  id: ChangeId;
  title: string;
  why: string;
  /** What will be written, for the preview. */
  preview: string;
  file: 'settings' | 'claude_md';
}

export interface Files {
  settings: Record<string, any>;
  claudeMd: string;
}

export const isOurHook = (h: any): boolean => typeof h?.command === 'string' && /(^|[\s/\\])token-doctor(\.cmd)?(@[\w.-]+)?\s+hook(\s|$)/.test(h.command);

/** The id of the token-doctor Claude Code plugin, as it appears in `enabledPlugins`. */
export const PLUGIN_ID = 'token-doctor@token-doctor';

/** Whether the token-doctor plugin is enabled: it brings its own hook, so fix must not add another. */
export const pluginEnabled = (settings: Record<string, any>): boolean =>
  !!settings.enabledPlugins && typeof settings.enabledPlugins === 'object' && settings.enabledPlugins[PLUGIN_ID] === true;

export function hasHook(settings: Record<string, any>): boolean {
  const hooks = settings.hooks;
  if (!hooks || typeof hooks !== 'object') return false;
  return Object.values(hooks).some((groups) => Array.isArray(groups) && groups.some((g: any) => Array.isArray(g?.hooks) && g.hooks.some(isOurHook)));
}

/** The token-doctor hook commands in the settings, as "Event command" lines, sorted. */
function ourHooks(settings: Record<string, any>): string[] {
  const out: string[] = [];
  const hooks = settings.hooks;
  if (!hooks || typeof hooks !== 'object') return out;
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    for (const g of groups) if (Array.isArray(g?.hooks)) for (const h of g.hooks) if (isOurHook(h)) out.push(`${event} ${h.command}`);
  }
  return out.sort();
}

/** Whether the installed hook runs in blocking mode, so a later `fix` keeps that choice. */
export function hookBlocks(settings: Record<string, any>): boolean {
  return ourHooks(settings).some((l) => /\s--block\b/.test(l));
}

/** Large-output waste split into shell commands and MCP tools, from the labels the detector uses. */
export function outputWaste(a: Analysis): { shell: number; mcp: number } {
  let shell = 0;
  let mcp = 0;
  for (const g of a.groups) {
    if (g.kind !== 'large_output') continue;
    for (const f of g.findings) {
      if (f.group.startsWith('mcp__')) mcp += f.costUsd;
      // Built-in tools are single capitalised words (WebFetch, Task); everything else is a command.
      else if (!/^[A-Z][A-Za-z]+$/.test(f.group) && f.group !== 'unknown tool') shell += f.costUsd;
    }
  }
  return { shell, mcp };
}

/** Instructions for the agent, picked from the kinds of waste found. */
export function tipsFor(a: Analysis): string[] {
  const cost = (kind: string): number => a.groups.filter((g) => g.kind === kind).reduce((s, g) => s + g.costUsd, 0);
  const tips: string[] = [];
  if (cost('large_output') >= 0.5) {
    tips.push('Keep command output short: pipe long output through `tail -n 50`, `head` or `grep`, use quiet flags (`-q`, `--silent`), and write big logs to a file and search it instead of printing them.');
    const shots = a.groups.some((g) => g.kind === 'large_output' && g.findings.some((f) => /screenshot|browser|computer|simctl/i.test(f.group + f.detail)));
    if (shots) tips.push('Take screenshots only when you need to see the screen; prefer reading page text or the accessibility tree, and use small screenshots.');
  }
  if (cost('repeated_read') >= 0.5) tips.push("Don't read a file again if it hasn't changed since you last read it in this session; read large files in ranges.");
  if (cost('cache_rebuild') >= 0.5) tips.push('Suggest connecting MCP servers, changing the model or editing these instructions between tasks rather than in the middle of one: each change makes the next request re-send the whole conversation.');
  return tips;
}

export function claudeMdBlock(tips: string[]): string {
  return [MARK_START, '## Token hygiene (added by token-doctor)', '', ...tips.map((t) => `- ${t}`), MARK_END].join('\n');
}

/** CLAUDE.md with our block added or replaced; the rest of the file is untouched. */
export function withBlock(md: string, block: string): string {
  const s = md.indexOf(MARK_START);
  const e = md.indexOf(MARK_END);
  if (s >= 0 && e > s) return md.slice(0, s) + block + md.slice(e + MARK_END.length);
  return (md.trimEnd() ? md.trimEnd() + '\n\n' : '') + block + '\n';
}

export function withoutBlock(md: string): string {
  const s = md.indexOf(MARK_START);
  const e = md.indexOf(MARK_END);
  if (s < 0 || e < s) return md;
  return (md.slice(0, s).trimEnd() + '\n' + md.slice(e + MARK_END.length).trimStart()).replace(/^\n+/, '');
}

/** The handlers `fix` installs: a warning on resume, and a check before each typed prompt. */
export function hookEntries(command: string, block: boolean): Record<string, any[]> {
  const handler = (extra = ''): any => ({ type: 'command', command: command + extra, timeout: 10 });
  return {
    // Both get --block: in blocking mode the resume handler stays quiet and leaves the warning to the prompt.
    SessionStart: [{ matcher: 'resume|fork', hooks: [handler(block ? ' --block' : '')] }],
    UserPromptSubmit: [{ hooks: [handler(block ? ' --block' : '')] }],
  };
}

export function addHooks(settings: Record<string, any>, command: string, block: boolean): Record<string, any> {
  const out = structuredClone(settings);
  out.hooks = out.hooks && typeof out.hooks === 'object' ? out.hooks : {};
  for (const [event, groups] of Object.entries(hookEntries(command, block))) {
    out.hooks[event] = [...(Array.isArray(out.hooks[event]) ? out.hooks[event] : []), ...groups];
  }
  return out;
}

export function removeHooks(settings: Record<string, any>): Record<string, any> {
  const out = structuredClone(settings);
  if (!out.hooks || typeof out.hooks !== 'object') return out;
  for (const event of Object.keys(out.hooks)) {
    const groups = out.hooks[event];
    if (!Array.isArray(groups)) continue;
    const kept = groups
      .map((g: any) => (Array.isArray(g?.hooks) ? { ...g, hooks: g.hooks.filter((h: any) => !isOurHook(h)) } : g))
      .filter((g: any) => !Array.isArray(g?.hooks) || g.hooks.length > 0);
    if (kept.length) out.hooks[event] = kept;
    else delete out.hooks[event];
  }
  if (!Object.keys(out.hooks).length) delete out.hooks;
  return out;
}

/** What `fix` would change, given the analysis and the current files. */
/** `plugin`: run from the plugin, which has its own hook even where settings don't list it as enabled. */
export function plan(a: Analysis, files: Files, hookCommand: string, block: boolean, plugin = false): Change[] {
  const changes: Change[] = [];
  const env = files.settings.env && typeof files.settings.env === 'object' ? files.settings.env : {};
  const want = ourHooks({ hooks: hookEntries(hookCommand, block) });
  const have = ourHooks(files.settings);
  if (plugin || pluginEnabled(files.settings)) {
    // The plugin brings its own hook, which stays quiet while one is in settings: offer to remove that one.
    if (have.length) {
      changes.push({
        id: 'hook_remove',
        file: 'settings',
        title: 'Remove the token-doctor hook from your settings: the plugin has its own',
        why: `While this hook (${[...new Set(have.map((l) => l.slice(l.indexOf(' ') + 1)))].join(', ')}) is installed, the plugin's hook stays quiet and this one warns instead, at its own version.`,
        preview: JSON.stringify({ hooks: Object.fromEntries(Object.entries(files.settings.hooks).filter(([, g]) => Array.isArray(g) && g.some((x: any) => Array.isArray(x?.hooks) && x.hooks.some(isOurHook)))) }, null, 2),
      });
    }
  } else if (have.length && have.join('\n') !== want.join('\n')) {
    changes.push({
      id: 'hook',
      file: 'settings',
      title: 'Update the token-doctor hook',
      why: `The installed hook (${[...new Set(have.map((l) => l.slice(l.indexOf(' ') + 1)))].join(', ')}) differs from this version's.`,
      preview: JSON.stringify({ hooks: hookEntries(hookCommand, block) }, null, 2),
    });
  } else if (!have.length) {
    changes.push({
      id: 'hook',
      file: 'settings',
      title: block ? 'Stop a message once when the cache has expired' : 'Warn when a message will re-send an expired cache',
      why: 'Idle cache expiry is usually the biggest waste. The hook speaks up when you resume a session or type after a long break, with the tokens and cost involved.',
      preview: JSON.stringify({ hooks: hookEntries(hookCommand, block) }, null, 2),
    });
  }
  const w = outputWaste(a);
  if (w.shell >= 1 && !env.BASH_MAX_OUTPUT_LENGTH && files.settings.bashOutputMaxChars == null) {
    changes.push({
      id: 'bash_limit',
      file: 'settings',
      title: 'Cap shell output at 15,000 characters (default 30,000)',
      why: `Large command output cost about $${w.shell.toFixed(2)} in this period. Longer output is cut in the middle, so the start and the end stay visible.`,
      preview: JSON.stringify({ env: { BASH_MAX_OUTPUT_LENGTH: LIMITS.BASH_MAX_OUTPUT_LENGTH } }, null, 2),
    });
  }
  if (w.mcp >= 1 && !env.MAX_MCP_OUTPUT_TOKENS) {
    changes.push({
      id: 'mcp_limit',
      file: 'settings',
      title: 'Cap MCP tool results at 10,000 tokens (default 25,000)',
      why: `Large MCP tool results cost about $${w.mcp.toFixed(2)} in this period. A tool that needs more can still save its result to a file.`,
      preview: JSON.stringify({ env: { MAX_MCP_OUTPUT_TOKENS: LIMITS.MAX_MCP_OUTPUT_TOKENS } }, null, 2),
    });
  }
  const tips = tipsFor(a);
  if (tips.length) {
    const block = claudeMdBlock(tips);
    if (!files.claudeMd.includes(block)) {
      changes.push({
        id: 'claude_md',
        file: 'claude_md',
        title: files.claudeMd.includes(MARK_START) ? 'Update the token-hygiene instructions in your CLAUDE.md' : 'Add token-hygiene instructions to your CLAUDE.md',
        why: 'Tells the agent to keep its own output small. The block sits between markers, so token-doctor can update or remove it without touching the rest.',
        preview: block,
      });
    }
  }
  return changes;
}

/** Apply the chosen changes to copies of the files. */
export function apply(changes: Change[], files: Files, hookCommand: string, block: boolean, a: Analysis): Files {
  let settings = structuredClone(files.settings);
  let claudeMd = files.claudeMd;
  for (const c of changes) {
    if (c.id === 'hook') settings = addHooks(removeHooks(settings), hookCommand, block);
    if (c.id === 'hook_remove') settings = removeHooks(settings);
    if (c.id === 'bash_limit') settings.env = { ...(settings.env ?? {}), BASH_MAX_OUTPUT_LENGTH: LIMITS.BASH_MAX_OUTPUT_LENGTH };
    if (c.id === 'mcp_limit') settings.env = { ...(settings.env ?? {}), MAX_MCP_OUTPUT_TOKENS: LIMITS.MAX_MCP_OUTPUT_TOKENS };
    if (c.id === 'claude_md') claudeMd = withBlock(claudeMd, claudeMdBlock(tipsFor(a)));
  }
  return { settings, claudeMd };
}

/** Undo everything `fix` adds, leaving values the user changed since alone. */
export function uninstall(files: Files): Files {
  const settings = removeHooks(files.settings);
  if (settings.env && typeof settings.env === 'object') {
    for (const [k, v] of Object.entries(LIMITS)) if (settings.env[k] === v) delete settings.env[k];
    if (!Object.keys(settings.env).length) delete settings.env;
  }
  return { settings, claudeMd: withoutBlock(files.claudeMd) };
}

export function readFiles(home: string): Files {
  const sp = path.join(home, 'settings.json');
  let settings: Record<string, any> = {};
  if (fs.existsSync(sp)) {
    const text = fs.readFileSync(sp, 'utf8');
    try {
      settings = text.trim() ? JSON.parse(text) : {};
    } catch {
      throw new Error(`${sp} is not valid JSON, so token-doctor won't edit it. Fix it, then run fix again.`);
    }
    const isObj = (v: unknown) => !!v && typeof v === 'object' && !Array.isArray(v);
    if (!isObj(settings)) throw new Error(`${sp} does not hold a JSON object; not editing it.`);
    // Never overwrite a value token-doctor would have to replace to add its own.
    if (settings.hooks !== undefined && !isObj(settings.hooks)) throw new Error(`"hooks" in ${sp} is not an object; not editing it.`);
    if (settings.env !== undefined && !isObj(settings.env)) throw new Error(`"env" in ${sp} is not an object; not editing it.`);
    for (const ev of ['SessionStart', 'UserPromptSubmit']) {
      if (settings.hooks?.[ev] !== undefined && !Array.isArray(settings.hooks[ev])) throw new Error(`"hooks.${ev}" in ${sp} is not a list; not editing it.`);
    }
  }
  const mp = path.join(home, 'CLAUDE.md');
  const claudeMd = fs.existsSync(mp) ? fs.readFileSync(mp, 'utf8') : '';
  return { settings, claudeMd };
}

/** Write a file atomically, keeping one timestamped backup of the previous version. */
function writeWithBackup(file: string, content: string, stamp: string): string | undefined {
  let backup: string | undefined;
  // Write through a symlink (dotfiles setups) to the file it points at, and keep its permissions.
  let target = file;
  let mode = 0o644;
  if (fs.existsSync(file)) {
    target = fs.realpathSync(file);
    if (fs.readFileSync(target, 'utf8') === content) return undefined;
    mode = fs.statSync(target).mode & 0o777;
    backup = `${file}.token-doctor-backup-${stamp}`;
    fs.copyFileSync(target, backup);
    fs.chmodSync(backup, mode);
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, { mode });
  fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, target);
  return backup;
}

/** Save the files that changed; returns the backups made. */
export function writeFiles(home: string, before: Files, after: Files): string[] {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backups: string[] = [];
  if (JSON.stringify(before.settings) !== JSON.stringify(after.settings)) {
    const b = writeWithBackup(path.join(home, 'settings.json'), JSON.stringify(after.settings, null, 2) + '\n', stamp);
    if (b) backups.push(b);
  }
  if (before.claudeMd !== after.claudeMd) {
    const md = path.join(home, 'CLAUDE.md');
    if (!after.claudeMd.trim() && fs.existsSync(md) && !fs.lstatSync(md).isSymbolicLink()) {
      // Nothing left but token-doctor's removed block: take away the file it made, keeping a backup.
      const backup = `${md}.token-doctor-backup-${stamp}`;
      fs.copyFileSync(md, backup);
      fs.rmSync(md);
      backups.push(backup);
    } else {
      const b = writeWithBackup(md, after.claudeMd, stamp);
      if (b) backups.push(b);
    }
  }
  return backups;
}

/** `token-doctor hook` if it is installed on PATH (fast), otherwise a pinned npx call. */
export function hookCommand(version: string, env = process.env): string {
  const exts = process.platform === 'win32' ? ['.cmd', '.exe', ''] : [''];
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    for (const ext of exts) {
      const p = path.join(dir, 'token-doctor' + ext);
      try {
        fs.accessSync(p, fs.constants.X_OK);
        return 'token-doctor hook';
      } catch {
        // not here
      }
    }
  }
  return `npx -y token-doctor@${version} hook`;
}
