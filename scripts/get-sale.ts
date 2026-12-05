#!/usr/bin/env bun
import { getSaleTool } from '../src/tools/salesHistory.js';

const USAGE = 'usage: get-sale <saleId> <YYYY-MM-DD>';

const args = process.argv.slice(2);

if (args.length !== 2 || args.includes('--help') || args.includes('-h') || !/^[1-9]\d*$/.test(args[0])) {
  console.error(USAGE);
  process.exit(2);
}

try {
  const result = await getSaleTool(Number(args[0]), args[1]);
  await new Promise<void>((resolve) =>
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`, () => resolve())
  );
  process.exit(0);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
