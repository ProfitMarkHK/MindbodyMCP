import { mindbodyClient } from "../../../src/api/client.js";

export class Reader {
  private mindbody = mindbodyClient;

  read(path: string) {
    // @ts-expect-error
    return this.mindbody.get(path);
  }
}
