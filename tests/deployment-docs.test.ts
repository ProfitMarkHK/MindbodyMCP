import { describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { createSseRequestHandler } from '../src/sseServer.js';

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

describe('B019: an SSE endpoint the deployment files name is one the server answers', () => {
  const get = async (path: string): Promise<number> => {
    const { listener } = createSseRequestHandler({
      createMcpServer: () => {
        throw new Error('no session is opened here');
      },
      authToken: undefined,
      dnsRebinding: { enableDnsRebindingProtection: false, allowedHosts: [], allowedOrigins: [] },
      corsOrigin: '*',
      serverName: 'docs-stub',
      serverVersion: '0.0.0',
      log: () => undefined,
    });
    const server = http.createServer(listener);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    try {
      return (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`)).status;
    } finally {
      await new Promise((done) => server.close(done));
    }
  };

  it.each([
    ['docs/SSE_DEPLOYMENT.md', /^\| `(\/\w+)` \| GET \|/gm],
    ['deploy/nginx.conf', /proxy_pass http:\/\/\w+(\/\w+);/g],
    ['deploy/sse-config.json', /"path": "(\/\w+)"/g],
  ])('%s', async (file, pattern) => {
    const paths = [...read(file).matchAll(pattern)].map((match) => match[1]).filter((path) => path !== '/sse');
    expect(paths).toContain('/health');
    for (const path of paths) expect(await get(path), path).toBe(200);
  });
});

describe('B017: the proxies in front of the server leave CORS to it', () => {
  const directives = (file: string): string => read(file).replace(/#.*$/gm, '');

  it('nginx neither adds nor hides an Access-Control header', () => {
    expect(directives('deploy/nginx.conf').match(/^.*Access-Control-.*$/gim) ?? []).toEqual([]);
  });

  it('nginx does not answer OPTIONS itself', () => {
    expect(directives('deploy/nginx.conf').match(/^.*(?:\$request_method|\bOPTIONS\b).*$/gm) ?? []).toEqual([]);
  });

  it('nginx still proxies /sse to the server', () => {
    expect(directives('deploy/nginx.conf')).toMatch(/location \/sse \{[^}]*proxy_pass http:\/\/mindbody_mcp_sse\/sse;/);
  });

  it('the Kubernetes ingress sets no CORS annotation', () => {
    const ingressCors = /^.*(?:ingress\.kubernetes\.io\/[\w-]*cors|Access-Control-).*$/gim;
    expect(directives('deploy/k8s-deployment.yaml').match(ingressCors) ?? []).toEqual([]);
  });
});
