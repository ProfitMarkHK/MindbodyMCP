import type { IMindbodyClient } from "../../../src/api/client.js";

// A renamed receiver with a path built at run time.
export function readById(c: IMindbodyClient, id: number) {
  // @ts-expect-error
  return c.get(`/class/${id}`);
}
