---
description: Show where your Claude Code tokens and usage limits went in the last 30 days, and what to change. Use when the user asks why they hit their usage limit, why a session used so many tokens, what costs the most, or for a token or usage report. When they name a period, pass it as an argument, like --since 7d for this week or --since 24h for today.
argument-hint: "[--since 7d] [--project name] [--agent claude,codex] [--plan api]"
allowed-tools: Bash(node "${CLAUDE_SKILL_DIR}/../../dist/cli.js" --read-only --compare --details --top 5*)
---

# Token Doctor report

The report below was made by token-doctor from this computer's Claude Code logs (and Codex or Gemini CLI logs, if any), compared with the period of the same length before. By default it covers the last 30 days. It ran locally; nothing was sent anywhere.

!`node "${CLAUDE_SKILL_DIR}/../../dist/cli.js" --read-only --compare --details --top 5 $ARGUMENTS`

## What to do

1. Explain the report in plain words, briefly:
   - One sentence first: how much of their usage (or spend) was avoidable, and the biggest cause.
   - Then the top three causes, each with what it means in one line, in the report's own terms (don't simplify details such as how long a cache lasts), and the one change that helps most, using their own numbers and the commands or files the report names.
   - If the report compares with the period before, say in one line whether things got better or worse.
2. Do not invent numbers or causes that are not in the report. If it says no activity was found, say so and suggest `--since 90d`.
3. End with the two follow-ups, in one line each: `/token-doctor:fix` applies the fixes (it asks first), and `/token-doctor:open` shows the report with charts in the browser.
