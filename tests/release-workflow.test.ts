import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

describe('.github/workflows/release.yml', () => {
  it('starts exactly once per release, whether published directly or from a saved draft', () => {
    const source = readFileSync(join(import.meta.dir, '..', '.github', 'workflows', 'release.yml'), 'utf8');
    const workflow = Bun.YAML.parse(source) as { on: { release: { types: string[] } } };
    expect(workflow.on.release.types).toEqual(['published']);
  });
});
