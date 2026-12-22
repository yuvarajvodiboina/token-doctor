import { spawn } from 'node:child_process';

/** Open a file in the default browser; quietly does nothing where there is none. */
export function openFile(file: string): void {
  const [cmd, args] =
    process.platform === 'darwin' ? ['open', [file]] : process.platform === 'win32' ? ['explorer', [file]] : ['xdg-open', [file]];
  spawn(cmd as string, args as string[], { detached: true, stdio: 'ignore' })
    .on('error', () => {})
    .unref();
}
