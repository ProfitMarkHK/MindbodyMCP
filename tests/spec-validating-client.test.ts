import { describe, expect, it } from "bun:test";
import { readFileSync } from "fs";
import { resolve } from "path";
import { SpecValidatingClient } from "./spec-validating-client.js";

const spec = JSON.parse(readFileSync(resolve(__dirname, "../docs/openapi.json"), "utf-8"));

describe("SpecValidatingClient required query parameters", () => {
  const client = new SpecValidatingClient(spec, { ok: true });

  it("refuses a GET that omits a required parameter, with or without a params object", async () => {
    for (const config of [undefined, {}, { params: {} }]) {
      await expect(client.get("/class/classvisits", config)).rejects.toThrow(
        /Missing required query parameter "request.classID"/i
      );
    }
  });

  it("accepts a GET that sends the required parameter, and a bare GET to a path that requires none", async () => {
    await expect(client.get("/class/classvisits", { params: { ClassID: 1 } })).resolves.toEqual({ ok: true });
    await expect(client.get("/site/activationcode")).resolves.toEqual({ ok: true });
  });
});
