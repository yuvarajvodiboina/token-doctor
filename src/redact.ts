import type { Analysis } from './core.ts';
import { publicLabel } from './labels.ts';

/**
 * A copy of the analysis that is safe to share: project folders become "project 1", "project 2"…
 * (numbered by spend), file names become "file 1"…, and command lines are cut to the name of a
 * well-known program ("npm test"), or "command 1"… Texts are rebuilt from known parts, never
 * trimmed: whatever a command line holds cannot slip through.
 */
export function redact<T extends Pick<Analysis, 'sessions' | 'groups'>>(a: T): T {
  const projects = new Map<string, string>();
  const byProjectSpend = new Map<string, number>();
  for (const s of a.sessions) byProjectSpend.set(s.project, (byProjectSpend.get(s.project) ?? 0) + s.costUsd);
  [...byProjectSpend.entries()].sort((x, y) => y[1] - x[1]).forEach(([p], i) => projects.set(p, `project ${i + 1}`));
  const proj = (p: string): string => projects.get(p) ?? (p ? 'project' : '');
  const files = new Map<string, string>();
  const file = (f: string): string => {
    if (!files.has(f)) files.set(f, `file ${files.size + 1}`);
    return files.get(f)!;
  };
  const commands = new Map<string, string>();
  const command = (c: string): string => {
    if (!commands.has(c)) commands.set(c, `command ${commands.size + 1}`);
    return commands.get(c)!;
  };
  return {
    ...a,
    sessions: a.sessions.map((s) => ({ ...s, project: proj(s.project), sessionId: '' })),
    groups: a.groups.map((g) => ({
      ...g,
      findings: g.findings.map((f) => {
        const base = { ...f, project: proj(f.project), sessionId: '' };
        if (f.kind === 'repeated_read') {
          const name = file(f.group);
          const rest = /read \d+× without an edit in between \([\d.]+k? tokens\)$/.exec(f.detail)?.[0] ?? 'read again';
          return { ...base, group: name, detail: `${name} ${rest}` };
        }
        // "npm test: 12.0k tokens, carried 4 more turns — npm test --all ./src" keeps the start only.
        if (f.kind === 'large_output') {
          const group = publicLabel(f.group, command);
          const rest = /^: [\d.]+k? tokens, carried \d+ more turns?/.exec(f.detail.slice(f.group.length))?.[0] ?? '';
          return { ...base, group, detail: group + rest };
        }
        return base;
      }),
    })),
  };
}
