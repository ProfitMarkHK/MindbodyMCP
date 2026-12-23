import { spawn } from 'node:child_process';

type OpenCommand = readonly [string, ...string[]];

const OPEN_COMMAND: Partial<Record<NodeJS.Platform, OpenCommand>> = {
  darwin: ['open'],
  win32: ['rundll32', 'url.dll,FileProtocolHandler'],
  linux: ['xdg-open'],
};

export function openInDefaultBrowser(
  url: string,
  opener: OpenCommand | undefined = OPEN_COMMAND[process.platform]
): Promise<boolean> {
  if (!opener) return Promise.resolve(false);
  const [command, ...args] = opener;
  return new Promise((resolve) => {
    const child = spawn(command, [...args, url], { stdio: 'ignore', detached: true });
    child.once('error', () => resolve(false));
    child.once('spawn', () => {
      child.unref();
      resolve(true);
    });
  });
}
