import { mindbodyClient as client } from "../../../src/api/client.js";

export function readClasses() {
  // @ts-expect-error
  return client["get"]("/class/classes");
}
