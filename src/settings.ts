import os from 'node:os';
import path from 'node:path';

/** Claude Code's config folder: CLAUDE_CONFIG_DIR or ~/.claude. */
export const claudeHome = (env = process.env): string => env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');

export const isOurHook = (h: any): boolean => typeof h?.command === 'string' && /(^|[\s/\\])token-doctor(\.cmd)?(@[\w.-]+)?\s+hook(\s|$)/.test(h.command);

/**
 * Whether a token-doctor Claude Code plugin is enabled, from any marketplace (this repo's own or
 * Anthropic's directory): it brings its own hook, so fix must not add another.
 */
export const pluginEnabled = (settings: Record<string, any>): boolean =>
  !!settings.enabledPlugins &&
  typeof settings.enabledPlugins === 'object' &&
  Object.entries(settings.enabledPlugins).some(([id, on]) => id.startsWith('token-doctor@') && on === true);

export function hasHook(settings: Record<string, any>): boolean {
  const hooks = settings.hooks;
  if (!hooks || typeof hooks !== 'object') return false;
  return Object.values(hooks).some((groups) => Array.isArray(groups) && groups.some((g: any) => Array.isArray(g?.hooks) && g.hooks.some(isOurHook)));
}
