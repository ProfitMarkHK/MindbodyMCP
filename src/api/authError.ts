import { SIGN_IN_PATH } from './authMode.js';

export class MindbodyAuthError extends Error {
  readonly isAuthError = true;

  constructor(message: string) {
    super(message);
    this.name = 'MindbodyAuthError';
  }
}

export function signInRequired(caller: string | undefined): MindbodyAuthError {
  return new MindbodyAuthError(
    `No Mindbody credential is stored for ${caller ?? 'this caller'}; sign in at ${SIGN_IN_PATH}`
  );
}
