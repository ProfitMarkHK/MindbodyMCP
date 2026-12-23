#!/usr/bin/env node
import { errorMessage } from './utils/errors.js';

export const EXTENSION_FIXED_ENV = {
  MINDBODY_DEPLOYMENT: 'local',
  MINDBODY_CREDENTIAL: 'oauth',
  MINDBODY_OAUTH_REDIRECT_URI: 'https://127.0.0.1:8787/callback',
  MCP_TRANSPORT: 'stdio',
  MCP_READ_ONLY: 'true',
} as const;

async function startExtension(): Promise<void> {
  delete process.env.MINDBODY_AUTH_MODE;
  Object.assign(process.env, EXTENSION_FIXED_ENV);
  process.argv.splice(2);
  const { startServer } = await import('./index.js');
  await startServer();
}

startExtension().catch((error: unknown) => {
  console.error('Fatal error:', errorMessage(error));
  process.exit(1);
});
