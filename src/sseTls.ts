import fs from 'node:fs';
import tls from 'node:tls';
import { errorMessage } from './utils/errors.js';

export interface SseTlsPaths {
  sslCert?: string;
  sslKey?: string;
}

export interface SseTlsMaterial {
  cert: Buffer;
  key: Buffer;
}

function refusal(reason: string): Error {
  return new Error(
    `Refusing to start the SSE transport without TLS: ${reason}. ` +
    'Set both --ssl-cert / MCP_SSL_CERT and --ssl-key / MCP_SSL_KEY to a working pair, or neither to serve plain HTTP.'
  );
}

export function loadSseTls({ sslCert, sslKey }: SseTlsPaths): SseTlsMaterial | undefined {
  if (sslCert === undefined && sslKey === undefined) return undefined;
  if (!sslCert?.trim()) throw refusal('no certificate path was given');
  if (!sslKey?.trim()) throw refusal('no private key path was given');
  try {
    const material = { cert: fs.readFileSync(sslCert), key: fs.readFileSync(sslKey) };
    tls.createSecureContext(material);
    return material;
  } catch (error) {
    throw refusal(`the certificate or key could not be loaded (${errorMessage(error)})`);
  }
}
