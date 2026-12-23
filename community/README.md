# Token Doctor

Find out **why** Claude Code uses up your tokens or usage limits, and what to change.

Usage trackers tell you how much you used. Token Doctor points at the causes: the pause that made the next message re-send the whole conversation, the test log carried through 40 turns, the model switch that rebuilt the cache. You run one command, and Claude explains the report: what used up your limit, how much was avoidable, and what to change.

## How it works

1. Ask Claude why you hit your limit, or where your tokens went. Claude gives you the command that answers it.
2. Run the command. In Claude Code, type `!` and then the command, such as `! token-doctor limit`, and the report appears in your conversation. Or run it in your own terminal and paste the report.
3. Claude explains the report and the changes that help most.

This plugin is a skill: instructions for Claude, with no code of its own. It does not have Claude run anything or open your session logs. The measuring is done by **token-doctor**, a free, open-source command-line tool that you get and run yourself. See [token-doctor on npm](https://www.npmjs.com/package/token-doctor) for how, and [its source on GitHub](https://github.com/yuvarajvodiboina/token-doctor). It needs Node.js 22.18 or later.

Without a report, Claude gives you general advice on the usual causes and says that it isn't measured from your usage.

While a limit is stopping you, Claude can't answer. Ask once the limit has reset, or read the report in your own terminal: it names the causes and a fix for each.

## Examples

- "Why did I hit my limit so fast?" Claude gives you `token-doctor limit`. From the report, it explains what used up the limit you just hit, how much was avoidable, and about how much longer it would have lasted.
- "Where did my tokens go this week?" Claude gives you the command for the last 7 days, then explains the biggest causes in the report.
- "Explain this token-doctor report", with a report pasted in: Claude goes through the top causes and the one change that helps most for each.
- `/token-doctor:report` starts it directly.

## Privacy

- **The plugin** collects nothing, stores nothing and connects to nothing. Claude works only from the report you put in the conversation.
- **The report** then becomes part of your conversation with Claude, like anything else you type or paste. It includes project names, file names and the start of command lines, but not the text of your messages. Add `--redact` to the command to leave the names out.
- **The token-doctor tool**, which you run yourself, reads the session logs that Claude Code, Codex and Gemini CLI keep on your computer: token counts, times, models, when a usage limit was hit and when it resets, project folders, which tools ran and how large their results were, names of files that were read again, and the start of the command lines behind large results. To choose between dollars and shares it checks whether each agent is signed in with a subscription or an API key. It makes no network requests, and the commands above write no files.

## Troubleshooting

- **"command not found":** token-doctor is a separate tool that this plugin does not include or install. See "How it works" above.
- **"No activity found":** try a longer period, such as `--since 90d`.

## Support

Questions, bugs and security reports: [github.com/yuvarajvodiboina/token-doctor/issues](https://github.com/yuvarajvodiboina/token-doctor/issues)

## License

MIT
