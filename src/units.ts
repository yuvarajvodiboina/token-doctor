import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Agent } from './types.ts';

/**
 * How amounts are shown. On the API every token is billed, so dollars are the right unit. On a
 * subscription (Claude Pro or Max, ChatGPT, a Google account) nothing is billed per token, so an
 * amount is shown as its share of the period's usage: what each cause takes out of the plan's limits.
 */
export type Plan = 'api' | 'subscription';
export const PLANS: Plan[] = ['api', 'subscription'];

export interface Units {
  plan: Plan;
  /** API-equivalent cost of the whole period: the base of every share. */
  totalUsd: number;
}

export const API: Units = { plan: 'api', totalUsd: 0 };

/** $4.12, $86.50, $1,825. */
export const usd = (n: number): string =>
  n >= 100 ? `$${Math.round(n).toLocaleString('en-US')}` : `$${n.toFixed(2)}`;

/** 19%, 4.2%, 0.3%, <0.1%. */
export function share(x: number): string {
  if (!Number.isFinite(x) || x <= 0) return '0%';
  if (x < 0.001) return '<0.1%';
  if (x < 0.095) return `${(x * 100).toFixed(1)}%`;
  return `${Math.round(x * 100)}%`;
}

/** An amount in the report's unit: dollars on the API, a share of usage on a subscription. */
export const amount = (usdValue: number, u: Units): string =>
  u.plan === 'api' ? usd(usdValue) : share(u.totalUsd ? usdValue / u.totalUsd : 0);

const readJson = (file: string): any => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
};

/**
 * Whether an agent runs on a subscription, from its local login files. Only the presence of a
 * field is checked: no token or account detail is read into the report.
 */
export function planOf(agent: Agent, env: NodeJS.ProcessEnv = process.env, home = os.homedir()): Plan | undefined {
  switch (agent) {
    case 'claude': {
      if (env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN || env.CLAUDE_CODE_USE_BEDROCK || env.CLAUDE_CODE_USE_VERTEX) return 'api';
      const file = env.CLAUDE_CONFIG_DIR ? path.join(env.CLAUDE_CONFIG_DIR, '.claude.json') : path.join(home, '.claude.json');
      const j = readJson(file);
      if (!j || typeof j !== 'object') return undefined;
      return j.oauthAccount ? 'subscription' : undefined;
    }
    case 'codex': {
      const j = readJson(path.join(env.CODEX_HOME || path.join(home, '.codex'), 'auth.json'));
      if (!j || typeof j !== 'object') return undefined;
      return j.auth_mode === 'chatgpt' ? 'subscription' : j.auth_mode === 'apikey' ? 'api' : undefined;
    }
    case 'gemini': {
      if (env.GEMINI_API_KEY) return 'api';
      const j = readJson(path.join(home, '.gemini', 'settings.json'));
      const t = j?.security?.auth?.selectedType ?? j?.selectedAuthType;
      return t === 'oauth-personal' ? 'subscription' : typeof t === 'string' ? 'api' : undefined;
    }
  }
}

/** The plan of the agent with the most usage in the report; API when it cannot be told. */
export function detectPlan(byAgent: Partial<Record<Agent, { costUsd: number }>>, env: NodeJS.ProcessEnv = process.env, home = os.homedir()): Plan {
  const main = (Object.entries(byAgent) as [Agent, { costUsd: number }][]).sort((a, b) => b[1].costUsd - a[1].costUsd)[0];
  return (main && planOf(main[0], env, home)) ?? 'api';
}
