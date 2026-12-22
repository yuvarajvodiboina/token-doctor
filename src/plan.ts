import os from 'node:os';
import path from 'node:path';
import type { Agent } from './types.ts';
import { claudePlan, readJson, type Plan } from './units.ts';

/**
 * Whether an agent runs on a subscription, from its local login files. Only the presence of a
 * field is checked: no token or account detail is read into the report.
 */
export function planOf(agent: Agent, env: NodeJS.ProcessEnv = process.env, home = os.homedir()): Plan | undefined {
  switch (agent) {
    case 'claude':
      return claudePlan(env, home);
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
