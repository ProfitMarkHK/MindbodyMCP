import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

console.log('✅ MCP SDK imports working with Bun');
console.log('✅ Server class:', typeof Server);
console.log('✅ Transport class:', typeof StdioServerTransport);

import { config } from 'dotenv';
import 'axios';

config();

console.log('✅ Dotenv working');
console.log('✅ Axios working');

async function checkAsyncAwait() {
  const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  await delay(100);
  console.log('✅ Async/await working');
}

checkAsyncAwait().then(() => {
  console.log('\n🎉 All systems go! Bun is ready for MCP development.');
});
