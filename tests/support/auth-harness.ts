#!/usr/bin/env bun
import { mindbodyClient } from '../../src/api/client.js';

const SENTINEL = 'AUTH_HARNESS_RESULT';
const UNCACHED_PATH_SO_EVERY_CALL_RUNS_AUTH = '/client/clients';
const calls = Number(process.env.AUTH_HARNESS_CALLS ?? '3');

interface HarnessReport {
  apiCalls: number;
  apiOk: boolean;
  firstClientId: string | null;
  error?: string;
}

async function main(): Promise<void> {
  const report: HarnessReport = {
    apiCalls: 0,
    apiOk: true,
    firstClientId: null,
  };

  try {
    for (let index = 0; index < calls; index += 1) {
      const response = await mindbodyClient.get<any>(UNCACHED_PATH_SO_EVERY_CALL_RUNS_AUTH, {
        params: { Limit: 1, Offset: 0 },
      });
      report.apiCalls += 1;
      if (report.firstClientId === null) {
        report.firstClientId = response?.Clients?.[0]?.Id ?? null;
      }
    }
  } catch (error: unknown) {
    report.apiOk = false;
    report.error = error instanceof Error ? error.message : String(error);
  }

  process.stdout.write(`${SENTINEL} ${JSON.stringify(report)}\n`);
}

await main();
