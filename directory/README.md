# Token Doctor

Find out **why** Claude Code uses up your tokens or usage limits, and what to change.

Usage trackers tell you how much you used. Token Doctor reads the same local logs and points at the causes: the pause that made the next message re-send the whole conversation, the test log carried through 40 turns, the tool change that rebuilt the cache. It ranks them by cost and gives the fix for each. It can also warn you as it happens.

It is for Claude Code, and needs [Node.js](https://nodejs.org) on your computer (version 22.18 or later recommended).

## What you can do

| Command | What it does |
|---|---|
| `/token-doctor:report` | runs the report and has Claude explain it: how much was avoidable, the top causes, and the one change that helps most for each |
| `/token-doctor:limit` | explains what used up the 5-hour limit you just hit: where it went, how much was avoidable, and about how much longer it would have lasted (`--weekly` for the weekly limit, `--back 1` for the one before) |
| `/token-doctor:open` | opens the same report with charts in your browser |

The report commands take `--since 7d` (or `24h`, `2w`, `2026-12-01`), `--project name`, `--plan api` (dollars instead of shares of your usage) and `--redact` (hide project, file and command names).

A hook also warns you when a session's prompt cache has expired and your message re-sends the whole conversation at full price. It speaks once per pause, only for large conversations, and never stops a message.

While a limit is stopping you, Claude can't answer: `/token-doctor:limit` works once the limit has reset.

## Examples

- "Why did I hit my limit so fast?" Claude looks at the exact window of the limit you just hit and explains what used it up.
- "Where did my tokens go this week?" Claude runs the report for the last 7 days and explains the biggest causes.
- "Which of my commands use the most tokens?" Claude runs the report and names the commands whose output was carried along the longest.
- `/token-doctor:report --since 24h --project my-app` shows where today's usage in one project went.
- `/token-doctor:open --since 2w --redact` opens a two-week report you can share without project, file or command names.

## Privacy: what it reads, writes and sends

The plugin runs on your computer, makes no network requests, and collects nothing for its author.

**Reads**

- Claude Code's session logs in `~/.claude/projects`, only when you run a report: token counts, times, models, when a usage limit was hit and when it resets, project folders, which tools ran and how large their results were, the names of files that were read again, and the start of the command lines behind large results. The text of your messages and Claude's replies are not in the report.
- The current session's log, when you send a message or resume a session: the hook looks up when the last reply came and how many tokens it used. It checks whether your message looks typed or automated and does nothing else with it.
- `~/.claude/settings.json`, to stay quiet if the token-doctor command-line tool has already installed the same warning.
- Whether Claude Code is signed in with a subscription or an API key, to choose between shares and dollars: it checks that a field in `~/.claude.json` or an environment variable is there, and does not use its value.

**Writes**

- `~/.claude/token-doctor/hook-state.json`: the sessions it has already warned about and the time of their last reply, so it warns once. It keeps the newest 200.
- `~/.claude/token-doctor/report.html`, only when you run `/token-doctor:open`; each run replaces the last.

It does not change your settings, your `CLAUDE.md` or how Claude behaves. Delete the `~/.claude/token-doctor` folder to remove everything it wrote.

**Sends:** nothing itself. When you run `/token-doctor:report` or `/token-doctor:limit`, the report text, including project names, file names and the start of command lines, becomes part of your conversation with Claude, like any command output. Add `--redact` to leave the names out.

## How the numbers are worked out

Costs use Anthropic's public API list prices. On a subscription nothing is billed per token, so the report shows each cause as a share of your usage, weighted by those prices, the closest public guide to how plan limits are counted. A cause counts only the avoidable part, such as the difference between re-sending a conversation and reading it from the cache.

## Troubleshooting

- **"No Claude Code activity found":** try a longer period, such as `--since 90d`.
- **A command fails with "node: command not found":** install Node.js, then start a new session. Without Node.js the hook can't run either.
- **No warning after a long break:** the hook stays quiet under 50,000 tokens or about $0.50 of extra cost, and when the cache is still warm.

## Support

Questions, bugs and security reports: [github.com/yuvarajvodiboina/token-doctor/issues](https://github.com/yuvarajvodiboina/token-doctor/issues). The code in `dist` is unminified JavaScript compiled from the TypeScript source in that repository.

## License

MIT
