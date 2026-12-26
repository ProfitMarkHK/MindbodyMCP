console.log('=== MCP Server Performance Test ===\n');

const startTime = process.hrtime.bigint();

const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
await import('@modelcontextprotocol/sdk/server/stdio.js');
const { default: dotenv } = await import('dotenv');
await import('axios');

const markers: Record<string, bigint> = {
  start: startTime,
  dependenciesLoaded: process.hrtime.bigint(),
};

dotenv.config();
markers.envLoaded = process.hrtime.bigint();

const { getTeacherScheduleTool } = await import('../src/tools/teacherSchedule.js');
markers.toolsLoaded = process.hrtime.bigint();

new Server(
  { name: 'perf-test', version: '1.0.0' },
  { capabilities: { tools: {} } }
);
markers.serverCreated = process.hrtime.bigint();

const timings = {
  'Dependency Imports (SDK, dotenv, axios)': Number(markers.dependenciesLoaded - markers.start) / 1_000_000,
  'Environment Loading': Number(markers.envLoaded - markers.dependenciesLoaded) / 1_000_000,
  'Teacher Schedule Tool Import': Number(markers.toolsLoaded - markers.envLoaded) / 1_000_000,
  'Empty Server Creation': Number(markers.serverCreated - markers.toolsLoaded) / 1_000_000,
  'Total of the steps above': Number(markers.serverCreated - markers.start) / 1_000_000,
};

const runtime = typeof Bun !== 'undefined' ? 'Bun' : 'Node.js';
console.log(`Runtime: ${runtime} ${process.version}\n`);

console.log('Partial Startup Times (ms):');
Object.entries(timings).forEach(([key, value]) => {
  console.log(`  ${key}: ${value.toFixed(2)}ms`);
});
console.log('  Not measured: runtime launch, and src/index.ts with the other tools it loads.');

console.log('\nMemory Usage:');
const mem = process.memoryUsage();
console.log(`  RSS: ${(mem.rss / 1024 / 1024).toFixed(2)} MB`);
console.log(`  Heap Used: ${(mem.heapUsed / 1024 / 1024).toFixed(2)} MB`);

if (process.env.MINDBODY_API_KEY) {
  console.log('\nTesting API call...');
  const apiStart = process.hrtime.bigint();
  
  try {
    await getTeacherScheduleTool('Alexia Bauer');
    const apiTime = Number(process.hrtime.bigint() - apiStart) / 1_000_000;
    console.log(`  First API Call: ${apiTime.toFixed(2)}ms`);
  } catch (error: unknown) {
    console.log(`  API Error: ${error instanceof Error ? error.message : String(error)}`);
  }
}

console.log('\n✨ Test complete!');
process.exit(0);
