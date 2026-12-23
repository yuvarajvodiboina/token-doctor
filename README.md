# token-doctor

Find out **why** your AI coding agent burns tokens, and what to change.

```bash
npx token-doctor
```

Or inside Claude Code, as a [plugin](#claude-code-plugin):

```
/plugin marketplace add yuvarajvodiboina/token-doctor
/plugin install token-doctor@token-doctor
```

Free, open source, and fully local: nothing is sent anywhere.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/yuvarajvodiboina/token-doctor/main/docs/report-dark.png">
    <img alt="token-doctor's browser report: spend per day with the avoidable part, waste by cause, and the fix for each" src="https://raw.githubusercontent.com/yuvarajvodiboina/token-doctor/main/docs/report-light.png" width="760">
  </picture>
  <br><sub>The browser report (<code>npx token-doctor --open</code>), on made-up demo logs.</sub>
</p>

Usage trackers tell you how much you spent. `token-doctor` reads the same local logs of **Claude Code, Codex and Gemini CLI** and points at the causes: the turn where the prompt cache broke, the test log carried through 40 turns, the pause that made the next turn re-send everything. It ranks each cause by cost and gives the fix, and it can warn you before the expensive turn happens.

```
$ npx token-doctor --since 7d --compare
Token Doctor · Claude Code + Codex · 12 sessions · Dec 8 – Dec 14
Spend $96.40 at API prices · 240.1M tokens · cache hit 96%
Claude Code $81.20 · Codex $15.20
vs the 7d before: spend $88.10 → $96.40 (+9%) · waste 31% → 23% of spend · ≈ $7.71 saved by better habits

Top waste  $21.70 · 23% of spend

1  Cache expired while idle  $12.80 (was $17.90, -28%)  18× in 7 sessions · 1.6M tokens
   The cache expires after 5 minutes to 1 hour without use, depending on the agent. The first turn
   after a longer pause re-sends the whole conversation at full price.
   Fix: After a long break, start a new session for the next task instead of continuing a long one.

2  Large tool output carried forward  $6.10 (was $7.40, -18%)  64× in 9 sessions · 310.2k tokens
   Big command or tool results stay in the context and are paid for again on every later turn.
   · npm test ×21 · 142.0k tokens · $2.90
   · cat ×17 · 88.4k tokens · $1.70
   · git diff ×9 · 41.3k tokens · $0.80
   Fix: Trim output at the source: tail -n 50, quiet flags (-q, --silent), or redirect to a file and grep it.

3  Cache rebuilt: tool list changed  $2.80 (was $1.90, +47%)  4× in 3 sessions · 359.0k tokens
   Tools sit at the very start of the request; adding or removing one rewrites the whole conversation.
   Fix: Connect or disconnect MCP servers and plugins before starting a task, not in the middle of one.

Next steps
  npx token-doctor fix        apply these fixes to Claude Code (asks before each change)
  npx token-doctor limit      what used up the last plan limit you hit
  npx token-doctor --open     the same report with charts, in your browser
  npx token-doctor --details  the costliest examples of each cause
```

<sub>Example output with illustrative numbers.</sub>

### On a subscription

On Claude Pro or Max, a ChatGPT plan or a Google account, nothing is billed per token, so dollars would mislead. token-doctor notices from your agent's login that you are on a subscription and shows each cause as a **share of your usage**: what it takes out of your plan's limits.

```
Usage 240.1M tokens · cache hit 96% · subscription (≈ $96 if billed at API prices)

Avoidable usage  23% of your usage went here (≈ $21.70 at API prices)

1  Cache expired while idle  13% of usage (was 20%)  18× in 7 sessions · 1.6M tokens
```

Shares are weighted by API list prices, the closest public guide to how plan limits are counted. Use `--plan api` or `--plan subscription` to choose yourself.

### Why did I hit my limit?

`token-doctor limit` looks at the exact window of the last limit Claude Code stopped you at, 5-hour or weekly, and explains what used it up:

```
$ npx token-doctor limit
Token Doctor · what used up your 5-hour limit
Hit Dec 11, 15:40 · 2h 40m into a window that opened 13:00 · reset 18:00
100% below = the Claude Code use logged on this computer in that window, not your plan's limit

Where it went
   41%  web-app · 14:10 – 15:40 · 96 turns · up to 310.2k tokens of context
   35%  api · 13:04 – 15:22 · 120 turns · up to 184.0k tokens of context
   24%  3 other sessions
  By type: 46% re-reading the conversation on each turn · 41% new or re-sent content · 13% Claude's replies

Avoidable  30% of what you used
   24%  Cache expired while idle · 3×
        - 14:10 · web-app · 270.0k tokens rewritten after a 15 hour pause · 11% of use
        Fix: After a long break, start a new session for the next task instead of continuing a long one.
  6.0%  Large tool output carried forward · 21×
        ...
Without that, at the same pace, the limit would have lasted about 1h 7m longer.
```

<sub>Example output with illustrative numbers.</sub>

It also says when something else may have used the limit too (Claude chat, another computer): when the window opened well before your first Claude Code turn, or when you logged much less than you usually do before hitting it. `--weekly` looks at the weekly limit, `--back 1` at the one before.

While a limit is stopping you, Claude can't answer, so run it in a terminal; `/token-doctor:limit` in the [plugin](#claude-code-plugin) works again once the limit has reset.

### Where you see the results

| Where | How |
|---|---|
| Terminal | `npx token-doctor`: the ranked causes and fixes, as above |
| Browser | `npx token-doctor --open`: a page with charts (usage per day, waste by cause, worst sessions) that works on a phone and in dark mode; `--redact` hides names for sharing |
| Inside Claude Code | with the [plugin](#claude-code-plugin), `/token-doctor:report` explains the report in the chat; the plugin (or `token-doctor fix`) also warns in the session when a message is about to re-send an expired cache |
| CI | `token-doctor check` fails a job over a budget and writes a GitHub job summary |
| Scripts | `--json` for everything, machine-readable |

Everything runs locally. Nothing is sent anywhere.

## Quick start

```
npx token-doctor                      # what went wrong in the last 30 days
npx token-doctor --since 7d --compare # this week against last week
npx token-doctor limit                # what used up the last limit you hit
npx token-doctor --open               # the same report with charts, in your browser
npx token-doctor fix                  # apply the fixes to your Claude Code setup
```

Requires Node 22.18 or later. `npm install -g token-doctor` makes it, and the hook below, start faster.

## Claude Code plugin

To use it without leaving Claude Code, add the plugin. In a Claude Code session:

```
/plugin marketplace add yuvarajvodiboina/token-doctor
/plugin install token-doctor@token-doctor
```

| Command | What it does |
|---|---|
| `/token-doctor:report` | runs the report and explains it in the chat: how much was avoidable, the top causes and the one change that helps most for each. Takes the report's options, like `/token-doctor:report --since 7d`. Claude also offers it when you ask where your usage goes (Claude Code asks you once before it runs) |
| `/token-doctor:limit` | explains what used up the limit you just hit; `--weekly` for the weekly one. Claude also offers it when you ask why you hit your limit |
| `/token-doctor:open` | opens the report with charts in your browser |
| `/token-doctor:fix` | lists the fixes for your setup, asks which to apply, and applies only those |

The plugin includes the live warning hook, so you don't need `token-doctor fix` for it. If `fix` installed the hook earlier, the plugin's copy stays quiet so warnings never show twice, and `/token-doctor:fix` offers to remove the older one so the plugin's current version does the warning. The plugin still needs Node 22.18 or later; without Node, its hook does nothing.

## Commands

### `token-doctor` (report)

Ranks the causes of waste by cost, with a fix for each.

| Option | |
|---|---|
| `--since 7d` | `24h`, `2w`, `90d`, a date like `2026-12-01` (local midnight) or a time like `2026-12-01T09:00` (default `30d`) |
| `--agent claude,codex` | which agents to read: `claude`, `codex`, `gemini` (default: all found) |
| `--project <text>` | only sessions whose project path contains the text |
| `--compare` | compare with the period of the same length before: spend, waste share, each cause, and what better habits saved |
| `--details` | the costliest examples of each cause, with time and project |
| `--open` | write the HTML report and open it in your browser |
| `--html [--out file]` | write a self-contained HTML report without opening it: daily spend with waste, waste by cause, fixes, worst sessions; light and dark |
| `--temp` | write the HTML report to your temp folder instead of the current one |
| `--read-only` | refuse every option that writes a file (the Claude Code plugin runs the report this way) |
| `--plan auto` | `subscription` shows shares of your usage, `api` shows dollars; `auto` (default) reads which from your agent's login |
| `--redact` | hide project, file and command names, for screenshots and sharing. Names of well-known programs (`npm test`, `git diff`) and of tools (`WebFetch`, MCP tools) stay |
| `--json` | everything, machine-readable |
| `--top 5`, `--min-output 2000` | how many causes to show; tokens at which a tool result counts as large |
| `--dir`, `--codex-dir`, `--gemini-dir` | log locations, if not the defaults (`CLAUDE_CONFIG_DIR`, `CODEX_HOME` and `GEMINI_CLI_HOME` are respected) |

### `token-doctor limit`

Explains one Claude Code plan limit. Claude Code logs each limit with its reset time, which gives the window it counted: 5 hours, or 7 days for a weekly limit.

| Option | |
|---|---|
| `--weekly` | only weekly limits |
| `--back 1` | the limit before the latest one; `2` for the one before that, and so on |
| `--since 90d` | how far back to look for limits (default `30d`) |
| `--redact`, `--json`, `--dir`, `--min-output` | as above |

- Only use inside the window counts, up to the moment of the limit. A large output that arrived earlier counts only for the turns it was carried through inside the window.
- "How much longer" is an estimate: the avoidable share, at the pace of the rest of the window.
- "What you usually log" is the median of your other limits of the same kind with much the same mix of models, and needs at least three. Some models seem to use up a limit faster than their price suggests, so windows on different models aren't compared.
- Use on other devices, in Claude chat or in Claude Code on the web is not in these logs, so shares are of what this computer logged, never of the plan's limit itself.

### `token-doctor fix`

Looks at your last 30 days of Claude Code use and offers changes to your user-level setup, one by one, showing exactly what it will write:

1. **The live warning hook** (below), in `~/.claude/settings.json`.
2. **Output limits**, if large output cost you money: `BASH_MAX_OUTPUT_LENGTH=15000` and `MAX_MCP_OUTPUT_TOKENS=10000` in the settings' `env`.
3. **Token-hygiene instructions** in `~/.claude/CLAUDE.md`, picked from what it found, between markers so the rest of the file is untouched.

Every changed file is backed up first (`settings.json.token-doctor-backup-…`) and written atomically, through symlinks and with its permissions kept. A settings file that isn't valid JSON, or whose `hooks` or `env` it would have to overwrite, is never touched. Running `fix` after an upgrade offers to update the installed hook. `--dry-run` previews, `--yes` applies without asking, `--only 1,3` (or names such as `--only hook,claude_md`, listed at the end of a dry run) applies just those changes, `--block` installs the hook in blocking mode, and `fix --uninstall` removes everything it added (output limits only if you haven't changed them since).

### `token-doctor hook`

A [Claude Code hook](https://code.claude.com/docs/en/hooks) that speaks up **before** the most common waste: continuing a session whose prompt cache has expired, which re-sends the whole conversation at full price.

```
Token Doctor: this session's prompt cache has expired (idle 3 hours), so your next message
re-sends 323k tokens (about $2.52 more than with a warm cache). For a new task, a new
session is cheaper.
```

- On `SessionStart` (resume or fork) it warns, using Claude Code's own cache estimate when given.
- On `UserPromptSubmit` it warns if it hasn't already. With `--block` it stays quiet on resume and instead stops the first typed message once: send it again to go ahead.
- It reports each idle gap once, ignores automated prompts, stays quiet under 50k tokens or $0.50 (`--min-tokens`, `--min-usd`), reads only the end of the transcript, and never fails a prompt: any error means silence.

`token-doctor fix` installs it. To do it by hand, add this to `~/.claude/settings.json`:

```json
{
  "hooks": {
    "SessionStart": [{ "matcher": "resume|fork", "hooks": [{ "type": "command", "command": "token-doctor hook", "timeout": 10 }] }],
    "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "token-doctor hook", "timeout": 10 }] }]
  }
}
```

### `token-doctor check`

Fails when spend or waste goes over a budget: for a weekly team check, a pre-push hook, or a CI job that runs an agent (such as Claude Code in GitHub Actions).

```
token-doctor check --since 7d --max-spend 300 --max-waste 20%
PASS  Spend in the last 7d: $214.50 (limit $300.00)
FAIL  Waste share in the last 7d: 23.4% (limit 20.0%)
```

`--max-waste` takes a share (`20%`) or dollars (`50`). `--format github` prints workflow annotations and adds a table to the job summary; `--format json` is for scripts. Exit codes: 0 within budget, 1 over budget, 2 bad input.

## Supported agents

| Agent | Logs read | Notes |
|---|---|---|
| Claude Code | `~/.claude/projects/**/*.jsonl`, subagents included | Cache-miss reasons come from Claude Code's own diagnostics when recorded |
| Codex CLI and desktop | `~/.codex/sessions` and `archived_sessions`, plain or `.zst` | Usage per response from `token_usage_record` (older logs: `token_count`); forked threads counted once |
| Gemini CLI | `~/.gemini/tmp/*/chats/**/*.jsonl` (and legacy `.json`) | Experimental. Gemini stores only a hash of the project folder; it is matched against folders seen in other logs and the current folder |

## What it detects

| Detector | Signal in the logs | Cost counted |
|---|---|---|
| Cache rebuilt | Cache reads collapse and most of the prompt is paid at full price again. The cause comes from Claude Code's cache diagnostics when recorded (`system_changed`, `tools_changed`, `messages_changed`, `model_changed`); otherwise a model or version switch is inferred. | Tokens re-sent × (uncached price − cache read price) |
| Cache expired while idle | The same, after a pause longer than the cache lifetime: 5 minutes or 1 hour on Anthropic (from the TTL the previous turn wrote), about 30 minutes on OpenAI, 5 minutes on Google | Same |
| Large tool output | A tool result of 2,000+ tokens, measured from the context growth between turns | The part above 2,000 tokens: one write plus a cache read on every later turn until compaction |
| Same file read again | A read of a file already read, with no edit and no shell command naming it in between. Images and PDFs reset on any shell command, since scripts often regenerate them. | Carry cost of the extra copy |

## How the numbers are worked out

- Claude Code writes one log line per content block and repeats the usage on each, and resumed sessions copy earlier history into a new file, sometimes with the usage zeroed. Calls are counted once by message id (response id for Codex), across all files, using the copy with the full usage.
- Prices are first-party API list prices from Anthropic, OpenAI and Google (standard tier, read December 2026), including OpenAI's long-context rate above 272K tokens, Gemini's above 200K, and dated price changes. Anthropic cache writes cost 1.25× (5 minutes) or 2× (1 hour) the input price, and fast mode doubles every rate. Models without a known price are listed as unpriced, not guessed.
- On a subscription nothing is billed per token, so the report shows shares of usage instead (see [On a subscription](#on-a-subscription)). To tell, it checks only whether a login field is present (Claude Code's `oauthAccount`, Codex's `auth_mode`, Gemini CLI's auth type), never a token or account detail, and an API key in the environment means API.
- Checked against Claude Code's own per-session cost records, session totals come out 1–8% lower, most likely because background requests such as compaction summaries never appear in the transcript.
- `--compare` judges habits by **waste as a share of spend**, so a quieter week isn't mistaken for a better one. "Saved" is what this period would have cost at the previous period's waste share, minus what it did cost.

## Development

```
npm install
npm test           # node --test, no build needed (Node runs the TypeScript directly)
npm run typecheck
npm run build      # emits dist/ for publishing
node src/cli.ts --since 7d
```

`node scripts/build-directory.mjs <folder>` builds the smaller edition for Anthropic's plugin directory from `directory/` and `src/plugin.ts`: the reports and the warning only, for Claude Code only, without `fix`. The directory takes hooks and scripts only from Verified organizations, so that edition can't be listed yet (the `claude-directory` branch holds a build of it). `community/` is the text-only edition for everyone else: a skill that gives you the `token-doctor` command to run and explains the report. Claude runs nothing itself in that edition.

`test/golden.test.ts` runs fixed logs for all three agents (`test/fixtures/golden`) through every output and compares the result with the files in `test/golden/`. After a change that is meant to alter the output, check the numbers, then refresh them with `UPDATE_GOLDEN=1 npm test`.

The README screenshots come from made-up logs: `node test/demo-make.ts <dir>` writes a week of them, and its header shows the command that renders the report.

## Roadmap

- OpenCode and Cursor log readers
- Loop detection and tool-schema / memory-file bloat
- Local proxy mode that diffs consecutive requests to pinpoint a cache break exactly
- Session replay in the HTML report

## License

MIT
