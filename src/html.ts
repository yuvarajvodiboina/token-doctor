import crypto from 'node:crypto';
import type { Analysis, Day, Group } from './core.ts';
import { change, type Comparison, wasteOf } from './compare.ts';
import { NOTHING_BEFORE, clean, describe, startsLate, tail, tokens, usd } from './report.ts';
import { AGENT_NAMES, type Agent } from './types.ts';
import { API, amount, share, type Units } from './units.ts';

/** The page's only script: tooltips. The CSP allows it by hash, so no injected script could run. */
const SCRIPT = `(function(){var t=document.getElementById('tip');function show(e){var el=e.target.closest('[data-tip]');if(!el)return;t.textContent=el.getAttribute('data-tip');var r=el.getBoundingClientRect();var x=e.clientX||r.left+r.width/2,y=e.clientY||r.top;t.style.left=Math.min(x+12,innerWidth-310)+'px';t.style.top=(y-36)+'px';t.style.opacity=1}function hide(){t.style.opacity=0}
document.addEventListener('mousemove',function(e){if(e.target.closest&&e.target.closest('[data-tip]'))show(e);else hide()});document.addEventListener('focusin',show);addEventListener('scroll',hide,{passive:true});document.addEventListener('focusout',hide)})();
`;
const SCRIPT_HASH = `sha256-${crypto.createHash('sha256').update(SCRIPT).digest('base64')}`;

/** HTML-escape text from logs; control characters are dropped first. */
const h = (s: string | number): string =>
  clean(String(s)).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** Short names for a kind of waste, without the cause detail. */
const KIND_TITLE: Record<string, string> = {
  idle_expiry: 'Cache expired while idle',
  cache_rebuild: 'Cache rebuilt',
  large_output: 'Large tool output',
  repeated_read: 'Same file read again',
};
const pct = (n: number): string => `${Math.round(n * 100)}%`;
const dayLabel = (d: string): string => new Date(`${d}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
const money = (n: number): string => (n >= 1000 ? `$${(n / 1000).toFixed(1)}k` : n >= 100 ? `$${n.toFixed(0)}` : `$${n.toFixed(2)}`);

/** A round axis maximum and its tick step. */
function niceMax(v: number): { max: number; step: number } {
  if (v <= 0) return { max: 1, step: 0.25 };
  const raw = v / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw)!;
  return { max: step * Math.ceil(v / step), step };
}

/** Top-rounded bar from the baseline: 4px radius on the data end only. */
function barPath(x: number, y: number, w: number, hgt: number, r = 4): string {
  if (hgt <= 0) return '';
  const rr = Math.min(r, w / 2, hgt);
  return `M${x},${y + hgt}V${y + rr}Q${x},${y} ${x + rr},${y}H${x + w - rr}Q${x + w},${y} ${x + w},${y + rr}V${y + hgt}Z`;
}

/** Daily spend as stacked bars: the rest of spend at the baseline, avoidable waste on top. */
function dailyChart(rawDays: Day[], u: Units): string {
  const sub = u.plan === 'subscription';
  // On a subscription the bars show each day's share of the period's usage, in percent.
  const k = sub ? (u.totalUsd ? 100 / u.totalUsd : 0) : 1;
  const days = rawDays.map((d) => ({ ...d, costUsd: d.costUsd * k, wasteUsd: d.wasteUsd * k }));
  // Ticks share one format, set by the step: whole numbers when the step is 1 or more.
  const tick = (v: number, step: number): string =>
    sub ? `${step >= 1 ? Math.round(v) : v.toFixed(1)}%` : step >= 1 ? `$${Math.round(v)}` : `$${v.toFixed(2)}`;
  const W = 760;
  const H = 240;
  const m = { top: 12, right: 8, bottom: 40, left: 66 };
  const iw = W - m.left - m.right;
  const ih = H - m.top - m.bottom;
  const { max, step } = niceMax(Math.max(...days.map((d) => d.costUsd), 0));
  const y = (v: number): number => m.top + ih - (v / max) * ih;
  const slot = iw / Math.max(days.length, 1);
  const bw = Math.max(2, Math.min(28, slot * 0.7));
  const out: string[] = [];
  for (let v = 0; v <= max + 1e-9; v += step) {
    out.push(`<line class="grid" x1="${m.left}" x2="${W - m.right}" y1="${y(v)}" y2="${y(v)}"/>`);
    out.push(`<text class="tick" x="${m.left - 8}" y="${y(v) + 4}" text-anchor="end">${h(tick(v, step))}</text>`);
  }
  // At most 6 date labels, so they still fit when the chart is drawn at phone width.
  const every = Math.ceil(days.length / 6);
  days.forEach((d, i) => {
    const x = m.left + i * slot + (slot - bw) / 2;
    const waste = Math.min(d.wasteUsd, d.costUsd);
    const rest = d.costUsd - waste;
    const yRest = y(rest);
    const hRest = m.top + ih - yRest;
    const hWaste = y(0) - y(waste);
    // The waste segment sits on top with a 2px surface gap; the top segment carries the rounded end.
    const gap = rest > 0 && waste > 0 ? 2 : 0;
    if (waste > 0 && rest > 0) {
      out.push(`<rect class="s-rest" x="${x}" y="${yRest}" width="${bw}" height="${hRest}"/>`);
      out.push(`<path class="s-waste" d="${barPath(x, yRest - gap - hWaste, bw, Math.max(hWaste, 1))}"/>`);
    } else if (rest > 0) out.push(`<path class="s-rest" d="${barPath(x, yRest, bw, hRest)}"/>`);
    else if (waste > 0) out.push(`<path class="s-waste" d="${barPath(x, y(waste), bw, hWaste)}"/>`);
    const raw = rawDays[i]!;
    const tip = sub
      ? `${dayLabel(d.day)}: ${amount(raw.costUsd, u)} of the period's usage, of which avoidable ${amount(raw.wasteUsd, u)}`
      : `${dayLabel(d.day)}: spend ${usd(raw.costUsd)}, of which avoidable ${usd(raw.wasteUsd)}`;
    out.push(`<rect class="hit" x="${m.left + i * slot}" y="${m.top}" width="${slot}" height="${ih}" tabindex="0" aria-label="${h(tip)}" data-tip="${h(tip)}"/>`);
    if (i % every === 0) out.push(`<text class="tick" x="${x + bw / 2}" y="${H - 12}" text-anchor="middle">${h(dayLabel(d.day))}</text>`);
  });
  out.push(`<line class="axis" x1="${m.left}" x2="${W - m.right}" y1="${y(0)}" y2="${y(0)}"/>`);
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${sub ? 'Daily usage' : 'Daily spend'} with avoidable waste">${out.join('')}</svg>`;
}

/** Avoidable waste per cause, as horizontal bars with their values at the end. */
function causesChart(groups: Group[], u: Units): string {
  const rows = groups.filter((g) => g.costUsd > 0.005).slice(0, 8);
  if (!rows.length) return '';
  const max = Math.max(...rows.map((g) => g.costUsd));
  // HTML rather than SVG, so labels wrap and stay readable on a phone.
  const out = rows.map((g) => {
    const title = describe(g).title;
    const tip = `${title}: ${amount(g.costUsd, u)}${u.plan === 'subscription' ? ' of usage' : ''}, ${g.count}× in ${g.sessions} sessions`;
    const share = Math.max(0.004, g.costUsd / max).toFixed(4);
    return (
      `<div class="bar-row" role="listitem" tabindex="0" aria-label="${h(tip)}" data-tip="${h(tip)}">` +
      `<span class="bar-label">${h(title)}</span>` +
      `<span class="bar-track"><span class="bar" style="width:calc((100% - 76px) * ${share})"></span><span class="bar-value">${h(amount(g.costUsd, u))}</span></span></div>`
    );
  });
  return `<div class="bars" role="list" aria-label="Avoidable waste by cause">${out.join('')}</div>`;
}

function contributors(g: Group, u: Units): string[] {
  if (g.kind !== 'large_output' && g.kind !== 'repeated_read') return [];
  const by = new Map<string, { cost: number; count: number }>();
  for (const f of g.findings) {
    const k = g.kind === 'repeated_read' ? tail(f.group, 2) : f.group;
    const e = by.get(k) ?? { cost: 0, count: 0 };
    e.cost += f.costUsd;
    e.count++;
    by.set(k, e);
  }
  return [...by.entries()]
    .sort((a, b) => b[1].cost - a[1].cost)
    .slice(0, 3)
    .map(([k, e]) => `${k} ×${e.count} · ${amount(e.cost, u)}`);
}

export interface HtmlOptions {
  version: string;
  /** The command that makes this page, for the footer. */
  command?: string;
  sinceLabel: string;
  comparison?: Comparison;
  top: number;
  /** Dollars (API) or shares of usage (subscription); API when left out. */
  units?: Units;
}

export function renderHtml(a: Analysis, o: HtmlOptions): string {
  const s = a.summary;
  const u: Units = { ...(o.units ?? API), totalUsd: s.costUsd };
  const sub = u.plan === 'subscription';
  const amt = (n: number): string => (sub ? amount(n, u) : money(n));
  const totalIn = s.inputTokens + s.cacheReadTokens + s.cacheWriteTokens;
  const hit = totalIn ? s.cacheReadTokens / totalIn : 0;
  const waste = wasteOf(a);
  const agents = (Object.keys(s.agents) as Agent[]).map((k) => `${AGENT_NAMES[k]} ${amt(s.agents[k]!.costUsd)}`).join(' · ');
  const shown = a.groups.filter((g) => g.costUsd > 0.005).slice(0, o.top);
  const c = o.comparison?.previousCalls ? o.comparison : undefined;
  const sessionsText = `${s.sessions} session${s.sessions === 1 ? '' : 's'}`;
  const tiles = sub
    ? [
        ['Usage', tokens(totalIn + s.outputTokens), `tokens in ${sessionsText}`],
        ['Avoidable usage', pct(s.costUsd ? waste / s.costUsd : 0), 'of your usage went to waste'],
        ['Cache hit', pct(hit), 'of prompt tokens read from cache'],
        ['At API prices', money(s.costUsd), 'not a bill: you are on a subscription'],
      ]
    : [
        ['Spend', money(s.costUsd), 'at API list prices'],
        ['Tokens', tokens(totalIn + s.outputTokens), sessionsText],
        ['Cache hit', pct(hit), 'of prompt tokens read from cache'],
        ['Avoidable waste', money(waste), `${pct(s.costUsd ? waste / s.costUsd : 0)} of spend`],
      ];
  const compareHtml = c
    ? `<section class="compare"><h2>Compared with the previous period</h2><div class="tiles">
        ${
          sub
            ? `<div class="tile"><div class="k">Usage</div><div class="v">${h(change(c.spendUsd, c.previousSpendUsd))}</div><div class="d">vs the period before</div></div>`
            : `<div class="tile"><div class="k">Spend</div><div class="v">${h(money(c.spendUsd))}</div><div class="d">${h(change(c.spendUsd, c.previousSpendUsd))} vs ${h(money(c.previousSpendUsd))}</div></div>`
        }
        <div class="tile"><div class="k">Waste share</div><div class="v">${h(pct(c.wasteShare))}</div><div class="d">was ${h(pct(c.previousWasteShare))}</div></div>
        ${
          (sub ? Math.abs(c.savedUsd) < 0.001 * s.costUsd : Math.abs(c.savedUsd) < 0.005)
            ? `<div class="tile"><div class="k">Habits</div><div class="v">No change</div><div class="d">same waste share as before</div></div>`
            : `<div class="tile"><div class="k">${c.savedUsd > 0 ? 'Saved by better habits' : 'Extra from worse habits'}</div><div class="v">${h(sub ? share(s.costUsd ? Math.abs(c.savedUsd) / s.costUsd : 0) : money(Math.abs(c.savedUsd)))}</div><div class="d">${sub ? 'of this period\'s usage' : 'at this period\'s spend'}</div></div>`
        }
      </div>
      <div class="scroll"><table><thead><tr><th>Cause</th><th class="n">Now</th><th class="n">Before</th>${sub ? '' : '<th class="n">Change</th>'}</tr></thead><tbody>
      ${c.causes
        .slice(0, 8)
        .map((x) => `<tr><td>${h(describe((x.group ?? x.previous)!).title)}</td><td class="n">${h(sub ? amount(x.costUsd, u) : usd(x.costUsd))}</td><td class="n">${h(sub ? share(c.previousSpendUsd ? x.previousUsd / c.previousSpendUsd : 0) : usd(x.previousUsd))}</td>${sub ? '' : `<td class="n">${h(change(x.costUsd, x.previousUsd))}</td>`}</tr>`)
        .join('')}
      </tbody></table></div>${c.previousStartsAt ? `<p class="sub">Note: ${h(startsLate(c.previousStartsAt))}.</p>` : ''}</section>`
    : o.comparison
      ? `<section class="compare"><h2>Compared with the previous period</h2><p class="sub">${h(NOTHING_BEFORE[0]!.toUpperCase() + NOTHING_BEFORE.slice(1))}</p></section>`
      : '';
  const cards = shown
    .map((g, i) => {
      const d = describe(g);
      const cs = contributors(g, u);
      return `<article class="card"><div class="card-head"><span class="rank">${i + 1}</span><h3>${h(d.title)}</h3><span class="cost">${h(sub ? `${amount(g.costUsd, u)} of usage` : usd(g.costUsd))}</span></div>
        <p class="meta">${g.count}× in ${g.sessions} session${g.sessions === 1 ? '' : 's'} · ${h(tokens(g.tokens))} tokens</p>
        <p>${h(d.why)}</p>${cs.length ? `<ul>${cs.map((x) => `<li>${h(x)}</li>`).join('')}</ul>` : ''}
        <p class="fix"><strong>Fix:</strong> ${h(d.fix)}</p></article>`;
    })
    .join('');
  const sessions = a.sessions
    .filter((r) => r.wasteUsd > 0.005)
    .slice(0, 10)
    .map(
      (r) =>
        `<tr><td>${h(new Date(r.lastTs).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }))}</td><td>${h(AGENT_NAMES[r.agent])}</td><td>${h(tail(r.project, 1) || '—')}</td><td class="n">${h(amt(r.costUsd))}</td><td class="n">${h(amt(r.wasteUsd))}</td><td>${h(r.topKind ? (KIND_TITLE[r.topKind] ?? '') : '')}</td></tr>`,
    )
    .join('');
  const dayRows = a.days.map((d) => `<tr><td>${h(dayLabel(d.day))}</td><td class="n">${h(amt(d.costUsd))}</td><td class="n">${h(amt(d.wasteUsd))}</td></tr>`).join('');
  const unit = sub ? 'Usage' : 'Spend';
  const range = s.calls ? `${dayLabel(new Date(s.firstTs).toLocaleDateString('en-CA'))} – ${dayLabel(new Date(s.lastTs).toLocaleDateString('en-CA'))}` : '';

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src '${SCRIPT_HASH}'">
<title>Token Doctor report</title>
<style>
.viz-root{color-scheme:light;--surface-1:#ffffff;--surface-2:#f6f6f4;--text-primary:#191919;--text-secondary:#666666;--grid:#e6e6e6;--axis:#bdbdbd;--series-1:#257de0;--series-2:#f47230;--good:#006c10;--bad:#c4302f}
@media (prefers-color-scheme:dark){:root:where(:not([data-theme="light"])) .viz-root{color-scheme:dark;--surface-1:#191919;--surface-2:#222222;--text-primary:#efefef;--text-secondary:#9c9c9c;--grid:#2e2e2e;--axis:#4a4a4a;--series-1:#338ced;--series-2:#e76624;--good:#3ccf55;--bad:#eb6263}}
:root[data-theme="dark"] .viz-root{color-scheme:dark;--surface-1:#191919;--surface-2:#222222;--text-primary:#efefef;--text-secondary:#9c9c9c;--grid:#2e2e2e;--axis:#4a4a4a;--series-1:#338ced;--series-2:#e76624;--good:#3ccf55;--bad:#eb6263}
*{box-sizing:border-box}body{margin:0}
.viz-root{background:var(--surface-1);color:var(--text-primary);font:15px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;min-height:100vh;padding:32px 20px 48px}
main{max-width:820px;margin:0 auto}h1{font-size:26px;margin:0 0 2px}h2{font-size:17px;margin:36px 0 10px}h3{font-size:16px;margin:0;flex:1}
.sub{color:var(--text-secondary);margin:0}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin-top:20px}
.tile{background:var(--surface-2);border-radius:10px;padding:14px 16px}.tile .k{color:var(--text-secondary);font-size:13px}.tile .v{font-size:26px;font-weight:650;font-variant-numeric:tabular-nums}.tile .d{color:var(--text-secondary);font-size:13px}
.legend{display:flex;gap:18px;color:var(--text-secondary);font-size:13px;margin:4px 0 6px}.legend i{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:6px;vertical-align:-1px}
svg{width:100%;height:auto;display:block;overflow:visible}
.grid{stroke:var(--grid);stroke-width:1}.axis{stroke:var(--axis);stroke-width:1}
.tick{fill:var(--text-secondary);font-size:12px;font-variant-numeric:tabular-nums}.label{fill:var(--text-primary);font-size:13px}.value{fill:var(--text-secondary);font-size:12px;font-variant-numeric:tabular-nums}
.s-rest{fill:var(--series-1)}.s-waste{fill:var(--series-2)}
.hit{fill:transparent;cursor:default;outline:none}.hit:hover,.hit:focus{fill:var(--text-primary);fill-opacity:.06}
#tip{position:fixed;pointer-events:none;background:var(--text-primary);color:var(--surface-1);font-size:12px;padding:6px 8px;border-radius:6px;opacity:0;transition:opacity .1s;max-width:300px;z-index:2}
.card{border:1px solid var(--grid);border-radius:10px;padding:14px 16px;margin:10px 0}.card-head{display:flex;gap:10px;align-items:baseline}
.rank{color:var(--text-secondary);font-variant-numeric:tabular-nums}.cost{font-weight:650;font-variant-numeric:tabular-nums}
.card p{margin:6px 0}.card ul{margin:4px 0;padding-left:20px;color:var(--text-secondary);font-size:14px}.meta{color:var(--text-secondary);font-size:13px}.fix strong{color:var(--good)}
table{width:100%;border-collapse:collapse;font-size:14px}th,td{text-align:left;padding:7px 8px;border-bottom:1px solid var(--grid)}th{color:var(--text-secondary);font-weight:500;white-space:nowrap}td:nth-child(-n+2){white-space:nowrap}.n{text-align:right;font-variant-numeric:tabular-nums}
details{margin-top:8px;color:var(--text-secondary)}summary{cursor:pointer}
.scroll{overflow-x:auto;-webkit-overflow-scrolling:touch}.scroll td{white-space:nowrap}
.bars{margin:4px 0 14px}.bar-row{display:grid;grid-template-columns:minmax(0,290px) 1fr;gap:4px 12px;align-items:center;padding:4px 6px;border-radius:6px;outline:none}
.bar-row:hover,.bar-row:focus{background:var(--surface-2)}.bar-label{text-align:right;font-size:13px}
.bar-track{display:flex;align-items:center;gap:8px;min-width:0}.bar{height:18px;min-width:2px;background:var(--series-2);border-radius:0 4px 4px 0}
.bar-value{color:var(--text-secondary);font-size:12px;font-variant-numeric:tabular-nums;white-space:nowrap}
@media (max-width:600px){.tick{font-size:22px}.viz-root{padding:24px 14px 40px}.bar-row{grid-template-columns:1fr}.bar-label{text-align:left}.tile .v{font-size:22px}}
footer{margin-top:40px;color:var(--text-secondary);font-size:13px}
</style></head>
<body><div class="viz-root"><main>
<h1>Token Doctor</h1>
<p class="sub">${h([agents || 'No activity', range, o.sinceLabel].filter(Boolean).join(' · '))}</p>
<div class="tiles">${tiles.map(([k, v, d]) => `<div class="tile"><div class="k">${h(k!)}</div><div class="v">${h(v!)}</div><div class="d">${h(d!)}</div></div>`).join('')}</div>
${compareHtml}
${
  a.days.length
    ? `<h2>${unit} per day${sub ? ', as a share of the period' : ''}</h2><div class="legend"><span><i style="background:var(--series-1)"></i>Rest of ${unit.toLowerCase()}</span><span><i style="background:var(--series-2)"></i>Avoidable waste</span></div>${dailyChart(a.days, u)}
<details><summary>Show as a table</summary><div class="scroll"><table><thead><tr><th>Day</th><th class="n">${unit}</th><th class="n">Avoidable waste</th></tr></thead><tbody>${dayRows}</tbody></table></div></details>`
    : ''
}
${shown.length ? `<h2>Where the waste comes from</h2>${causesChart(a.groups, u)}${cards}` : '<h2>No significant waste found</h2>'}
${sessions ? `<h2>Sessions with the most waste</h2><div class="scroll"><table><thead><tr><th>Last used</th><th>Agent</th><th>Project</th><th class="n">${unit}</th><th class="n">Waste</th><th>Main cause</th></tr></thead><tbody>${sessions}</tbody></table></div>` : ''}
<footer>${
  sub
    ? 'You are on a subscription, so nothing here is billed per token. Shares are weighted by API list prices, the closest public guide to how plan limits are used.'
    : 'Costs are at API list prices; on a subscription they show what drains your usage limits.'
} Made with token-doctor ${h(o.version)}${o.command ? ` · <code>${h(o.command)}</code>` : ''}</footer>
</main><div id="tip" role="tooltip"></div></div>
<script>${SCRIPT}</script></body></html>
`;
}
