---
description: Show where your Claude Code tokens and usage limits went in the last 30 days, and what to change. Use when the user asks why they hit their usage limit, why a session used so many tokens, what costs the most, or for a token or usage report.
argument-hint: "[--since 7d] [--project name] [--agent claude,codex]"
allowed-tools: Bash(node "${CLAUDE_SKILL_DIR}/../../dist/cli.js" --compare --details --top 5*)
---

# Token Doctor report

The report below was made by token-doctor from this computer's Claude Code logs (and Codex or Gemini CLI logs, if any), for the last 30 days compared with the 30 days before. It ran locally; nothing was sent anywhere.

!`node "${CLAUDE_SKILL_DIR}/../../dist/cli.js" --compare --details --top 5`

## What to do

The user asked with these options: $ARGUMENTS

1. If options were given above (such as `--since 7d`, `--project <name>` or `--agent codex`), run the report again with exactly those options, using the Bash tool:
   `node "${CLAUDE_SKILL_DIR}/../../dist/cli.js" --compare --details --top 5 <the options>`
   Pass only options from this list: `--since`, `--project`, `--agent`, `--plan`, `--top`. Use the new output instead of the one above. With no options, use the report above as it is.
2. Explain the report in plain words, briefly:
   - One sentence first: how much of their usage (or spend) was avoidable, and the biggest cause.
   - Then the top three causes, each with what it means in one line and the one change that helps most, using their own numbers and the commands or files the report names.
   - If the report compares with the period before, say in one line whether things got better or worse.
3. Do not invent numbers or causes that are not in the report. If it says no activity was found, say so and suggest `--since 90d`.
4. End with the two follow-ups, in one line each: `/token-doctor:fix` applies the fixes (it asks first), and `/token-doctor:open` shows the report with charts in the browser.
