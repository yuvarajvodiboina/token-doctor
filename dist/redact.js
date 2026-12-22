/**
 * A copy of the analysis that is safe to share: project folders become "project 1", "project 2"…
 * (numbered by spend), file names become "file 1"…, and command lines are cut to their label.
 */
export function redact(a) {
    const projects = new Map();
    const byProjectSpend = new Map();
    for (const s of a.sessions)
        byProjectSpend.set(s.project, (byProjectSpend.get(s.project) ?? 0) + s.costUsd);
    [...byProjectSpend.entries()].sort((x, y) => y[1] - x[1]).forEach(([p], i) => projects.set(p, `project ${i + 1}`));
    const proj = (p) => projects.get(p) ?? (p ? 'project' : '');
    const files = new Map();
    const file = (f) => {
        if (!files.has(f))
            files.set(f, `file ${files.size + 1}`);
        return files.get(f);
    };
    return {
        ...a,
        sessions: a.sessions.map((s) => ({ ...s, project: proj(s.project), sessionId: '' })),
        groups: a.groups.map((g) => ({
            ...g,
            findings: g.findings.map((f) => {
                const base = { ...f, project: proj(f.project), sessionId: '' };
                if (f.kind === 'repeated_read') {
                    const name = file(f.group);
                    return { ...base, group: name, detail: f.detail.replace(/^.*? read (\d+)×/, `${name} read $1×`) };
                }
                // "npm test: 12.0k tokens, carried 4 more turns — npm test --all ./src" keeps the label only.
                if (f.kind === 'large_output') {
                    // "python3 /Users/me/x.py" → "python3 file", "/opt/me/bin/tool" → "tool".
                    const group = f.group
                        .split(' ')
                        .map((w, i) => (i === 0 ? w.split(/[\\/]/).pop() || w : /[\\/.~]/.test(w) ? 'file' : w))
                        .join(' ');
                    return { ...base, group, detail: `${group}: ${f.detail.replace(/ — .*$/, '').replace(/^.*?: /, '')}` };
                }
                return base;
            }),
        })),
    };
}
