---
description: Open the Token Doctor report with charts in the browser (usage per day, waste by cause, worst sessions).
argument-hint: "[--since 7d] [--project name] [--plan api] [--redact]"
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/dist/plugin.js" open*)
---

# Token Doctor report in the browser

!`node "${CLAUDE_PLUGIN_ROOT}/dist/plugin.js" open $ARGUMENTS`

Tell the user in one or two lines that the report has opened in their browser, and give the file path printed above in case it did not open (for example over SSH). It is a single file on their computer; to share it, `/token-doctor:open --redact` hides project, file and command names. Do not summarise the report here: `/token-doctor:report` does that.
