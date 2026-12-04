import type { IMindbodyClient } from "../../../src/api/client.js";

const CLASSES_PATH = "/class/classes";

export function readClasses(api: IMindbodyClient) {
  // @ts-expect-error
  return api.get(CLASSES_PATH);
}
