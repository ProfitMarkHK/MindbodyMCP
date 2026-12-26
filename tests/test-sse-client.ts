#!/usr/bin/env bun
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { requireToolsForEveryClient } from './support/smoke-checks.js';

const SSE_URL = process.env.SSE_URL || 'http://localhost:3000/sse';
const SERVER_BEARER_TOKEN = process.env.MCP_AUTH_TOKEN;
const AUTH_HEADERS: Record<string, string> = SERVER_BEARER_TOKEN ? { Authorization: `Bearer ${SERVER_BEARER_TOKEN}` } : {};
const newTransport = () =>
  new SSEClientTransport(new URL(SSE_URL), { requestInit: { headers: AUTH_HEADERS } });
const TEST_TIMEOUT_MS = 30_000;

const colors = {
  reset: '\x1b[0m',
  green: '\x1b[32m',
  red: '\x1b[31m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
};

interface TestResult {
  name: string;
  passed: boolean;
  error?: string;
  duration: number;
}

const results: TestResult[] = [];

function log(message: string, color: string = colors.reset) {
  console.log(`${color}${message}${colors.reset}`);
}

function logTest(name: string) {
  log(`\nTesting: ${name}`, colors.blue);
}

function logSuccess(message: string) {
  log(`✓ ${message}`, colors.green);
}

function logError(message: string) {
  log(`✗ ${message}`, colors.red);
}

function logInfo(message: string) {
  log(`ℹ ${message}`, colors.yellow);
}

async function testHealthCheck(): Promise<TestResult> {
  const name = 'Health Check Endpoint';
  logTest(name);
  const start = Date.now();
  
  try {
    const healthUrl = SSE_URL.replace('/sse', '/health');
    const response = await fetch(healthUrl);
    const data = await response.json();
    
    if (response.ok && data.status === 'healthy') {
      logSuccess(`Health check passed: ${JSON.stringify(data)}`);
      return { name, passed: true, duration: Date.now() - start };
    } else {
      throw new Error(`Unexpected health status: ${JSON.stringify(data)}`);
    }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    logError(`Health check failed: ${message}`);
    return { name, passed: false, error: message, duration: Date.now() - start };
  }
}

async function testServerInfo(): Promise<TestResult> {
  const name = 'Server Info Endpoint';
  logTest(name);
  const start = Date.now();
  
  try {
    const infoUrl = SSE_URL.replace('/sse', '/info');
    const response = await fetch(infoUrl, { headers: AUTH_HEADERS });
    const data = await response.json();
    
    if (response.ok && data.transport?.type === 'sse') {
      logSuccess(`Server info retrieved: ${data.name} v${data.version}`);
      logInfo(`Capabilities: ${JSON.stringify(data.capabilities)}`);
      return { name, passed: true, duration: Date.now() - start };
    } else {
      throw new Error(`Invalid server info: ${JSON.stringify(data)}`);
    }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    logError(`Server info failed: ${message}`);
    return { name, passed: false, error: message, duration: Date.now() - start };
  }
}

async function testSSEConnection(): Promise<TestResult> {
  const name = 'SSE Connection';
  logTest(name);
  const start = Date.now();
  
  try {
    const transport = newTransport();
    
    const client = new Client(
      {
        name: 'test-sse-client',
        version: '1.0.0',
      },
      {
        capabilities: {},
      }
    );
    
    await Promise.race([
      client.connect(transport),
      new Promise((_, reject) => 
        setTimeout(() => reject(new Error('Connection timeout')), TEST_TIMEOUT_MS)
      ),
    ]);
    
    logSuccess('Successfully connected to SSE server');
    
    await client.close();
    
    return { name, passed: true, duration: Date.now() - start };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    logError(`SSE connection failed: ${message}`);
    return { name, passed: false, error: message, duration: Date.now() - start };
  }
}

async function testListTools(): Promise<TestResult> {
  const name = 'List Tools';
  logTest(name);
  const start = Date.now();
  
  try {
    const transport = newTransport();
    const client = new Client(
      {
        name: 'test-sse-client',
        version: '1.0.0',
      },
      {
        capabilities: {},
      }
    );
    
    await client.connect(transport);
    
    const response = await client.listTools();
    
    if (response.tools && response.tools.length > 0) {
      logSuccess(`Found ${response.tools.length} tools`);
      logInfo(`Sample tools: ${response.tools.slice(0, 5).map(t => t.name).join(', ')}`);
    } else {
      throw new Error('No tools found');
    }
    
    await client.close();
    
    return { name, passed: true, duration: Date.now() - start };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    logError(`List tools failed: ${message}`);
    return { name, passed: false, error: message, duration: Date.now() - start };
  }
}

async function testCallTool(): Promise<TestResult> {
  const name = 'Call Tool (getSites)';
  logTest(name);
  const start = Date.now();
  
  try {
    const transport = newTransport();
    const client = new Client(
      {
        name: 'test-sse-client',
        version: '1.0.0',
      },
      {
        capabilities: {},
      }
    );
    
    await client.connect(transport);
    
    const response = await client.callTool({ name: 'getSites', arguments: {} });
    
    if (response.content && response.content.length > 0) {
      const result = JSON.parse(response.content[0].text);
      if (!result.site) throw new Error(result.error ?? 'getSites answered without a site');
      logSuccess(`Tool call successful: Retrieved site info`);
      logInfo(`Site ID: ${result.site.id}, Name: ${result.site.name}`);
    } else {
      throw new Error('Empty response from tool');
    }
    
    await client.close();
    
    return { name, passed: true, duration: Date.now() - start };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    logError(`Tool call failed: ${message}`);
    return { name, passed: false, error: message, duration: Date.now() - start };
  }
}

async function testConcurrentConnections(): Promise<TestResult> {
  const name = 'Concurrent Connections';
  logTest(name);
  const start = Date.now();
  
  try {
    const NUM_CONNECTIONS = 3;
    const clients: Client[] = [];
    
    const connectionPromises = Array.from({ length: NUM_CONNECTIONS }, async (_, i) => {
      const transport = newTransport();
      const client = new Client(
        {
          name: `test-client-${i}`,
          version: '1.0.0',
        },
        {
          capabilities: {},
        }
      );
      
      await client.connect(transport);
      clients.push(client);
      return client;
    });
    
    await Promise.all(connectionPromises);
    logSuccess(`Successfully created ${NUM_CONNECTIONS} concurrent connections`);
    
    const testPromises = clients.map(async (client, i) => {
      const response = await client.listTools();
      logInfo(`Client ${i}: Found ${response.tools?.length || 0} tools`);
      return response;
    });
    
    const responses = await Promise.all(testPromises);
    requireToolsForEveryClient(responses.map((response) => response.tools?.length ?? 0));
    
    await Promise.all(clients.map(client => client.close()));
    
    return { name, passed: true, duration: Date.now() - start };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    logError(`Concurrent connections failed: ${message}`);
    return { name, passed: false, error: message, duration: Date.now() - start };
  }
}

async function runTests() {
  log('\n=================================', colors.magenta);
  log('  Mindbody MCP SSE Test Suite', colors.magenta);
  log('=================================', colors.magenta);
  log(`\nTesting SSE endpoint: ${SSE_URL}`, colors.yellow);
  
  try {
    const healthUrl = SSE_URL.replace('/sse', '/health');
    await fetch(healthUrl);
  } catch {
    logError('\nServer is not running! Please start the server with:');
    log('  bun run start:sse', colors.yellow);
    log('  or');
    log('  MCP_TRANSPORT=sse bun run start', colors.yellow);
    process.exit(1);
  }
  
  const tests = [
    testHealthCheck,
    testServerInfo,
    testSSEConnection,
    testListTools,
    testCallTool,
    testConcurrentConnections,
  ];
  
  for (const test of tests) {
    try {
      const result = await test();
      results.push(result);
    } catch (error: unknown) {
      results.push({
        name: test.name,
        passed: false,
        error: error instanceof Error ? error.message : String(error),
        duration: 0,
      });
    }
  }
  
  log('\n=================================', colors.magenta);
  log('         Test Summary', colors.magenta);
  log('=================================', colors.magenta);
  
  const passed = results.filter(r => r.passed).length;
  const failed = results.filter(r => !r.passed).length;
  const totalDuration = results.reduce((sum, r) => sum + r.duration, 0);
  
  results.forEach(result => {
    const status = result.passed ? `${colors.green}✓ PASS` : `${colors.red}✗ FAIL`;
    const duration = `(${result.duration}ms)`;
    log(`${status}${colors.reset} ${result.name} ${colors.yellow}${duration}${colors.reset}`);
    if (result.error) {
      log(`       ${colors.red}Error: ${result.error}${colors.reset}`);
    }
  });
  
  log('\n---------------------------------');
  log(`Total: ${results.length} tests`, colors.blue);
  log(`Passed: ${passed}`, colors.green);
  log(`Failed: ${failed}`, failed > 0 ? colors.red : colors.green);
  log(`Duration: ${totalDuration}ms`, colors.yellow);
  
  process.exit(failed > 0 ? 1 : 0);
}

runTests().catch(error => {
  logError(`\nFatal error: ${error.message}`);
  process.exit(1);
});