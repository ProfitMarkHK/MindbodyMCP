import fs from 'node:fs';

const NPM_PACKAGE_MANIFEST = '../package.json';
const DESKTOP_EXTENSION_MANIFEST = '../manifest.json';

function versionIn(manifest: string): string | undefined {
  try {
    const { version } = JSON.parse(fs.readFileSync(new URL(manifest, import.meta.url), 'utf8')) as { version?: unknown };
    return typeof version === 'string' && version ? version : undefined;
  } catch {
    return undefined;
  }
}

function unknownVersion(): string {
  console.error('WARNING: no package.json or manifest.json with a version was found beside the server; it reports version "unknown".');
  return 'unknown';
}

export const PACKAGE_VERSION = versionIn(NPM_PACKAGE_MANIFEST) ?? versionIn(DESKTOP_EXTENSION_MANIFEST) ?? unknownVersion();
