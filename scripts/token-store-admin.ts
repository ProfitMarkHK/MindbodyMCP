#!/usr/bin/env bun
import {
  listStoredCallers,
  removeStoredCaller,
  resolveFileTokenStoreSettings,
} from '../src/api/fileTokenStore.js';

export const USAGE = 'usage: bun run scripts/token-store-admin.ts <access-email> | --list';

export interface AdminContext {
  env: NodeJS.ProcessEnv;
  out: (line: string) => void;
}

export function defaultAdminContext(): AdminContext {
  return { env: process.env, out: (line) => console.log(line) };
}

export type AdminArgs = { list: true } | { list: false; caller: string } | { error: string };

export function parseAdminArgs(argv: string[]): AdminArgs {
  if (argv.length !== 1) return { error: USAGE };
  const [arg] = argv;
  if (arg === '--list') return { list: true };
  if (!arg || arg.startsWith('-')) return { error: USAGE };
  return { list: false, caller: arg };
}

export function removalMessage(caller: string, removed: number): string {
  if (removed === 0) return `no record found for ${caller}`;
  return `removed ${removed} record${removed === 1 ? '' : 's'} for ${caller}`;
}

export function runAdmin(argv: string[], ctx: AdminContext = defaultAdminContext()): number {
  const args = parseAdminArgs(argv);
  if ('error' in args) {
    console.error(args.error);
    return 2;
  }
  const settings = resolveFileTokenStoreSettings(ctx.env);
  if (args.list) {
    for (const entry of listStoredCallers(settings)) ctx.out(`${entry.caller}\t${entry.expiresAt}`);
    return 0;
  }
  ctx.out(removalMessage(args.caller, removeStoredCaller(settings, args.caller)));
  return 0;
}

if (import.meta.main) {
  try {
    process.exitCode = runAdmin(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
