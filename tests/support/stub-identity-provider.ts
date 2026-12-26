import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { STAFF_USER_TYPE, codeHash } from '../../src/api/oauthSignIn.js';

export const SITE = '-99';
export const CLIENT_ID = 'stub-web-client';

const encodePart = (value: Record<string, unknown>): string =>
  Buffer.from(JSON.stringify(value)).toString('base64url');

export const encodeJwt = (claims: Record<string, unknown>): string =>
  `${encodePart({ alg: 'none', typ: 'JWT' })}.${encodePart(claims)}.stub-signature`;

export const staffClaims = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  UserType: STAFF_USER_TYPE,
  SubscriberId: SITE,
  sub: 'staff-sub-1',
  ...overrides,
});

export const signingKeys = await generateKeyPair('RS256');
export const strangerKeys = await generateKeyPair('RS256');
export const idTokenKeys = createLocalJWKSet({
  keys: [{ ...(await exportJWK(signingKeys.publicKey)), alg: 'RS256', kid: 'stub-key' }],
});

export async function signIdToken(claims: Record<string, unknown>, key: CryptoKey = signingKeys.privateKey): Promise<string> {
  const present = Object.fromEntries(Object.entries(claims).filter(([, value]) => value !== undefined));
  return new SignJWT(present).setProtectedHeader({ alg: 'RS256', kid: 'stub-key' }).sign(key);
}

export interface IdTokenOptions {
  claims?: Record<string, unknown>;
  key?: CryptoKey;
}

export interface IdpAnswer {
  status: number;
  body: unknown;
}

export interface StubIdentityProvider {
  url: string;
  tokenRequests: Record<string, string>[];
  userinfoRequests: () => number;
  respond: (answer: (fields: Record<string, string>) => IdpAnswer) => void;
  stop: () => Promise<void>;
}

export function tokenAnswer(claims: Record<string, unknown>, overrides: Record<string, unknown> = {}): IdpAnswer {
  return {
    status: 200,
    body: {
      access_token: encodeJwt(claims),
      refresh_token: 'stub-refresh-token',
      expires_in: 3600,
      token_type: 'Bearer',
      ...overrides,
    },
  };
}

export async function startIdentityProvider(): Promise<StubIdentityProvider> {
  const tokenRequests: Record<string, string>[] = [];
  let userinfoRequests = 0;
  let responder: (fields: Record<string, string>) => IdpAnswer = () => ({ status: 200, body: {} });
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const path = new URL(req.url ?? '/', 'http://localhost').pathname;
      if (path === '/connect/token' && req.method === 'POST') {
        const fields = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString('utf8')));
        tokenRequests.push(fields);
        const answer = responder(fields);
        res.writeHead(answer.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(answer.body));
        return;
      }
      if (path === '/connect/userinfo') userinfoRequests += 1;
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    tokenRequests,
    userinfoRequests: () => userinfoRequests,
    respond: (answer) => {
      responder = answer;
    },
    stop: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export async function idpResponse(
  idp: Pick<StubIdentityProvider, 'url'>,
  authorize: URL,
  code: string,
  options: IdTokenOptions = {}
): Promise<URLSearchParams> {
  const now = Math.floor(Date.now() / 1000);
  const idToken = await signIdToken(
    {
      iss: idp.url,
      aud: CLIENT_ID,
      sub: 'staff-sub-1',
      nonce: authorize.searchParams.get('nonce'),
      c_hash: codeHash(code),
      iat: now,
      exp: now + 300,
      ...options.claims,
    },
    options.key
  );
  return new URLSearchParams({
    code,
    id_token: idToken,
    state: authorize.searchParams.get('state')!,
    session_state: 'stub-session-state.stub-salt',
  });
}
