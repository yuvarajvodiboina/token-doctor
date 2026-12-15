import type { Analysis, Group } from './analyze.ts';

export interface Style {
  bold: (s: string) => string;
  dim: (s: string) => string;
  yellow: (s: string) => string;
  green: (s: string) => string;
  red: (s: string) => string;
}

const ansi = (code: string) => (s: string) => `\x1b[${code}m${s}\x1b[0m`;
export const color: Style = { bold: ansi('1'), dim: ansi('2'), yellow: ansi('33'), green: ansi('32'), red: ansi('31') };
export const plain: Style = { bold: (s) => s, dim: (s) => s, yellow: (s) => s, green: (s) => s, red: (s) => s };

export const usd = (n: number): string => (n >= 100 ? `$${n.toFixed(0)}` : `$${n.toFixed(2)}`);
export function tokens(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(n);
}
/**
 * Text from logs (commands, paths, model names) is untrusted: drop control characters so it
 * cannot carry terminal escape sequences (retitling, clearing the screen, OSC 52 clipboard writes).
 */
export const clean = (s: string): string => s.replace(/[\u0000-\u001f\u007f-\u009f]/g, '');
/** Last n parts of a path, for / and \\ separators alike. */
export const tail = (p: string, n: number): string => p.split(/[\\/]/).slice(-n).join('/');
const plural = (n: number, w: string): string => `${n} ${w}${n === 1 ? '' : 's'}`;
const pct = (n: number): string => `${Math.round(n * 100)}%`;
const day = (ms: number): string => new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });

const REASON: Record<string, { title: string; why: string; fix: string }> = {
  system_changed: {
    title: 'Cache rebuilt: system prompt changed',
    why: 'The instructions at the start of the request changed mid-session, so everything after them was written again.',
    fix: 'Common triggers are switching permission or plan mode, editing CLAUDE.md, or adding a skill or plugin mid-task. Do those between tasks.',
  },
  tools_changed: {
    title: 'Cache rebuilt: tool list changed',
    why: 'Tools sit at the very start of the request; adding or removing one rewrites the whole conversation.',
    fix: 'Connect or disconnect MCP servers and plugins before starting a task, not in the middle of one.',
  },
  messages_changed: {
    title: 'Cache rebuilt: earlier messages changed',
    why: 'Part of the conversation history was rewritten, so everything after that point was sent again at write price.',
    fix: 'Usually resume, rewind or context clearing. Prefer starting a fresh session to resuming a long one.',
  },
  model_changed: {
    title: 'Cache rebuilt: model switched',
    why: 'Each model has its own cache, so switching models mid-session re-sends the whole conversation.',
    fix: 'Pick the model at the start of a task. For a quick question on another model, use a new session.',
  },
  version_changed: {
    title: 'Cache rebuilt: Claude Code updated mid-session',
    why: 'The client version changed between two turns, and the new version built a different prompt.',
    fix: 'Nothing to change in your habits; it shows when updates cost you a rebuild.',
  },
  unknown: {
    title: 'Cache rebuilt: cause not recorded',
    why: 'The cached prefix stopped matching, but the log does not say which part changed.',
    fix: 'Newer Claude Code versions log the reason. Proxy mode (planned) will pinpoint the exact change.',
  },
};

export function describe(g: Group): { title: string; why: string; fix: string } {
  switch (g.kind) {
    case 'cache_rebuild':
      return Object.hasOwn(REASON, g.group) ? REASON[g.group]! : { ...REASON.unknown!, title: `Cache rebuilt: ${clean(g.group)}` };
    case 'idle_expiry': {
      const ttls = new Set(g.findings.map((f) => f.group));
      const life = ttls.size === 1 && ttls.has('5m') ? '5 minutes' : ttls.size === 1 ? '1 hour' : '5 minutes to 1 hour';
      return {
        title: 'Cache expired while idle',
        why: `The cache lives ${life} after its last use. The first turn after a longer pause re-sends the whole conversation at write price.`,
        fix: 'After a long break, start a new session for the next task instead of continuing a long one.',
      };
    }
    case 'large_output':
      return {
        title: 'Large tool output carried forward',
        why: 'Big command or tool results stay in the context and are paid for again on every later turn.',
        fix: 'Trim output at the source: tail -n 50, quiet flags (-q, --silent), or redirect to a file and grep it. Read big files in ranges instead of cat. For screenshots, take fewer or smaller ones.',
      };
    case 'repeated_read':
      return {
        title: 'Same file read again',
        why: 'The agent read a file it had already read, with nothing changing it in between, adding another full copy to the context.',
        fix: 'Ask for line ranges, or keep key facts about large files in CLAUDE.md.',
      };
  }
}

/** Biggest contributors inside a group: commands for large output, files for repeated reads. */
function topContributors(g: Group, n: number): string[] {
  if (g.kind !== 'large_output' && g.kind !== 'repeated_read') return [];
  const by = new Map<string, { cost: number; count: number; tokens: number }>();
  for (const f of g.findings) {
    const key = clean(g.kind === 'repeated_read' ? tail(f.group, 2) : f.group);
    const e = by.get(key) ?? { cost: 0, count: 0, tokens: 0 };
    e.cost += f.costUsd;
    e.count++;
    e.tokens += f.tokens;
    by.set(key, e);
  }
  return [...by.entries()]
    .sort((a, b) => b[1].cost - a[1].cost)
    .slice(0, n)
    .map(([key, e]) =>
      g.kind === 'repeated_read'
        ? `${key}: ${e.count} extra read${e.count === 1 ? '' : 's'} · ${tokens(e.tokens)} tokens · ${usd(e.cost)}`
        : `${key} ×${e.count} · ${tokens(e.tokens)} tokens · ${usd(e.cost)}`,
    );
}

export interface RenderOptions {
  top: number;
  details: boolean;
  sinceLabel: string;
  style: Style;
}

export function render(a: Analysis, o: RenderOptions): string {
  const S = o.style;
  const s = a.summary;
  const L: string[] = [];
  if (!s.calls) {
    return `No Claude Code activity found ${o.sinceLabel}.\nTry --since 90d, or --dir if your logs are elsewhere.\n`;
  }
  const totalIn = s.inputTokens + s.cacheReadTokens + s.cacheWriteTokens;
  const hit = totalIn ? s.cacheReadTokens / totalIn : 0;
  L.push(S.bold('Token Doctor') + S.dim(` · Claude Code · ${plural(s.sessions, 'session')} · ${day(s.firstTs)} – ${day(s.lastTs)}`));
  L.push(
    `Spend ${S.bold(usd(s.costUsd))} ${S.dim('API-equivalent')} · ${tokens(totalIn + s.outputTokens)} tokens · cache hit ${(hit < 0.8 ? S.red : S.green)(pct(hit))}`,
  );
  if (s.unpricedCalls) L.push(S.dim(`(${s.unpricedCalls} calls on unpriced models not counted: ${clean(s.unpricedModels.join(', '))})`));
  L.push('');

  const shown = a.groups.filter((g) => g.costUsd > 0.005).slice(0, o.top);
  if (!shown.length) {
    L.push(S.green('No significant waste found. Nice.'));
    return L.join('\n') + '\n';
  }
  const wasteTotal = shown.reduce((t, g) => t + g.costUsd, 0);
  L.push(S.yellow(S.bold('Top waste')) + S.dim(`  ${usd(wasteTotal)} · ${pct(s.costUsd ? wasteTotal / s.costUsd : 0)} of spend`));
  shown.forEach((g, i) => {
    const d = describe(g);
    const sess = `${g.count}× in ${plural(g.sessions, 'session')}`;
    L.push('');
    L.push(`${S.bold(String(i + 1))}  ${S.bold(d.title)}  ${S.yellow(usd(g.costUsd))}  ${S.dim(sess + ' · ' + tokens(g.tokens) + ' tokens')}`);
    L.push(`   ${d.why}`);
    for (const c of topContributors(g, 3)) L.push(S.dim(`   · ${c}`));
    L.push(`   ${S.green('Fix:')} ${d.fix}`);
    if (o.details) {
      for (const f of g.findings.slice(0, 5)) {
        L.push(S.dim(`   - ${new Date(f.ts).toLocaleString()} · ${clean(tail(f.project, 1))} · ${clean(f.detail)} · ${usd(f.costUsd)}`));
      }
    }
  });
  L.push('');
  L.push(S.dim('Costs are at API list prices; on a subscription they show what drains your usage limits.'));
  if (!o.details) L.push(S.dim('Run with --details for examples, or --json for machine-readable output.'));
  return L.join('\n') + '\n';
}

export function toJson(a: Analysis): string {
  return JSON.stringify(
    {
      summary: a.summary,
      waste: a.groups.map((g) => ({ ...describe(g), kind: g.kind, group: g.group, costUsd: g.costUsd, tokens: g.tokens, count: g.count, sessions: g.sessions, examples: g.findings.slice(0, 20) })),
    },
    null,
    2,
  );
}
