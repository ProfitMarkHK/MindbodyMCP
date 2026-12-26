import { delimiter, dirname } from 'node:path';
import { findGitBash } from '../../scripts/git-bash.ts';

export function isWslBash(bashPath: string | null): boolean {
  return bashPath !== null && /\\(system32|windowsapps)\\/i.test(bashPath.replaceAll('/', '\\'));
}

if (process.platform === 'win32' && isWslBash(Bun.which('bash'))) {
  const gitBash = findGitBash();
  if (gitBash) process.env.PATH = `${dirname(gitBash)}${delimiter}${process.env.PATH ?? ''}`;
}
