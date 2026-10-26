import { spawn } from 'node:child_process';

export type Opener = (url: string) => Promise<boolean>;

export function hasDisplay(env: Record<string, string>, platform: NodeJS.Platform): boolean {
  return platform === 'darwin' || platform === 'win32' || Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
}

export function browserCommand(
  env: Record<string, string>,
  platform: NodeJS.Platform,
  url: string,
): { cmd: string; args: string[] } {
  const browser = env.BROWSER?.split(':').find(entry => entry.trim().length > 0)?.trim();
  if (browser) {
    const [cmd, ...args] = browser.split(/\s+/);
    if (cmd) return { cmd, args: [...args, url] };
  }

  if (platform === 'darwin') return { cmd: 'open', args: [url] };
  if (platform === 'win32') return { cmd: 'cmd', args: ['/c', 'start', '', url] };
  return { cmd: 'xdg-open', args: [url] };
}

export function systemOpener(
  env: Record<string, string>,
  platform: NodeJS.Platform,
  spawnFn: typeof spawn = spawn,
  graceMs = 1000,
): Opener {
  return async url => {
    try {
      const { cmd, args } = browserCommand(env, platform, url);
      return await new Promise<boolean>(resolve => {
        let settled = false;
        let graceTimer: ReturnType<typeof setTimeout> | undefined;
        let child: ReturnType<typeof spawn> | undefined;
        const finish = (result: boolean) => {
          if (settled) return;
          settled = true;
          if (graceTimer !== undefined) clearTimeout(graceTimer);
          resolve(result);
          child?.unref();
        };

        try {
          child = spawnFn(cmd, args, { detached: true, stdio: 'ignore' });
          child.once('error', () => finish(false));
          child.once('close', code => finish(code === 0));
          child.once('spawn', () => {
            graceTimer = setTimeout(() => finish(true), Math.max(0, graceMs));
          });
        } catch {
          finish(false);
        }
      });
    } catch {
      return false;
    }
  };
}
