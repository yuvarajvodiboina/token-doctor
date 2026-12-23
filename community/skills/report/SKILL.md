---
description: Explain a token-doctor report that the user has run and that is in the conversation, or give the command to run when there is none yet. Use when the user asks why they hit their Claude Code usage limit, why a session used so many tokens, what costs the most, or for a token or usage report.
argument-hint: "[question or pasted report]"
---

# Token Doctor report

token-doctor is a free command-line tool that ranks why a coding agent's tokens were wasted, and gives a fix for each cause. The user runs it themselves. This skill explains the report it prints.

Do not run token-doctor or any other command for this skill, and do not open the user's session logs. Work only from a report the user has put in the conversation.

## 1. If there is no report in the conversation yet

Give the user the one command that fits their question, then stop and wait for the report:

| They ask | Command |
|---|---|
| Why they hit a limit, or what used it up | `token-doctor limit` (add `--weekly` for the weekly limit, `--back 1` for the one before) |
| Where their tokens went, or what costs the most | `token-doctor --compare --details --top 5` (add `--since 7d` for a week, `--since 24h` for a day, `--project name` for one project) |

Tell them in a few short lines:

- In Claude Code, they can type an exclamation mark and then the command, as in "! token-doctor limit", and the report appears in this conversation. Or they can run it in their own terminal and paste the report here.
- If the command is not found, https://www.npmjs.com/package/token-doctor shows how to get the tool. It needs Node.js 22.18 or later.
- Adding `--redact` hides project, file and command names.

If they would rather not run it, go to step 3.

## 2. Explain the report

For a limit:

- One sentence first: what used up the limit, and how much of that was avoidable. Then the biggest one or two causes and the one change that helps most for each.
- If the report says how much longer the limit would have lasted, say it, as an estimate. If it says something else probably used the limit too, say so: the report can't show that use.
- Shares are of the use logged on this computer in that window. Write "30% of what you used", never "30% of your limit".
- If the report says `Unknown command "limit"`, their version is older than 0.5.0: say in one line that updating token-doctor adds it.

For the general report:

- One sentence first: how much of their usage (or spend) was avoidable, and the biggest cause.
- Then the top three causes, each with what it means in one line and the one change that helps most, using their own numbers and the commands or files the report names. Keep the report's own terms, such as how long a cache lasts.
- Say in one line whether things got better or worse than the period before, if the report compares them.
- If it says no activity was found, say so and suggest adding `--since 90d`.
- The "Next steps" at the end of the report are commands for the user to run. Mention `--open`, which shows the same report with charts in the browser.

Do not invent numbers or causes that are not in the report.

## 3. Without a report

Say clearly that this is general advice and not measured from their usage. Give the causes that fit what they describe, most common first:

| Cause | What happens | What helps |
|---|---|---|
| Cache expired while idle | After a pause longer than the cache lifetime (5 minutes to 1 hour), the next message re-sends the whole conversation at full price | Start a new session for the next task instead of returning to a long one |
| Large command output | A big result stays in the context and is paid for again on every later turn | Show only the end of long output, use quiet flags, or save it to a file and search that |
| Cache rebuilt mid-task | Switching models, or connecting tools and plugins, makes the next message re-send everything | Make those changes between tasks |
| Same file read again | Each copy stays in the context | Read large files in ranges, and don't read an unchanged file twice |
