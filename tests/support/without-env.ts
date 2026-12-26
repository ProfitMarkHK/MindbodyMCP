import { afterEach, beforeEach } from "bun:test";

export function clearEnvForEachTest(keys: readonly string[]): void {
  let saved: Array<[string, string | undefined]> = [];
  beforeEach(() => {
    saved = keys.map((key) => [key, process.env[key]]);
    for (const key of keys) delete process.env[key];
  });
  afterEach(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}
