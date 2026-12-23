#!/usr/bin/env bun
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PACKER = '@anthropic-ai/mcpb@2.1.2';

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(REPO_ROOT, path), 'utf8')) as Record<string, unknown>;
}

export async function stageExtension(directory: string): Promise<{ entry: string; version: string }> {
  const version = String(readJson('package.json').version);
  const built = await Bun.build({
    entrypoints: [join(REPO_ROOT, 'src/extension.ts')],
    target: 'node',
    format: 'esm',
    define: { 'import.meta.main': 'false' },
  });
  if (!built.success) throw new AggregateError(built.logs, 'The extension bundle did not build');
  rmSync(directory, { recursive: true, force: true });
  mkdirSync(join(directory, 'server'), { recursive: true });
  const entry = join(directory, 'server', 'index.mjs');
  writeFileSync(entry, await built.outputs[0].text());
  writeFileSync(
    join(directory, 'manifest.json'),
    `${JSON.stringify({ ...readJson('extension/manifest.json'), version }, null, 2)}\n`
  );
  return { entry, version };
}

function pack(directory: string, output: string): void {
  const packed = Bun.spawnSync([process.execPath, 'x', PACKER, 'pack', directory, output], {
    stdout: 'inherit',
    stderr: 'inherit',
  });
  if (packed.exitCode !== 0) throw new Error(`mcpb pack failed with exit code ${packed.exitCode}`);
}

if (import.meta.main) {
  const staged = join(REPO_ROOT, 'build', 'extension');
  const { version } = await stageExtension(staged);
  const output = join(REPO_ROOT, 'build', `mindbody-read-only-${version}.mcpb`);
  pack(staged, output);
  console.log(`Extension written to ${output}`);
}
