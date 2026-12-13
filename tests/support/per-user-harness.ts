#!/usr/bin/env bun
import axios from 'axios';
import { callToolHandler, listToolsHandler } from '../../src/index.js';
import { runWithCaller } from '../../src/api/callerContext.js';
import { InMemoryTokenStore } from '../../src/api/tokenStore.js';

const SENTINEL = 'PER_USER_HARNESS_RESULT';
const CALLER = 'nobody@example.com';

let tokenIssueCalls = 0;
axios.interceptors.request.use((config) => {
  const method = (config.method ?? 'GET').toUpperCase();
  if (method === 'POST' && (config.url ?? '').endsWith('/usertoken/issue')) tokenIssueCalls += 1;
  return config;
});

const store = new InMemoryTokenStore();
const { tools } = await listToolsHandler();
const refusals: Array<{ name: string; isError: boolean; text: string }> = [];

for (const tool of tools) {
  const result = await runWithCaller({ caller: CALLER, tokens: store }, () =>
    callToolHandler({ params: { name: tool.name, arguments: {} } } as never)
  );
  refusals.push({
    name: tool.name,
    isError: result.isError === true,
    text: result.content.map((block) => (block.type === 'text' ? block.text : '')).join(''),
  });
}

const report = JSON.stringify({ toolCount: tools.length, refusals, tokenIssueCalls });
await new Promise<void>((resolve) => process.stdout.write(`${SENTINEL} ${report}\n`, () => resolve()));
process.exit(0);
