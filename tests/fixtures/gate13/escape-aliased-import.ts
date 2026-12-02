import { mindbodyClient as mb } from "../../../src/api/client.js";

const CLASSES_PATH = "/class/classes";

export function readClasses() {
  // @ts-expect-error
  return mb.get(CLASSES_PATH);
}
