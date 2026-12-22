import { collectFrom, windowOf, type Analysis, type Collected, type CollectOptions } from './core.ts';
import { defaultDirs, findAll, Reader, type SourceDirs } from './sources/index.ts';
import type { Agent } from './types.ts';

export * from './core.ts';

export interface AnalyzeOptions extends CollectOptions {
  /** Claude Code projects folder (kept for --dir). */
  dir?: string;
  dirs?: Partial<SourceDirs>;
  /** Agents to read; all by default. */
  agents?: Agent[];
  /** End of the window (epoch ms, exclusive); now by default. */
  untilMs?: number;
}

export const ALL_AGENTS: Agent[] = ['claude', 'codex', 'gemini'];

/** Read and analyse every log of the chosen agents once, with findings from sinceMs on. */
export async function collect(opt: AnalyzeOptions): Promise<Collected> {
  const dirs = { ...defaultDirs(), ...(opt.dir ? { claude: opt.dir } : {}), ...opt.dirs };
  const { files, skipped } = findAll(dirs, new Set(opt.agents ?? ALL_AGENTS), opt.sinceMs);
  const reader = new Reader();
  return collectFrom(files, (f) => reader.read(f), opt, skipped);
}

export async function analyze(opt: AnalyzeOptions): Promise<Analysis> {
  return windowOf(await collect(opt), opt.sinceMs, opt.untilMs ?? Infinity);
}
