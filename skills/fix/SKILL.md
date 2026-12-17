---
description: Apply Token Doctor's fixes to your Claude Code setup (output limits and CLAUDE.md tips), after you choose which.
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_SKILL_DIR}/../../dist/cli.js" fix --dry-run)
---

# Token Doctor fixes

These are the changes token-doctor suggests for this user's Claude Code setup, based on their last 30 days. Nothing has been changed yet: this is a dry run.

!`node "${CLAUDE_SKILL_DIR}/../../dist/cli.js" fix --dry-run`

## What to do

1. If the output says there is nothing to fix, tell the user that in one line and stop.
2. Otherwise list the numbered changes briefly: for each, its number, what it does and why, in one line, and the file it changes.
3. Ask the user which numbers to apply (all, some or none), with the AskUserQuestion tool if you have it. Do not apply anything they did not choose.
4. Apply only the chosen ones with the Bash tool, passing their numbers:
   `node "${CLAUDE_SKILL_DIR}/../../dist/cli.js" fix --only <numbers, like 1,3>`
5. Report what the command printed, including the backup file it made, and that new sessions pick the changes up. Mention that `npx token-doctor fix --uninstall` removes everything token-doctor added.

The warning before an expired cache comes with this plugin already, so it is not in the list.
