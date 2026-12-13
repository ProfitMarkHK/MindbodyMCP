export interface StoredMindbodyToken {
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
  subject: string;
  siteId: string;
  clientId: string;
}

export interface TokenStore {
  get(caller: string): StoredMindbodyToken | undefined;
  set(caller: string, token: StoredMindbodyToken): void;
  delete(caller: string): boolean;
}

export class InMemoryTokenStore implements TokenStore {
  private readonly tokens = new Map<string, StoredMindbodyToken>();

  get(caller: string): StoredMindbodyToken | undefined {
    return this.tokens.get(caller);
  }

  set(caller: string, token: StoredMindbodyToken): void {
    this.tokens.set(caller, token);
  }

  delete(caller: string): boolean {
    return this.tokens.delete(caller);
  }

  clear(): void {
    this.tokens.clear();
  }
}

export const callerTokenStore = new InMemoryTokenStore();
