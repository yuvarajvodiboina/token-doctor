/** One tool result that arrived between two API calls. */
export interface ToolResult {
  toolUseId: string;
  /** Rough size estimate used only to split a measured token delta between parallel results. */
  weight: number;
  /** Tokens attributed from the measured context growth (filled in by attribution). */
  tokens: number;
}

/** A tool call the model made in an API response. */
export interface ToolUse {
  id: string;
  name: string;
  /** For Read/Edit/Write/MultiEdit/NotebookEdit. */
  filePath?: string;
  /** Read only: whether a line range was requested. */
  ranged?: boolean;
  /** Shell tools (Bash, Codex exec_command/shell): the command, trimmed to 200 chars. */
  command?: string;
}

/** One API request/response, deduplicated by message id. */
export interface Call {
  id: string;
  /** Epoch ms of the first log line for this response. */
  ts: number;
  model: string;
  version?: string;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  output: number;
  /** Anthropic fast mode (usage.speed "fast"), billed at twice the standard rate. */
  fast?: boolean;
  /** Server-side cache diagnostics, when Claude Code recorded them. */
  missReason?: string;
  missTokens?: number;
  /** True for the first call after a compaction boundary. */
  afterCompaction: boolean;
  /** Tool results sent as input to this call. */
  incoming: ToolResult[];
  /** Tool calls the model made in this response. */
  toolUses: ToolUse[];
  /**
   * Set on copies of a response that another file holds more fully. Resumed and forked sessions
   * copy earlier history, sometimes with the usage zeroed; only the fullest copy is counted.
   */
  duplicate?: boolean;
}

export type Agent = 'claude' | 'codex' | 'gemini';
export const AGENT_NAMES: Record<Agent, string> = { claude: 'Claude Code', codex: 'Codex', gemini: 'Gemini CLI' };

/** A message Claude Code logged when a plan limit stopped it. */
export interface LimitHit {
  ts: number;
  /** Claude Code's name for the limit: five_hour, seven_day, seven_day_opus… */
  type: string;
  /** When the limit resets (epoch ms). */
  resetsAt: number;
}

/** One linear conversation: a main session file or one subagent file. */
export interface Chain {
  agent: Agent;
  file: string;
  sessionId: string;
  project: string;
  isSubagent: boolean;
  calls: Call[];
  /** Plan limits hit in this conversation (Claude Code only). */
  limits?: LimitHit[];
}

export type FindingKind = 'cache_rebuild' | 'idle_expiry' | 'large_output' | 'repeated_read';

export interface Finding {
  /** Stable id of the underlying event, so copies of a call in resumed sessions count once. */
  key: string;
  kind: FindingKind;
  /** Grouping key inside a kind, such as the miss reason or the command. */
  group: string;
  costUsd: number;
  tokens: number;
  sessionId: string;
  project: string;
  ts: number;
  detail: string;
}

export interface Summary {
  sessions: number;
  chains: number;
  calls: number;
  costUsd: number;
  unpricedCalls: number;
  unpricedModels: string[];
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  firstTs: number;
  lastTs: number;
  /** Spend and activity per agent, for agents that had any calls. */
  agents: Partial<Record<Agent, { sessions: number; calls: number; costUsd: number }>>;
}
