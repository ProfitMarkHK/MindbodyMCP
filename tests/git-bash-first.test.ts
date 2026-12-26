import { describe, expect, it } from 'bun:test';
import { findGitBash } from '../scripts/git-bash.ts';
import { isWslBash } from './support/git-bash-first.ts';

describe('bash choice for script tests on Windows', () => {
  it('replaces the WSL launchers and leaves any other bash alone', () => {
    expect(isWslBash('C:\\Windows\\System32\\bash.exe')).toBe(true);
    expect(isWslBash('C:/Users/x/AppData/Local/Microsoft/WindowsApps/bash.exe')).toBe(true);
    expect(isWslBash('C:\\Program Files\\Git\\usr\\bin\\bash.exe')).toBe(false);
    expect(isWslBash(null)).toBe(false);
  });

  it('finds the Git for Windows bash, never the WSL one', () => {
    const found = findGitBash();
    expect(isWslBash(found ?? null)).toBe(false);
    if (process.platform === 'win32') expect(found).toMatch(/bash\.exe$/);
  });
});
