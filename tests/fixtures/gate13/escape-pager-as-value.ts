import { fetchAllPages, mindbodyClient as client } from "../../../src/api/client.js";

export function readAny(path: string) {
  const page = fetchAllPages;
  // @ts-expect-error
  return page(client, path, {}, "X");
}
