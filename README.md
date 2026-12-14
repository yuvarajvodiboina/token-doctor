# token-doctor

Find out **why** your AI coding agent burns tokens, and what to change.

Usage trackers tell you how much you spent. `token-doctor` reads the same local logs and points at the causes: the turn where the prompt cache broke, the test log carried through 40 turns, the pause that made the next turn re-send everything. It ranks each cause by cost and gives the fix.

```
$ npx token-doctor --since 7d
Token Doctor · Claude Code · 12 sessions · Dec 8 – Dec 14
Spend $96.40 API-equivalent · 240.1M tokens · cache hit 96%

Top waste  $21.70 · 23% of spend

1  Cache expired while idle  $12.80  18× in 7 sessions · 1.6M tokens
   The cache lives 1 hour after its last use. The first turn after a longer pause
   re-sends the whole conversation at write price.
   Fix: After a long break, start a new session for the next task instead of continuing a long one.

2  Large tool output carried forward  $6.10  64× in 9 sessions · 310.2k tokens
   Big command or tool results stay in the context and are paid for again on every later turn.
   · npm test ×21 · 142.0k tokens · $2.90
   · cat ×17 · 88.4k tokens · $1.70
   · git diff ×9 · 41.3k tokens · $0.80
   Fix: Trim output at the source: tail -n 50, quiet flags (-q, --silent), or redirect to a file and grep it.

3  Cache rebuilt: tool list changed  $2.80  4× in 3 sessions · 359.0k tokens
   Tools sit at the very start of the request; adding or removing one rewrites the whole conversation.
   Fix: Connect or disconnect MCP servers and plugins before starting a task, not in the middle of one.
```

<sub>Example output with illustrative numbers.</sub>

Everything runs locally. Nothing is sent anywhere.

## Usage

```
token-doctor [--since 7d|24h|2026-12-01] [--project <text>] [--top 5] [--details] [--json]
             [--min-output 2000] [--dir ~/.claude/projects]
```

- `--details` lists the biggest examples for each item, with time and project.
- `--json` prints every finding for scripts and dashboards.
- `CLAUDE_CONFIG_DIR` is respected when `--dir` is not given.

Requires Node 22.18 or later.

## What it detects

| Detector | Signal in the logs | Cost counted |
|---|---|---|
| Cache rebuilt | Cache reads collapse and most of the prefix is written again. The cause comes from Claude Code's own cache diagnostics when recorded (`system_changed`, `tools_changed`, `messages_changed`, `model_changed`); otherwise a model or version switch is inferred. | Rewritten tokens × (write price − read price) |
| Cache expired while idle | Same rewrite, after a pause longer than the entry's lifetime (5 minutes or 1 hour, read from the TTL the previous turn wrote) | Same |
| Large tool output | A tool result of 2,000+ tokens, measured from the context growth between turns | One cache write plus a cache read on every later turn until compaction |
| Same file read again | A `Read` of a file already read, with no edit and no shell command naming it in between. Images and PDFs reset on any shell command, since scripts often regenerate them. | Same carry cost |

## How the numbers are worked out

- Claude Code writes one log line per content block and repeats the usage on each, and resumed sessions copy earlier history into a new file. Calls are therefore counted once by message id, across all files.
- Prices are Anthropic API list prices, with 1.25× (5-minute) and 2× (1-hour) cache-write multipliers. On a subscription the dollars aren't billed. They show relative weight: what drains your usage limits fastest.
- Checked against Claude Code's own per-session cost records, session totals come out 1–8% lower. That's most likely because background requests, such as compaction summaries, never appear in the transcript.
- Tool result sizes come from the measured growth of the context between two turns. Parallel results split that growth by their text length.

## Development

```
npm install
npm test           # node --test, no build needed (Node runs the TypeScript directly)
npm run typecheck
npm run build      # emits dist/ for publishing
node src/cli.ts --since 7d
```

## Roadmap

- Codex, Gemini CLI and OpenCode log parsers
- Loop detection and tool-schema / memory-file bloat
- Local proxy mode that diffs consecutive requests to pinpoint a cache break exactly
- Budget warnings through Claude Code hooks
- HTML report and session replay

## License

MIT
