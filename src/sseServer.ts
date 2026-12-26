import type http from 'node:http';
import { runWithCacheScope, sharedLoginScope } from './cache/scope.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { withBearerAuth } from './sseAuth.js';

export interface DnsRebindingSettings {
  enableDnsRebindingProtection: boolean;
  allowedHosts: string[];
  allowedOrigins: string[];
}

const LOOPBACK_HOSTNAMES = ['localhost', '127.0.0.1', '[::1]'];
const DEFAULT_SSE_PORT = 3000;

function defaultAllowedHostHeaders(listeningPort: number): string[] {
  return [
    ...LOOPBACK_HOSTNAMES.flatMap((hostname) => [hostname, `${hostname}:${DEFAULT_SSE_PORT}`]),
    ...LOOPBACK_HOSTNAMES.map((hostname) => `${hostname}:${listeningPort}`),
  ];
}

const DNS_REBINDING_OPT_OUT_VALUES = new Set(['false', '0', 'no', 'off']);

function isDnsRebindingOptOut(value: string | undefined): boolean {
  return DNS_REBINDING_OPT_OUT_VALUES.has(value?.trim().toLowerCase() ?? '');
}

export function checkDnsRebinding(
  req: http.IncomingMessage,
  settings: DnsRebindingSettings,
): string | undefined {
  if (!settings.enableDnsRebindingProtection) {
    return undefined;
  }

  if (settings.allowedHosts.length > 0) {
    const hostHeader = req.headers.host;
    if (!hostHeader || !settings.allowedHosts.includes(hostHeader)) {
      return `Invalid Host header: ${hostHeader}`;
    }
  }

  if (settings.allowedOrigins.length > 0) {
    const originHeader = req.headers.origin;
    if (originHeader && !settings.allowedOrigins.includes(originHeader)) {
      return `Invalid Origin header: ${originHeader}`;
    }
  }

  return undefined;
}

export function resolveDnsRebindingSettings(
  port: number,
  env: NodeJS.ProcessEnv = process.env,
): DnsRebindingSettings {
  const enabled = !isDnsRebindingOptOut(env.MCP_DNS_REBINDING_PROTECTION);

  const parseList = (value: string | undefined): string[] | undefined => {
    const items = value
      ?.split(',')
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    return items && items.length > 0 ? items : undefined;
  };

  const allowedHosts = parseList(env.MCP_ALLOWED_HOSTS) ?? defaultAllowedHostHeaders(port);

  return {
    enableDnsRebindingProtection: enabled,
    allowedHosts: enabled ? allowedHosts : [],
    allowedOrigins: parseList(env.MCP_ALLOWED_ORIGINS) ?? [],
  };
}

export interface SseSession {
  transport: SSEServerTransport;
  server: Server;
}

export interface SseRequestHandlerOptions {
  createMcpServer: () => Server;
  authToken: string | undefined;
  dnsRebinding: DnsRebindingSettings;
  corsOrigin: string;
  serverName: string;
  serverVersion: string;
  log?: (message: string) => void;
}

export interface SseRequestHandler {
  listener: (req: http.IncomingMessage, res: http.ServerResponse) => unknown;
  sessions: Map<string, SseSession>;
  closeAll: () => Promise<void>;
}

const SSE_PATH = '/sse';
const URL_BASE = 'http://localhost';

export function createSseRequestHandler(options: SseRequestHandlerOptions): SseRequestHandler {
  const { createMcpServer, authToken, dnsRebinding, corsOrigin, serverName, serverVersion } = options;
  const log = options.log ?? console.error;
  const sessions = new Map<string, SseSession>();

  const setCorsHeaders = (res: http.ServerResponse) => {
    res.setHeader('Access-Control-Allow-Origin', corsOrigin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Request-ID');
  };

  const stageStreamHeadersForSdkWriteHead = (res: http.ServerResponse) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    setCorsHeaders(res);
    res.setHeader('X-Accel-Buffering', 'no');
  };

  const sendText = (res: http.ServerResponse, status: number, text: string) => {
    res.writeHead(status, { 'Content-Type': 'text/plain' });
    res.end(text);
  };

  const openStream = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const rebindingError = checkDnsRebinding(req, dnsRebinding);
    if (rebindingError) {
      log(`Rejected SSE connection: ${rebindingError}`);
      sendText(res, 403, rebindingError);
      return;
    }

    stageStreamHeadersForSdkWriteHead(res);

    const transport = new SSEServerTransport(SSE_PATH, res, {
      enableDnsRebindingProtection: dnsRebinding.enableDnsRebindingProtection,
      allowedHosts: dnsRebinding.allowedHosts,
      allowedOrigins: dnsRebinding.allowedOrigins,
    });
    const server = createMcpServer();
    const { sessionId } = transport;

    sessions.set(sessionId, { transport, server });
    res.on('close', () => {
      sessions.delete(sessionId);
      void server.close().catch(() => undefined);
    });

    await server.connect(transport);
  };

  const postMessage = async (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => {
    setCorsHeaders(res);

    const rebindingError = checkDnsRebinding(req, dnsRebinding);
    if (rebindingError) {
      log(`Rejected SSE message: ${rebindingError}`);
      sendText(res, 403, rebindingError);
      return;
    }

    const sessionId = url.searchParams.get('sessionId');
    if (!sessionId) {
      sendText(res, 400, 'Missing sessionId');
      return;
    }

    const session = sessions.get(sessionId);
    if (!session) {
      sendText(res, 404, 'Unknown or closed session');
      return;
    }

    try {
      await runWithCacheScope(sharedLoginScope(), () => session.transport.handlePostMessage(req, res));
    } catch (error) {
      log(`SSE message for session ${sessionId} failed: ${error instanceof Error ? error.message : String(error)}`);
      if (!res.headersSent) sendText(res, 500, 'Internal Server Error');
    }
  };

  const writeJson = (res: http.ServerResponse, body: unknown) => {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': corsOrigin });
    res.end(JSON.stringify(body));
  };

  const respondToOptions = (req: http.IncomingMessage, res: http.ServerResponse): boolean => {
    if (req.method !== 'OPTIONS') return false;
    res.writeHead(204, {
      'Access-Control-Allow-Origin': corsOrigin,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Request-ID',
      'Access-Control-Max-Age': '86400',
    });
    res.end();
    return true;
  };

  const staticGetPayload = (req: http.IncomingMessage): unknown => {
    if (req.method !== 'GET') return undefined;
    if (req.url === '/health') {
      return {
        status: 'healthy',
        server: 'mindbody-mcp',
        version: serverVersion,
        transport: 'sse',
        timestamp: new Date().toISOString(),
      };
    }
    if (req.url === '/info') {
      return {
        name: serverName,
        version: serverVersion,
        description: 'Comprehensive MCP server for Mindbody API',
        capabilities: { tools: true, resources: false, prompts: false },
        transport: { type: 'sse', endpoint: SSE_PATH, cors: true },
      };
    }
    return undefined;
  };

  const route = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    if (respondToOptions(req, res)) return;

    const payload = staticGetPayload(req);
    if (payload !== undefined) {
      writeJson(res, payload);
      return;
    }

    const target = req.url ?? '/';
    if (!URL.canParse(target, URL_BASE)) {
      sendText(res, 404, 'Not Found');
      return;
    }
    const url = new URL(target, URL_BASE);
    if (url.pathname === SSE_PATH && req.method === 'GET') {
      await openStream(req, res);
      return;
    }
    if (url.pathname === SSE_PATH && req.method === 'POST') {
      await postMessage(req, res, url);
      return;
    }

    sendText(res, 404, 'Not Found');
  };

  const closeAll = async () => {
    const open = [...sessions.values()];
    sessions.clear();
    for (const { server } of open) {
      await server.close().catch(() => undefined);
    }
  };

  const authenticatedRoute = withBearerAuth(authToken, route);
  const listener = (req: http.IncomingMessage, res: http.ServerResponse) => {
    res.setHeader('Access-Control-Allow-Origin', corsOrigin);
    return authenticatedRoute(req, res);
  };

  return { listener, sessions, closeAll };
}
