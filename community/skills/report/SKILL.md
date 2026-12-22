---
description: Explain where the user's Claude Code tokens and usage limits went and what to change, using the token-doctor command-line tool if it is installed. Use when the user asks why they hit their usage limit, why a session used so many tokens, what costs the most, or for a token or usage report.
argument-hint: "[--since 7d] [--project name] [--plan api] [--redact]"
---

# Token Doctor report

token-doctor is a command-line tool that reads the coding agent logs on the user's own computer, ranks why tokens were wasted, and gives a fix for each cause. It makes no network requests. This skill runs it and explains the result.

## 1. Get the report

Run this with the Bash tool, adding the options the user gave:

```
token-doctor --read-only --compare --details --top 5
```

- It covers the last 30 days. Add `--since 7d` for this week, `--since 24h` for today, or another period the user names.
- `--project name` keeps one project, `--plan api` shows dollars instead of shares of usage, and `--redact` hides project, file and command names.
- The user may be asked to allow the command. If they decline, go to step 3 without the report.

If the command is not found, tell the user in one line that a measured report needs the free token-doctor tool, that https://www.npmjs.com/package/token-doctor shows how to install it, and that it needs Node.js 22.18 or later. Do not install it for them. Then go to step 3.

## 2. Explain it

- One sentence first: how much of their usage (or spend) was avoidable, and the biggest cause.
- Then the top three causes, each with what it means in one line and the one change that helps most, using their own numbers and the commands or files the report names. Keep the report's own terms, such as how long a cache lasts.
- Say in one line whether things got better or worse than the period before, if there was any activity in it.
- Do not invent numbers or causes that are not in the report. If it says no activity was found, say so and suggest `--since 90d`.
- The "Next steps" at the end of the report are commands for the user's own terminal. Mention `token-doctor --open`, which shows the same report with charts in the browser. Do not run them.

## 3. Without a report

Say clearly that this is general advice and not measured from their logs. Give the causes that fit what they describe, most common first:

| Cause | What happens | What helps |
|---|---|---|
| Cache expired while idle | After a pause longer than the cache lifetime (5 minutes to 1 hour), the next message re-sends the whole conversation at full price | Start a new session for the next task instead of returning to a long one |
| Large command output | A big result stays in the context and is paid for again on every later turn | Show only the end of long output, use quiet flags, or save it to a file and search that |
| Cache rebuilt mid-task | Switching models, or connecting tools and plugins, makes the next message re-send everything | Make those changes between tasks |
| Same file read again | Each copy stays in the context | Read large files in ranges, and don't read an unchanged file twice |
