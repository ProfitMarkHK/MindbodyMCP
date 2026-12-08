import { describe, expect, it } from "bun:test";
import { sandboxEnv } from "../scripts/dev-sandbox.js";
import { SITE_RESTRICT_ENV } from "../src/utils/siteTime.js";
import { STUB_FIXTURES } from "./support/mindbody-stub.js";

const CREDENTIALS = {
  MINDBODY_API_KEY: STUB_FIXTURES.apiKey,
  MINDBODY_SOURCE_NAME: STUB_FIXTURES.sourceName,
  MINDBODY_SOURCE_PASSWORD: STUB_FIXTURES.sourcePassword,
};

describe("sandboxEnv", () => {
  it("maps the credentials and pins the site to the sandbox", () => {
    expect(sandboxEnv(CREDENTIALS)).toEqual({
      MINDBODY_API_KEY: STUB_FIXTURES.apiKey,
      MINDBODY_SITE_ID: "-99",
      MINDBODY_SOURCE_NAME: STUB_FIXTURES.sourceName,
      MINDBODY_SOURCE_PASSWORD: STUB_FIXTURES.sourcePassword,
      MINDBODY_API_URL: "https://api.mindbodyonline.com/public/v6",
      MINDBODY_RESTRICT_TO_CONFIGURED_SITE: "true",
      MCP_READ_ONLY: "false",
    });
  });

  it("allows writes on the sandbox unless the caller set MCP_READ_ONLY, and passes a caller's value through unchanged", () => {
    expect(sandboxEnv(CREDENTIALS).MCP_READ_ONLY).toBe("false");
    expect(sandboxEnv({ ...CREDENTIALS, MCP_READ_ONLY: "" }).MCP_READ_ONLY).toBe("false");
    expect(sandboxEnv({ ...CREDENTIALS, MCP_READ_ONLY: "  " }).MCP_READ_ONLY).toBe("false");
    for (const value of ["true", "TRUE", "1", "false", "0", "yes"]) {
      expect(sandboxEnv({ ...CREDENTIALS, MCP_READ_ONLY: value }).MCP_READ_ONLY).toBe(value);
    }
  });

  it("the restriction flag name matches the server-side guard", () => {
    expect(SITE_RESTRICT_ENV).toBe("MINDBODY_RESTRICT_TO_CONFIGURED_SITE");
  });

  it("refuses a live site ID instead of silently pinning the sandbox", () => {
    expect(() => sandboxEnv({ ...CREDENTIALS, MINDBODY_SITE_ID: "123456" })).toThrow(
      /not the sandbox \(-99\)/,
    );
  });

  it("accepts an explicit sandbox site ID and an absent one", () => {
    expect(sandboxEnv({ ...CREDENTIALS, MINDBODY_SITE_ID: "-99" }).MINDBODY_SITE_ID).toBe("-99");
    expect(sandboxEnv(CREDENTIALS).MINDBODY_SITE_ID).toBe("-99");
  });

  it("refuses to start without sandbox credentials", () => {
    expect(() => sandboxEnv({ MINDBODY_API_KEY: STUB_FIXTURES.apiKey })).toThrow(/MINDBODY_SOURCE_NAME/);
  });
});
