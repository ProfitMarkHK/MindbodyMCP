import { describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const REPO_ROOT = resolve(__dirname, '..');
const read = (path: string): string => readFileSync(join(REPO_ROOT, path), 'utf8');

function sourceText(directory: string): string {
  return readdirSync(join(REPO_ROOT, directory), { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.ts'))
    .map((name) => read(join(directory, name)))
    .join('\n');
}

describe('B002: a setting the example files offer is one the code reads', () => {
  const code = sourceText('src') + sourceText('scripts');

  it.each(['.env.example', 'docs/CONFIGURATION.md', 'docker-compose.yml', 'deploy/k8s-deployment.yaml'])('%s', (file) => {
    const offered = [...read(file).matchAll(/^(?:# ?)?\s*([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\s*[:=]/gm)].map((match) => match[1]);
    expect(offered).toContain('MINDBODY_API_URL');
    expect(offered.filter((name) => !new RegExp(`\\b${name}\\b`).test(code))).toEqual([]);
  });
});
