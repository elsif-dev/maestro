import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

export type ServeRecord = { port: number; pid: number; started_at: number; root: string; build?: string };

export function matchesPsServe(line: string, root: string): boolean {
  const foreground = /\/cli\/main\.(?:ts|js) serve --foreground /.exec(line);
  if (foreground) return line.slice(foreground.index + foreground[0].length) === root;
  const match = /\/cli\/main\.(?:ts|js) _(?:serve|proxy) /.exec(line);
  if (!match) return false;
  const rest = line.slice(match.index + match[0].length);
  return rest.startsWith(root + ' ') && /^\d+(?:\s|$)/.test(rest.slice(root.length + 1));
}

export function matchesPsServeHost(line: string, stateDir: string, port: number): boolean {
  const match = /\/(?:src|dist)\/cli\/main\.(?:ts|js) _serve-host /.exec(line);
  return !!match && line.slice(match.index + match[0].length) === `${stateDir} ${port}`;
}

export function ownsServeHostProcess(pid: number, stateDir: string, port: number): boolean {
  if (!existsSync('/proc')) {
    try { return matchesPsServeHost(execFileSync('ps', ['-ww', '-o', 'args=', '-p', String(pid)], { encoding: 'utf8' }).trim(), stateDir, port); }
    catch { return false; }
  }
  try {
    const argv = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
    return /\/(?:src|dist)\/cli\/main\.(?:ts|js)$/.test(argv[1] ?? '') && argv[2] === '_serve-host' &&
      argv[3] === stateDir && argv[4] === String(port);
  } catch { return false; }
}

export function ownsProcess(record: ServeRecord, matches?: (argv: string) => boolean): boolean {
  if (!existsSync('/proc')) {
    try {
      const line = execFileSync('ps', ['-ww', '-o', 'args=', '-p', String(record.pid)], { encoding: 'utf8' }).trim();
      return matches ? matches(line) : matchesPsServe(line, record.root);
    } catch { return false; }
  }
  try {
    const argv = readFileSync(`/proc/${record.pid}/cmdline`, 'utf8').split('\0');
    if (matches) return matches(argv.slice(1).join(' '));
    return /\/(?:src|dist)\/cli\/main\.(?:ts|js)$/.test(argv[1] ?? '') &&
      ((argv[2] === '_serve' || argv[2] === '_proxy') && argv[3] === record.root ||
        argv[2] === 'serve' && argv[3] === '--foreground' && argv[4] === record.root);
  } catch { return false; }
}
