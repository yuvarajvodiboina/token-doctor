import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findLogFiles, parseFile } from '../parse.ts';
import type { Agent, Chain } from '../types.ts';
import { canReadZstd, findCodexFiles, parseCodexFile } from './codex.ts';
import { findGeminiFiles, parseGeminiFile, projectHash } from './gemini.ts';

export interface SourceDirs {
  /** Claude Code projects folder. */
  claude: string;
  /** Codex home (holds sessions/). */
  codex: string;
  /** Gemini CLI home (holds tmp/). */
  gemini: string;
}

export function defaultDirs(env = process.env): SourceDirs {
  const home = os.homedir();
  return {
    claude: path.join(env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), 'projects'),
    codex: env.CODEX_HOME || path.join(home, '.codex'),
    gemini: path.join(env.GEMINI_CLI_HOME || home, '.gemini'),
  };
}

export interface LogFile {
  agent: Agent;
  file: string;
}

export interface Found {
  files: LogFile[];
  /** Compressed Codex files this Node cannot read. */
  skipped: number;
}

/** Log files of the chosen agents modified at or after sinceMs (older ones cannot hold newer calls). */
export function findAll(dirs: SourceDirs, agents: ReadonlySet<Agent>, sinceMs: number): Found {
  const fresh = (f: string): boolean => {
    try {
      return fs.statSync(f).mtimeMs >= sinceMs;
    } catch {
      return false;
    }
  };
  const files: LogFile[] = [];
  let skipped = 0;
  if (agents.has('claude')) for (const f of findLogFiles(dirs.claude)) if (fresh(f)) files.push({ agent: 'claude', file: f });
  if (agents.has('codex')) {
    const zstd = canReadZstd();
    for (const f of findCodexFiles(dirs.codex)) {
      if (!fresh(f)) continue;
      if (f.endsWith('.zst') && !zstd) skipped++;
      else files.push({ agent: 'codex', file: f });
    }
  }
  // Gemini last, so its project hashes can be matched against folders seen in other logs.
  if (agents.has('gemini')) for (const f of findGeminiFiles(dirs.gemini)) if (fresh(f)) files.push({ agent: 'gemini', file: f });
  return { files, skipped };
}

/** Parses log files of any agent; remembers project folders to name Gemini projects. */
export class Reader {
  private dirs = new Map<string, string>();
  constructor() {
    this.know(process.cwd());
  }
  private know(dir: string): void {
    if (!dir) return;
    const h = projectHash(dir);
    if (!this.dirs.has(h)) this.dirs.set(h, dir);
  }
  async read(f: LogFile): Promise<Chain | undefined> {
    const ch = f.agent === 'claude' ? await parseFile(f.file) : f.agent === 'codex' ? await parseCodexFile(f.file) : await parseGeminiFile(f.file, this.dirs);
    if (ch && f.agent !== 'gemini') this.know(ch.project);
    return ch;
  }
}
