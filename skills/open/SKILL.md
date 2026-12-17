---
description: Open the Token Doctor report with charts in the browser (usage per day, waste by cause, worst sessions).
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_SKILL_DIR}/../../dist/cli.js" --compare --open --out *)
---

# Token Doctor report in the browser

!`node "${CLAUDE_SKILL_DIR}/../../dist/cli.js" --compare --open --out "${TMPDIR:-/tmp}/token-doctor-report.html"`

Tell the user in one or two lines that the report has opened in their browser, and give the file path printed above in case it did not open (for example over SSH). It is a single file they can keep or share; for sharing, `npx token-doctor --open --redact` hides project, file and command names. Do not summarise the report here: `/token-doctor:report` does that.
