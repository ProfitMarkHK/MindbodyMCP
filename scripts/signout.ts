#!/usr/bin/env bun
import { runLocalSignOut } from '../src/api/localSignIn.js';

if (import.meta.main) {
  process.exitCode = runLocalSignOut({ env: process.env, out: (line) => console.log(line) });
}
