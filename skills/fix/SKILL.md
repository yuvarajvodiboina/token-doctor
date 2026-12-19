---
description: Apply Token Doctor's fixes to your Claude Code setup (output limits and CLAUDE.md tips), after you choose which.
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_SKILL_DIR}/../../dist/cli.js" fix --plugin --dry-run)
---

# Token Doctor fixes

These are the changes token-doctor suggests for this user's Claude Code setup, based on their last 30 days. Nothing has been changed yet: this is a dry run.

!`node "${CLAUDE_SKILL_DIR}/../../dist/cli.js" fix --plugin --dry-run`

## What to do

1. If the output says there is nothing to fix, tell the user that in one line and stop.
2. Otherwise list the numbered changes briefly: for each, its number, what it does and why, in one line, and the file it changes.
3. Ask the user which ones to apply (all, some or none), with the AskUserQuestion tool if you have it: one option per change, labelled with a short title and no number. Do not apply anything they did not choose.
4. Apply only the chosen ones with the Bash tool, passing their names from the last line of the output above (names, not numbers, so the choice holds even if the list changes):
   `node "${CLAUDE_SKILL_DIR}/../../dist/cli.js" fix --plugin --only <names, like bash_limit,claude_md>`
5. Report what the command printed, including the backup file it made, and that new sessions pick the changes up. Mention that `npx token-doctor fix --uninstall`, run in a terminal, removes everything token-doctor added. If they ask you to undo it instead, confirm first, then run `node "${CLAUDE_SKILL_DIR}/../../dist/cli.js" fix --uninstall --yes` (without `--yes` it needs a terminal to ask).

This plugin already warns before an expired cache, so the list never adds that hook. If it offers to remove the one in settings (`hook_remove`), recommend it: that older hook warns in place of the plugin's own, current one.
