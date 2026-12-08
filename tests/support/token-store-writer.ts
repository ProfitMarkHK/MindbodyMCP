#!/usr/bin/env bun
import { EncryptedFileTokenStore } from '../../src/api/fileTokenStore.js';
import type { StoredMindbodyToken } from '../../src/api/tokenStore.js';

const caller = process.env.TOKEN_STORE_CALLER;
const token = process.env.TOKEN_STORE_TOKEN;
if (!caller || !token) throw new Error('TOKEN_STORE_CALLER and TOKEN_STORE_TOKEN are required');

EncryptedFileTokenStore.fromEnv().set(caller, JSON.parse(token) as StoredMindbodyToken);
