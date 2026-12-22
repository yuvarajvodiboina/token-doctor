import fs from 'node:fs';
import path from 'node:path';
/**
 * Files under dir whose name passes accept, sorted. Symbolic links to files and folders are
 * followed (people link project folders in from elsewhere); each real folder and file counts once,
 * so link loops end.
 */
export function walkFiles(dir, accept) {
    const out = [];
    const dirs = new Set();
    const files = new Set();
    const walk = (d) => {
        let real;
        let entries;
        try {
            real = fs.realpathSync(d);
            if (dirs.has(real))
                return;
            dirs.add(real);
            entries = fs.readdirSync(d, { withFileTypes: true });
        }
        catch {
            return;
        }
        for (const e of entries) {
            const p = path.join(d, e.name);
            let isDir = e.isDirectory();
            let isFile = e.isFile();
            if (e.isSymbolicLink()) {
                try {
                    const st = fs.statSync(p);
                    isDir = st.isDirectory();
                    isFile = st.isFile();
                }
                catch {
                    continue; // a broken link
                }
            }
            if (isDir)
                walk(p);
            else if (isFile && accept(e.name)) {
                let id = p;
                try {
                    id = fs.realpathSync(p);
                }
                catch {
                    // keep the path itself
                }
                if (!files.has(id)) {
                    files.add(id);
                    out.push(p);
                }
            }
        }
    };
    walk(dir);
    return out.sort();
}
/** A UTF-8 byte order mark at the start of a file would make its first line unparseable. */
export const noBom = (s) => (s.charCodeAt(0) === 0xfeff ? s.slice(1) : s);
