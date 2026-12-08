#!/usr/bin/env bun
import {
  EncryptedFileTokenStore,
  resolveFileTokenStoreSettings,
  type FileTokenStoreSettings,
} from "../src/api/fileTokenStore.js";
import { errorMessage } from "../src/utils/errors.js";

export const USAGE = `usage:
  bun run scripts/remove-token.ts <email>   remove the stored token for one caller
  bun run scripts/remove-token.ts --list    list callers with a stored token and its expiry`;

export interface TokenAdminIO {
  out: (line: string) => void;
  err: (line: string) => void;
}

const consoleIO: TokenAdminIO = {
  out: (line) => console.log(line),
  err: (line) => console.error(line),
};

export function runTokenAdmin(
  argv: string[],
  io: TokenAdminIO = consoleIO,
  env: NodeJS.ProcessEnv = process.env
): number {
  const wantsList = argv.includes("--list") || argv.includes("-l");
  const unknownOption = argv.find((arg) => arg.startsWith("-") && arg !== "--list" && arg !== "-l");
  if (unknownOption) {
    io.err(`unknown option: ${unknownOption}`);
    io.err(USAGE);
    return 2;
  }
  const emails = argv.filter((arg) => !arg.startsWith("-"));
  if (wantsList && emails.length > 0) {
    io.err("--list takes no email");
    io.err(USAGE);
    return 2;
  }
  if (!wantsList && emails.length !== 1) {
    io.err(USAGE);
    return 2;
  }

  let settings: FileTokenStoreSettings;
  try {
    settings = resolveFileTokenStoreSettings(env);
  } catch (error) {
    io.err(errorMessage(error));
    return 2;
  }

  const store = new EncryptedFileTokenStore(settings);
  return wantsList ? listTokens(store, io) : removeToken(store, emails[0], io);
}

function removeToken(store: EncryptedFileTokenStore, email: string, io: TokenAdminIO): number {
  const record = store.read(email);
  if (record.status === "absent") {
    io.out(`No stored token found for ${email}; nothing was removed.`);
    return 0;
  }
  if (record.status === "unreadable") {
    io.err(`The stored record for ${email} cannot be decrypted with the configured key; nothing was removed.`);
    return 1;
  }
  if (!store.delete(email)) {
    io.err(`The stored record for ${email} could not be removed.`);
    return 1;
  }
  io.out(`Removed 1 stored token for ${email}.`);
  return 0;
}

function listTokens(store: EncryptedFileTokenStore, io: TokenAdminIO): number {
  const entries = store.list();
  const readable = entries.flatMap((entry) => (entry.status === "ok" ? [entry] : []));
  const unreadable = entries.flatMap((entry) => (entry.status === "unreadable" ? [entry] : []));

  readable.sort((a, b) => a.caller.localeCompare(b.caller));
  for (const entry of readable) io.out(`${entry.caller}\t${entry.expiresAt}`);
  if (entries.length === 0) io.out("No stored tokens found.");
  for (const entry of unreadable) {
    io.err(`Unreadable record ${entry.file}: it cannot be decrypted with the configured key.`);
  }
  return unreadable.length > 0 ? 1 : 0;
}

if (import.meta.main) {
  process.exitCode = runTokenAdmin(process.argv.slice(2));
}
