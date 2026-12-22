---
description: Explain what used up the Claude Code usage limit the user just hit (5-hour or weekly). Reads this computer's Claude Code session logs. Use when the user asks why they hit their limit, why it ran out so fast, or what used it up. For the weekly limit pass --weekly; for an earlier hit pass --back 1, --back 2 and so on.
argument-hint: "[--weekly] [--back 1] [--since 90d] [--redact]"
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/dist/plugin.js" limit*)
---

# What used up the limit

The report below was made by token-doctor from this computer's Claude Code logs. It covers one limit: the use from the start of its window to the moment Claude Code stopped. It ran locally and made no network requests.

!`node "${CLAUDE_PLUGIN_ROOT}/dist/plugin.js" limit $ARGUMENTS`

## What to do

1. Answer in plain words, briefly:
   - One sentence first: what used up the limit, and how much of that was avoidable.
   - Then the biggest one or two causes with their share, and the one change that helps most for each.
   - If the report says how much longer the limit would have lasted, say it, as an estimate.
   - If it says something else probably used the limit too, say so plainly: this computer's logs can't show that use.
2. Shares are of the use logged on this computer in that window. Write "30% of what you used", never "30% of your limit". Do not invent numbers or causes that are not in the report.
3. If no limit was found, say so, and offer `/token-doctor:limit --since 90d` to look further back (`--back` takes a number of limits, not a period), or `/token-doctor:report --since 7d` for usage in general. Suggest those commands exactly as written; the report has no `--weekly`.
