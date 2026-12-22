import type { Analysis, Group } from './core.ts';
import { change, type Comparison } from './compare.ts';
import { AGENT_NAMES, type Agent } from './types.ts';
import { API, amount, share, usd, type Units } from './units.ts';

export { usd };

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
export const clean = (s: string): string => s.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g, '');
/** Last n parts of a path, for / and \\ separators alike. */
export const tail = (p: string, n: number): string => p.split(/[\\/]/).slice(-n).join('/');
const plural = (n: number, w: string): string => `${n} ${w}${n === 1 ? '' : 's'}`;
const pct = (n: number): string => `${Math.round(n * 100)}%`;
const day = (ms: number): string => new Date(ms).toLocaleDateString('en-US', { day: 'numeric', month: 'short' });
/** "Dec 8, 11:21". */
export const when = (ms: number): string =>
  new Date(ms).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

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
    fix: 'Keep the start of a session stable: same model, same tools, same instructions. Claude Code logs the exact reason in newer versions; Codex and Gemini CLI do not.',
  },
};

export function describe(g: Group): { title: string; why: string; fix: string } {
  switch (g.kind) {
    case 'cache_rebuild':
      return Object.hasOwn(REASON, g.group) ? REASON[g.group]! : { ...REASON.unknown!, title: `Cache rebuilt: ${clean(g.group)}` };
    case 'idle_expiry': {
      const LIFE: Record<string, string> = { '5m': '5 minutes', '30m': 'about 30 minutes', '1h': '1 hour' };
      const ttls = [...new Set(g.findings.map((f) => f.group))].filter((t) => LIFE[t]);
      const life = ttls.length === 1 ? `The cache lives ${LIFE[ttls[0]!]} after its last use.` : 'The cache expires after 5 minutes to 1 hour without use, depending on the agent.';
      return {
        title: 'Cache expired while idle',
        why: `${life} The first turn after a longer pause re-sends the whole conversation at full price.`,
        fix: 'After a long break, start a new session for the next task instead of continuing a long one.',
      };
    }
    case 'large_output':
      return {
        title: 'Large tool output carried forward',
        why: 'Big command or tool results stay in the context and are paid for again on every later turn. The amount shown is for the part above the size limit.',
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
function topContributors(g: Group, n: number, u: Units): string[] {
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
        ? `${key}: ${e.count} extra read${e.count === 1 ? '' : 's'} · ${tokens(e.tokens)} tokens · ${amount(e.cost, u)}`
        : `${key} ×${e.count} · ${tokens(e.tokens)} tokens · ${amount(e.cost, u)}`,
    );
}

/** Claude Code deletes session logs after cleanupPeriodDays, 30 by default. */
export const NOTHING_BEFORE = 'nothing logged then, so nothing to compare. Claude Code deletes logs after 30 days by default.';
export const startsLate = (ms: number): string => `the logs for the period before only start on ${day(ms)}, so its numbers may be too low`;

export interface RenderOptions {
  top: number;
  details: boolean;
  sinceLabel: string;
  style: Style;
  /** The same report for the period before, to show what changed. */
  comparison?: Comparison;
  /** Label of the previous period, e.g. "the 7 days before". */
  previousLabel?: string;
  /** The agents searched, for the empty-result message ("Claude Code or Codex"). */
  searched?: string;
  /** The --project filter, for the empty-result message. */
  project?: string;
  /** How to run token-doctor here: `npx token-doctor` where it isn't installed. */
  self?: string;
  /** Dollars (API) or shares of usage (subscription); API when left out. */
  units?: Units;
  /** Whether the plan was detected rather than given with --plan, for the footer. */
  planDetected?: boolean;
  /** Run from the directory plugin, which has commands instead of a command line. */
  plugin?: boolean;
}

export function render(a: Analysis, o: RenderOptions): string {
  const S = o.style;
  const s = a.summary;
  const L: string[] = [];
  if (!s.calls) {
    const where = o.project ? ` in projects matching "${clean(o.project)}"` : '';
    return `No ${o.searched ?? 'agent'} activity found ${o.sinceLabel}${where}.\nTry ${o.project ? 'another part of the folder name, ' : ''}--since 90d${o.plugin ? '' : ', or --dir, --codex-dir or --gemini-dir if your logs are elsewhere'}.\n`;
  }
  const u: Units = { ...(o.units ?? API), totalUsd: s.costUsd };
  const sub = u.plan === 'subscription';
  const money = (n: number) => amount(n, u);
  const totalIn = s.inputTokens + s.cacheReadTokens + s.cacheWriteTokens;
  const hit = totalIn ? s.cacheReadTokens / totalIn : 0;
  const agents = Object.keys(s.agents) as Agent[];
  const hitText = `cache hit ${(hit < 0.8 ? S.red : S.green)(pct(hit))}`;
  L.push(S.bold('Token Doctor') + S.dim(` · ${agents.map((k) => AGENT_NAMES[k]).join(' + ') || 'no agent'} · ${plural(s.sessions, 'session')} · ${day(s.firstTs)} – ${day(s.lastTs)}`));
  L.push(
    sub
      ? `Usage ${S.bold(tokens(totalIn + s.outputTokens) + ' tokens')} · ${hitText} · ${S.dim(`subscription (≈ ${usd(s.costUsd)} if billed at API prices)`)}`
      : `Spend ${S.bold(usd(s.costUsd))} ${S.dim('at API prices')} · ${tokens(totalIn + s.outputTokens)} tokens · ${hitText}`,
  );
  if (agents.length > 1) L.push(S.dim(agents.map((k) => `${AGENT_NAMES[k]} ${money(s.agents[k]!.costUsd)}`).join(' · ')));
  if (a.unreadable) L.push(S.dim(`(${plural(a.unreadable, 'log file')} could not be read and ${a.unreadable === 1 ? 'was' : 'were'} skipped)`));
  if (a.skipped) L.push(S.dim(`(${a.skipped} compressed Codex logs skipped: reading them needs Node 22.15 or newer)`));
  const c = o.comparison?.previousCalls ? o.comparison : undefined;
  const of = sub ? 'of usage' : 'of spend';
  if (c) {
    const gain = sub ? `${share(s.costUsd ? Math.abs(c.savedUsd) / s.costUsd : 0)} of usage` : usd(Math.abs(c.savedUsd));
    const tiny = sub ? Math.abs(c.savedUsd) < 0.001 * s.costUsd : Math.abs(c.savedUsd) < 0.005;
    const saved = tiny ? 'no change in habits' : c.savedUsd > 0 ? S.green(`≈ ${gain} saved by better habits`) : S.red(`≈ ${gain} lost to worse habits`);
    const total = sub ? `usage ${change(c.spendUsd, c.previousSpendUsd)}` : `spend ${usd(c.previousSpendUsd)} → ${usd(c.spendUsd)} (${change(c.spendUsd, c.previousSpendUsd)})`;
    L.push(`vs ${o.previousLabel ?? 'the period before'}: ${total} · waste ${pct(c.previousWasteShare)} → ${pct(c.wasteShare)} ${of} · ${saved}`);
  }
  if (c?.previousStartsAt) L.push(S.dim(`(${startsLate(c.previousStartsAt)})`));
  if (o.comparison && !c) L.push(S.dim(`vs ${o.previousLabel ?? 'the period before'}: ${NOTHING_BEFORE}`));
  if (s.unpricedCalls) L.push(S.dim(`(${s.unpricedCalls} calls on unpriced models not counted: ${clean(s.unpricedModels.join(', '))})`));
  L.push('');

  const shown = a.groups.filter((g) => g.costUsd > 0.005).slice(0, o.top);
  if (!shown.length) {
    L.push(S.green('No significant waste found. Nice.'));
    return L.join('\n') + '\n';
  }
  const wasteTotal = shown.reduce((t, g) => t + g.costUsd, 0);
  const wasteShare = pct(s.costUsd ? wasteTotal / s.costUsd : 0);
  L.push(
    sub
      ? S.yellow(S.bold('Avoidable usage')) + `  ${S.bold(wasteShare)} of your usage went here` + S.dim(` (≈ ${usd(wasteTotal)} at API prices)`)
      : S.yellow(S.bold('Top waste')) + S.dim(`  ${usd(wasteTotal)} · ${wasteShare} of spend`),
  );
  shown.forEach((g, i) => {
    const d = describe(g);
    const sess = `${g.count}× in ${plural(g.sessions, 'session')}`;
    L.push('');
    const before = c?.causes.find((x) => x.key === `${g.kind}|${g.group}`);
    // On a subscription the earlier share is of the earlier period's usage.
    const prevUsd = before?.previousUsd ?? 0;
    const prevText = sub ? share(c?.previousSpendUsd ? prevUsd / c.previousSpendUsd : 0) : usd(prevUsd);
    const was = c ? S.dim(sub ? ` (was ${prevText})` : ` (was ${prevText}, ${change(g.costUsd, prevUsd)})`) : '';
    L.push(`${S.bold(String(i + 1))}  ${S.bold(d.title)}  ${S.yellow(money(g.costUsd) + (sub ? ' of usage' : ''))}${was}  ${S.dim(sess + ' · ' + tokens(g.tokens) + ' tokens')}`);
    L.push(`   ${d.why}`);
    for (const c of topContributors(g, 3, u)) L.push(S.dim(`   · ${c}`));
    L.push(`   ${S.green('Fix:')} ${d.fix}`);
    if (o.details) {
      for (const f of g.findings.slice(0, 5)) {
        L.push(S.dim(`   - ${when(f.ts)} · ${clean(tail(f.project, 1))} · ${clean(f.detail)} · ${money(f.costUsd)}`));
      }
    }
  });
  L.push('');
  L.push(
    S.dim(
      sub
        ? `Shares are weighted by API list prices, the closest public guide to how plan limits are used.${o.planDetected ? ' Subscription detected from your login; --plan api shows dollars.' : ''}`
        : `Costs are at API list prices.${o.planDetected ? ' On a Claude, ChatGPT or Google subscription, --plan subscription shows shares of your usage instead.' : ''}`,
    ),
  );
  if (o.plugin) return L.join('\n') + '\n';
  L.push('');
  L.push(S.bold('Next steps'));
  const steps: Array<[string, string]> = [];
  if (agents.includes('claude')) {
    steps.push(['fix', 'apply these fixes to Claude Code (asks before each change)']);
    steps.push(['limit', 'what used up the last plan limit you hit']);
  }
  steps.push(['--open', 'the same report with charts, in your browser']);
  if (!o.details) steps.push(['--details', 'the costliest examples of each cause']);
  const wide = Math.max(...steps.map(([x]) => x.length));
  for (const [x, what] of steps) L.push(`  ${S.green(`${o.self ?? 'token-doctor'} ${x}`)}${' '.repeat(wide - x.length)}  ${what}`);
  return L.join('\n') + '\n';
}

export function toJson(a: Analysis, comparison?: Comparison, plan: Units['plan'] = 'api'): string {
  return JSON.stringify(
    {
      plan,
      summary: a.summary,
      days: a.days,
      sessions: a.sessions.slice(0, 50),
      ...(comparison
        ? {
            comparison: {
              ...comparison,
              causes: comparison.causes.map(({ group, previous, ...x }) => ({ ...x, title: describe((group ?? previous)!).title })),
            },
          }
        : {}),
      waste: a.groups.map((g) => ({ ...describe(g), kind: g.kind, group: g.group, costUsd: g.costUsd, tokens: g.tokens, count: g.count, sessions: g.sessions, examples: g.findings.slice(0, 20) })),
    },
    null,
    2,
  );
}
