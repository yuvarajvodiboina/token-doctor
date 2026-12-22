import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Builds Claude Code-shaped transcript lines for tests. */
export class Transcript {
  lines: string[] = [];
  sessionId: string;
  cwd: string;
  constructor(sessionId = 'sess-1', cwd = '/work/demo') {
    this.sessionId = sessionId;
    this.cwd = cwd;
  }
  private base(ts: string) {
    return { sessionId: this.sessionId, cwd: this.cwd, timestamp: ts, version: '2.1.300' };
  }
  /**
   * One API response. Claude Code writes one line per content block, repeating usage,
   * so `blocks` lines are written, the last one with the final output count.
   */
  assistant(
    id: string,
    ts: string,
    u: { input?: number; read?: number; write?: number; ttl?: '5m' | '1h'; output?: number },
    opt: { model?: string; tools?: Array<{ id: string; name: string; input: Record<string, unknown> }>; miss?: { type: string; tokens?: number }; blocks?: number; version?: string } = {},
  ): this {
    const write = u.write ?? 0;
    const usage = (output: number) => ({
      input_tokens: u.input ?? 0,
      cache_read_input_tokens: u.read ?? 0,
      cache_creation_input_tokens: write,
      cache_creation: { ephemeral_5m_input_tokens: u.ttl === '5m' ? write : 0, ephemeral_1h_input_tokens: u.ttl === '5m' ? 0 : write },
      output_tokens: output,
    });
    const content: unknown[] = [{ type: 'text', text: 'ok' }, ...(opt.tools ?? []).map((t) => ({ type: 'tool_use', ...t }))];
    const n = Math.max(opt.blocks ?? 1, content.length);
    for (let i = 0; i < n; i++) {
      const last = i === n - 1;
      this.lines.push(
        JSON.stringify({
          ...this.base(ts),
          ...(opt.version ? { version: opt.version } : {}),
          type: 'assistant',
          requestId: `req-${id}`,
          message: {
            id,
            model: opt.model ?? 'claude-opus-5-5',
            role: 'assistant',
            content: content[i] ? [content[i]] : [],
            usage: usage(last ? (u.output ?? 0) : Math.min(1, u.output ?? 0)),
            diagnostics: opt.miss ? { cache_miss_reason: { type: opt.miss.type, cache_missed_input_tokens: opt.miss.tokens } } : null,
          },
        }),
      );
    }
    return this;
  }
  toolResult(toolUseId: string, ts: string, text: string): this {
    this.lines.push(JSON.stringify({ ...this.base(ts), type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: text }] } }));
    return this;
  }
  compact(ts: string): this {
    this.lines.push(JSON.stringify({ ...this.base(ts), type: 'system', subtype: 'compact_boundary' }));
    return this;
  }
  /** The message Claude Code logs when a plan limit stops it. */
  limit(ts: string, resetsAt: string, type = 'five_hour'): this {
    this.lines.push(JSON.stringify({
      ...this.base(ts),
      type: 'assistant',
      isApiErrorMessage: true,
      error: 'rate_limit',
      quotaLimits: { status: 'rejected', resetsAt: Date.parse(resetsAt) / 1000, rateLimitType: type },
      message: { id: `limit-${ts}`, model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: "You've hit your limit" }], usage: { input_tokens: 0, output_tokens: 0 } },
    }));
    return this;
  }
  noise(ts: string): this {
    this.lines.push(JSON.stringify({ ...this.base(ts), type: 'attachment', attachment: { x: 1 } }));
    this.lines.push('{"type":"assistant", broken json');
    return this;
  }
  text(): string {
    return this.lines.join('\n') + '\n';
  }
}

const made: string[] = [];
// Remove every temporary folder when the test process ends, so test runs leave nothing behind.
process.on('exit', () => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});

export function tempDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'token-doctor-test-'));
  made.push(d);
  return d;
}

export function write(dir: string, rel: string, t: Transcript): string {
  const p = path.join(dir, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, t.text());
  return p;
}

/** A string of roughly n tokens by the 4-characters-per-token estimate. */
export const tokensOf = (n: number): string => 'x'.repeat(n * 4);
