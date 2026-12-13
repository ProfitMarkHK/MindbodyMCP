#!/usr/bin/env bun
import { EncryptedFileTokenStore } from '../../src/api/fileTokenStore.js';
import type { StoredMindbodyToken } from '../../src/api/tokenStore.js';

const caller = process.env.TOKEN_STORE_CALLER ?? '';
const token = JSON.parse(process.env.TOKEN_STORE_TOKEN ?? '') as StoredMindbodyToken;

EncryptedFileTokenStore.fromEnv().set(caller, token);
