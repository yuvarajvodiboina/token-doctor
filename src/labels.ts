import type { ToolUse } from './types.ts';

/**
 * One shell word: quoted strings, $(…), escapes and ordinary characters. The alternatives must not
 * overlap, or a hostile command line could make matching take exponential time.
 */
const WORD = String.raw`(?:"(?:[^"\\]|\\.)*"|'[^']*'|\$\([^()]*\)|\$(?!\()|\\.|[^\s;&|"'$\\])+`;
const END = String.raw`[ \t]*(?:&&|\|\||;|\n|$)`;
/** What comes before the command that matters: comments, cd, settings and variables. */
const LEAD = [
  /^#[^\n]*(\n|$)/,
  /^[({]+\s*/,
  new RegExp(`^(?:cd|pushd)(?:[ \\t]+${WORD})?${END}`),
  new RegExp(`^set[ \\t]+[-+][^\\n;&]*${END}`),
  // NAME=value, alone, before a command or after export. Values can be secrets: never a label.
  new RegExp(`^(?:export[ \\t]+)?(?:[A-Za-z_]\\w*\\+?=(?:${WORD})?[ \\t]*)+(?:&&|\\|\\||;|\\n)?`),
  /^(?:sudo|time|nohup|env|command)[ \t]+/,
  /^timeout[ \t]+(?:-\S+[ \t]+)*[\d.]+[smhd]?[ \t]+/,
];
/** Programs whose first argument says what they do ("git diff", "npm test"). */
const TWO_WORDS = /^(npm|pnpm|yarn|npx|git|cargo|go|python3?|uv|docker|make)$/;
/** Their options that take a separate value, which is not the word to show. */
const TAKES_VALUE = /^(-C|-c|-F|-w|-f|--prefix|--cwd|--dir|--filter|--file|--directory)$/;

const unquote = (w: string): string => w.replace(/["']/g, '');
const base = (w: string): string => w.split(/[\\/]/).pop() ?? '';

/** A shell command from the part that matters on: no comments, cd or variables, whose values can be secrets. */
export function mainCommand(command: string): string {
  let cmd = command.trimStart();
  for (let i = 0; i < 20; i++) {
    const lead = LEAD.map((r) => r.exec(cmd)?.[0]).find((m) => m);
    if (!lead) break;
    cmd = cmd.slice(lead.length).trimStart();
  }
  return cmd;
}

/** The start of a shell command as a short label: "npm test", "git diff", "cat". */
export function commandLabel(command: string): string {
  const cmd = mainCommand(command);
  const words = (new RegExp(`^${WORD}(?:[ \\t]+${WORD})*`).exec(cmd)?.[0].match(new RegExp(WORD, 'g')) ?? []).map(unquote);
  const trim = (w = ''): string => w.replace(/[)}\]]+$/, '');
  const program = trim(base(words[0] ?? ''));
  if (!/^[\w.@+-]+$/.test(program)) return 'shell command';
  if (!TWO_WORDS.test(program)) return program;
  let i = 1;
  // "python3 -c …" runs code, not a file; for the others, options come before the subcommand.
  if (!/^(python3?|uv)$/.test(program)) while (words[i]?.startsWith('-')) i += TAKES_VALUE.test(words[i]!) ? 2 : 1;
  const next = trim(words[i]);
  return /^[\w.@:/\\~][\w.@:/\\~+-]*$/.test(next) ? `${program} ${next}` : program;
}

/** "npm test", "git diff", "Read", "mcp__github__get_file"… */
export const toolLabel = (t: ToolUse | undefined): string => (!t ? 'unknown tool' : t.command ? commandLabel(t.command) : t.name);

/** Well-known programs and agent tools: their names say nothing about whose computer this is. */
const PUBLIC = new Set(
  (
    'awk bash bat brew bun bunx bundle cargo cat chmod chown cmake cmp composer cp curl cut date deno df diff dig dir docker dotnet du echo elixir env eslint export fd ffmpeg ffprobe file find flutter for ' +
    'gcc gem gh git go gradle gradlew grep gunzip gzip head helm hexdump id if ios java javac jest jobs jq kill kubectl ln ls lsof make md5 mix mkdir mongosh mv mvn mvnw mypy mysql nc nl node npm npx nslookup ' +
    'nvidia-smi od open openssl osascript patch perl php ping pip pip3 plutil pnpm pod poetry powershell pre-commit prettier printenv printf ps psql pwd pwsh pytest python python3 rails rake readlink redis-cli rg rm rsync ruby ruff rustc ' +
    'screencapture sed seq sh shasum shellcheck sleep sort sqlite3 ssh stat strings swift tail tar tee terraform test touch tr tree tsc tsx turbo type uname uniq unzip until uv uvx vite vitest wait wc webpack wget which while whoami xargs xcodebuild xcrun yarn yq zip zsh ' +
    // Tools of Codex and Gemini CLI.
    'exec exec_command shell local_shell_call apply_patch update_plan view_image web_search write_stdin run_shell_command read_file read_many_files write_file replace glob search_file_content grep_search list_directory web_fetch google_web_search save_memory tool'
  ).split(' '),
);
/** Subcommands anyone may have; scripts and targets people name themselves are left out. */
const PUBLIC_SECOND = new Set(
  'add apply audit blame branch build check checkout cherry-pick ci clean clippy clone commit compose config create describe dev diff exec fetch fmt format get grep images init inspect install lint list log logs ls ls-files merge mod outdated pack pip ps publish pull push rebase remote reset restore rev-parse rm run show sort-imports stash start status sync tag test tsc typecheck update vet view vitest worktree eslint jest playwright prettier'.split(' '),
);

/** A label that is safe to share: known names stay, everything else becomes "command 1", "command 2"… */
export function publicLabel(label: string, number: (label: string) => string): string {
  // Tools of the agents: WebFetch, mcp__github__get_file.
  if (/^[A-Z][A-Za-z]+$/.test(label) || label.startsWith('mcp__') || label === 'unknown tool' || label === 'shell command') return label;
  const [program = '', ...rest] = label.split(' ');
  if (!PUBLIC.has(program)) return number(label);
  if (!rest.length) return program;
  const next = rest.join(' ');
  return PUBLIC_SECOND.has(next) ? label : /^python3?$/.test(program) ? `${program} file` : program;
}
