# Token Doctor

Find out **why** Claude Code uses up your tokens or usage limits, and what to change.

Usage trackers tell you how much you used. Token Doctor points at the causes: the pause that made the next message re-send the whole conversation, the test log carried through 40 turns, the model switch that rebuilt the cache. Ask Claude why you hit your limit, and it explains what used up that one window, how much was avoidable, and what to change.

## What you need

This plugin is a skill: instructions for Claude, with no code of its own. The measuring is done by **token-doctor**, a free, open-source command-line tool that you install separately. See [token-doctor on npm](https://www.npmjs.com/package/token-doctor) for how to install it, and [its source on GitHub](https://github.com/yuvarajvodiboina/token-doctor). It needs Node.js 22.18 or later.

Without the tool, Claude gives you general advice on the usual causes and says that it isn't measured from your logs. The plugin never installs anything.

It is made for Claude Code, where Claude can run the tool on your computer.

While a limit is stopping you, Claude can't answer. Ask once the limit has reset, or run the tool in your own terminal.

## Examples

- "Why did I hit my limit so fast?" Claude looks at the exact window of the limit you just hit: what used it up, how much was avoidable, and about how much longer it would have lasted.
- "Where did my tokens go this week?" Claude runs the report for the last 7 days and explains the biggest causes.
- "Which of my commands use the most tokens?" Claude names the commands whose output was carried along the longest.
- `/token-doctor:report --since 24h --project my-app` shows where today's usage in one project went.

You can add `--since` (such as `7d`, `24h` or `2026-12-01`), `--project name`, `--plan api` for dollars instead of shares of your usage, and `--redact` to hide project, file and command names.

## Privacy

- **The plugin** collects nothing, stores nothing and connects to nothing.
- **The token-doctor tool**, when you let Claude run it, reads the session logs that Claude Code, Codex and Gemini CLI keep on your computer: token counts, times, models, when a usage limit was hit and when it resets, project folders, which tools ran and how large their results were, names of files that were read again, and the start of the command lines behind large results. To choose between dollars and shares it checks whether each agent is signed in with a subscription or an API key. The skill runs it in read-only mode, so it writes no files, and it makes no network requests.
- **The report** becomes part of your conversation with Claude, like any command output, including project names, file names and the start of command lines. The text of your messages is not in it. Add `--redact` to leave the names out.

Claude Code asks before it runs the command, unless you have allowed it.

## Troubleshooting

- **"command not found":** install token-doctor as described above, then start a new session.
- **"No activity found":** try a longer period, such as `--since 90d`.

## Support

Questions, bugs and security reports: [github.com/yuvarajvodiboina/token-doctor/issues](https://github.com/yuvarajvodiboina/token-doctor/issues)

## License

MIT
