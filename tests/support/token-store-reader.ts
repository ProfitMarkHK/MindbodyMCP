#!/usr/bin/env bun
import { runWithCaller } from '../../src/api/callerContext.js';
import { MindbodyApiClient } from '../../src/api/client.js';
import { EncryptedFileTokenStore } from '../../src/api/fileTokenStore.js';
import { getClientAccountBalancesTool } from '../../src/tools/clientAccount.js';

const caller = process.env.TOKEN_STORE_CALLER ?? '';
const store = EncryptedFileTokenStore.fromEnv();
const client = new MindbodyApiClient({ apiUrl: process.env.MINDBODY_API_URL, readOnly: false });

await runWithCaller({ caller, tokens: store }, () => getClientAccountBalancesTool('1', client));
