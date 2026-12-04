import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SHUTDOWN_GRACE_MS } from '../src/httpServer.js';

describe('.railway/railway.ts', () => {
  it('drains for longer than the HTTP server grace period, so a restart never cuts a request that would finish', () => {
    const config = readFileSync(join(import.meta.dir, '..', '.railway', 'railway.ts'), 'utf8');
    const match = config.match(/drainingSeconds:\s*(\d+)/);
    expect(match).not.toBeNull();
    expect(Number(match![1]) * 1000).toBeGreaterThan(SHUTDOWN_GRACE_MS);
  });
});
