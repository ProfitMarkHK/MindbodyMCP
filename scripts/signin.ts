#!/usr/bin/env bun
import { createInterface } from 'node:readline/promises';
import { runLocalSignIn } from '../src/api/localSignIn.js';

async function readPastedAddress(): Promise<string | undefined> {
  const prompt = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY === true });
  try {
    return await prompt.question('Address: ');
  } catch {
    return undefined;
  } finally {
    prompt.close();
  }
}

if (import.meta.main) {
  process.exitCode = await runLocalSignIn({
    env: process.env,
    out: (line) => console.log(line),
    readPastedAddress,
  });
}
