import { mindbodyClient as client } from "../../../src/api/client.js";

export function readClasses(path: string) {
  const read = client.get.bind(client);
  // @ts-expect-error
  return read(path);
}
