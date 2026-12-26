import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import axios, { type AxiosInstance } from "axios";
import {
  ALLOW_WRITES_FLAG,
  READ_ONLY_ENV,
  ReadOnlyModeError,
  WRITE_TOOL_NAMES,
  assertMethodAllowed,
  assertToolAllowed,
  configureReadOnlyMode,
  decorateTools,
  describeReadOnlyMode,
  isAllowedInReadOnly,
  parseReadOnlyValue,
  readOnlyFlag,
  resetReadOnlyMode,
  resolveReadOnlyMode,
  toolAnnotations,
} from "../src/readOnly.js";
import { installReadOnlyAxiosGuard, installReadOnlyGuards } from "../src/api/readOnlyTransport.js";
import { MindbodyApiClient } from "../src/api/client.js";
import { mindbodyAuth } from "../src/api/auth.js";
import { STUB_FIXTURES } from "./support/mindbody-stub.js";

const decision = (readOnly: boolean) => ({ readOnly, source: "environment" as const, siteId: "-99" });

afterEach(() => {
  resetReadOnlyMode();
});

describe("MCP_READ_ONLY parsing", () => {
  it("accepts true/1 and false/0 case-insensitively, and treats empty as unset", () => {
    expect(parseReadOnlyValue("true")).toBe(true);
    expect(parseReadOnlyValue("TRUE")).toBe(true);
    expect(parseReadOnlyValue("1")).toBe(true);
    expect(parseReadOnlyValue("false")).toBe(false);
    expect(parseReadOnlyValue("0")).toBe(false);
    expect(parseReadOnlyValue("")).toBeUndefined();
    expect(parseReadOnlyValue("   ")).toBeUndefined();
    expect(parseReadOnlyValue(undefined)).toBeUndefined();
  });

  it("refuses any other value instead of silently running read-write", () => {
    for (const value of ["yes", "on", "ture", "2"]) {
      expect(() => parseReadOnlyValue(value)).toThrow(READ_ONLY_ENV);
      expect(() => parseReadOnlyValue(value)).toThrow(value);
    }
  });
});

describe("mode resolution", () => {
  const resolve = (argv: string[], env: Record<string, string>, siteId = "-99") =>
    resolveReadOnlyMode({ argv, env, siteId });

  it("is read-only by default on the sandbox and on production when neither the environment nor a flag is set", () => {
    for (const siteId of ["-99", "12345", ""]) {
      expect(resolve([], {}, siteId)).toMatchObject({ readOnly: true, source: "default" });
      expect(resolve(["--transport", "stdio"], { [READ_ONLY_ENV]: "" }, siteId)).toMatchObject({ readOnly: true, source: "default" });
      expect(resolve([], { [READ_ONLY_ENV]: "  " }, siteId).readOnly).toBe(true);
    }
  });

  it("lets the environment override the default, in any case", () => {
    for (const value of ["false", "FALSE", "0"]) expect(resolve([], { [READ_ONLY_ENV]: value }).readOnly).toBe(false);
    for (const value of ["true", "True", "1"]) expect(resolve([], { [READ_ONLY_ENV]: value }).readOnly).toBe(true);
    expect(resolve([], { [READ_ONLY_ENV]: "false" }, "12345").readOnly).toBe(false);
  });

  it("lets a flag override the environment", () => {
    expect(resolve(["--read-only"], { [READ_ONLY_ENV]: "false" }, "12345").readOnly).toBe(true);
    expect(resolve([ALLOW_WRITES_FLAG], { [READ_ONLY_ENV]: "true" }).readOnly).toBe(false);
    expect(resolve(["--no-writes"], {}).readOnly).toBe(true);
  });

  it("refuses conflicting flags and invalid values", () => {
    expect(() => readOnlyFlag(["--read-only", ALLOW_WRITES_FLAG])).toThrow(/cannot be used together/);
    expect(() => readOnlyFlag(["--no-writes", ALLOW_WRITES_FLAG])).toThrow(/cannot be used together/);
    expect(() => resolve([], { [READ_ONLY_ENV]: "yes" })).toThrow(READ_ONLY_ENV);
    expect(() => resolve([], { [READ_ONLY_ENV]: "yes" })).toThrow("yes");
  });

  it("refuses an invalid MCP_READ_ONLY even when a flag would override it", () => {
    for (const flag of ["--read-only", "--no-writes", ALLOW_WRITES_FLAG]) {
      expect(() => resolve([flag], { [READ_ONLY_ENV]: "yes" })).toThrow(READ_ONLY_ENV);
      expect(() => resolve([flag], { [READ_ONLY_ENV]: "yes" })).toThrow("yes");
    }
    expect(resolve(["--read-only"], { [READ_ONLY_ENV]: "false" })).toMatchObject({ readOnly: true, source: "cli" });
  });

  it("describes the effective mode without credentials", () => {
    const text = describeReadOnlyMode(resolve([], {}, "12345"));
    expect(text).toContain(READ_ONLY_ENV);
    expect(text).toContain("12345");
    expect(text).toContain("ON (writes blocked) by default");
    expect(text).toContain(ALLOW_WRITES_FLAG);
  });

  it("names the applied flag, the incoming MCP_READ_ONLY and the resulting mode when a flag overrides it", () => {
    expect(describeReadOnlyMode(resolve([ALLOW_WRITES_FLAG], { [READ_ONLY_ENV]: "true" }))).toBe(
      `${READ_ONLY_ENV}: read-only OFF (writes allowed) via ${ALLOW_WRITES_FLAG} (incoming ${READ_ONLY_ENV}=true; site -99)`
    );
    expect(describeReadOnlyMode(resolve(["--read-only"], {}))).toBe(
      `${READ_ONLY_ENV}: read-only ON (writes blocked) via --read-only (incoming unset; site -99)`
    );
  });
});

describe("tool classification", () => {
  it("classifies exactly the 18 write tools", () => {
    expect([...WRITE_TOOL_NAMES].sort()).toEqual(
      [
        "addClientToClass",
        "removeClientFromClass",
        "substituteClassTeacher",
        "addClient",
        "updateClient",
        "addClientArrival",
        "checkoutShoppingCart",
        "purchaseContract",
        "addAppointment",
        "updateAppointment",
        "cancelAppointments",
        "cancelClientBooking",
        "addClientToEnrollment",
        "cancelEnrollmentVisits",
        "setStylistTier",
        "setSessionTypeService",
        "addContactLog",
        "deleteContactLog",
      ].sort()
    );
    expect(toolAnnotations("checkoutShoppingCart")).toEqual({ readOnlyHint: false, destructiveHint: true });
    expect(toolAnnotations("getClasses")).toEqual({ readOnlyHint: true, destructiveHint: false });
  });

  it("hides and annotates tools according to the mode", () => {
    const tools = [{ name: "getClasses" }, { name: "addClient" }];
    expect(decorateTools(tools, false).map((tool) => tool.name)).toEqual(["getClasses", "addClient"]);
    const readOnly = decorateTools(tools, true);
    expect(readOnly.map((tool) => tool.name)).toEqual(["getClasses"]);
    expect(readOnly[0].annotations.readOnlyHint).toBe(true);
  });

  it("blocks every write tool in read-only mode, before any tool code", () => {
    configureReadOnlyMode(decision(true));
    for (const name of WRITE_TOOL_NAMES) expect(() => assertToolAllowed(name)).toThrow(ReadOnlyModeError);
    expect(() => assertToolAllowed("getClasses")).not.toThrow();
    configureReadOnlyMode(decision(false));
    for (const name of WRITE_TOOL_NAMES) expect(() => assertToolAllowed(name)).not.toThrow();
  });
});

describe("outbound method guard", () => {
  it("allows reads and the internal auth writes, and nothing else", () => {
    expect(isAllowedInReadOnly("GET", "/class/classes")).toBe(true);
    expect(isAllowedInReadOnly("HEAD", "/class/classes")).toBe(true);
    expect(isAllowedInReadOnly("OPTIONS", "/class/classes")).toBe(true);
    expect(isAllowedInReadOnly("POST", "/usertoken/issue")).toBe(true);
    expect(isAllowedInReadOnly("POST", "https://api.mindbodyonline.com/public/v6/usertoken/renew?x=1")).toBe(true);
    expect(isAllowedInReadOnly("POST", "https://signin.mindbodyonline.com/connect/token")).toBe(true);
    expect(isAllowedInReadOnly("POST", "/sale/checkoutshoppingcart")).toBe(false);
    expect(isAllowedInReadOnly("PUT", "/client/updateclient")).toBe(false);
    expect(isAllowedInReadOnly("PATCH", "/client/updateclient")).toBe(false);
    expect(isAllowedInReadOnly("DELETE", "/class/removeclientfromclass")).toBe(false);
    expect(isAllowedInReadOnly("TRACE", "/class/classes")).toBe(false);
    expect(isAllowedInReadOnly("PUT", "/usertoken/issue")).toBe(false);
    expect(isAllowedInReadOnly("POST", "/usertoken/issued")).toBe(false);
    expect(isAllowedInReadOnly("POST", "/connect/token/other")).toBe(false);
  });

  it("normalises case, trailing slashes and query strings", () => {
    expect(isAllowedInReadOnly("post", "/USERTOKEN/Issue/")).toBe(true);
    expect(isAllowedInReadOnly("POST", "/Sale/CheckoutShoppingCart/?a=1")).toBe(false);
  });

  it("names the mode, method and path on refusal", () => {
    expect(() => assertMethodAllowed("POST", "/sale/checkoutshoppingcart", true)).toThrow(READ_ONLY_ENV);
    expect(() => assertMethodAllowed("POST", "/sale/checkoutshoppingcart", true)).toThrow("/sale/checkoutshoppingcart");
    expect(() => assertMethodAllowed("POST", "/usertoken/issue", true)).not.toThrow();
    expect(() => assertMethodAllowed("POST", "/sale/checkoutshoppingcart", false)).not.toThrow();
  });

  it("stops a guarded axios instance before its adapter runs", async () => {
    const sent: string[] = [];
    const instance = axios.create({
      adapter: async (config) => {
        sent.push(`${(config.method ?? "get").toUpperCase()} ${config.url}`);
        return { data: {}, status: 200, statusText: "OK", headers: {}, config };
      },
    });
    installReadOnlyAxiosGuard(instance);
    configureReadOnlyMode(decision(true));

    await expect(instance.post("/sale/checkoutshoppingcart", {})).rejects.toThrow(ReadOnlyModeError);
    expect(sent).toEqual([]);

    for (const method of ["put", "patch", "delete", "trace"]) {
      await expect(instance.request({ method, url: "/client/updateclient" })).rejects.toThrow(ReadOnlyModeError);
    }
    expect(sent).toEqual([]);

    await instance.post("/usertoken/issue", {});
    await instance.post("/usertoken/renew", {});
    await instance.post("https://signin.mindbodyonline.com/connect/token", {});
    await instance.get("/class/classes");
    await instance.head("/class/classes");
    await instance.options("/class/classes");
    expect(sent).toEqual([
      "POST /usertoken/issue",
      "POST /usertoken/renew",
      "POST https://signin.mindbodyonline.com/connect/token",
      "GET /class/classes",
      "HEAD /class/classes",
      "OPTIONS /class/classes",
    ]);
  });

  it("refuses a client write before the socket, and lets a client read reach the transport", async () => {
    const client = new MindbodyApiClient({ apiUrl: "http://127.0.0.1:1", retryDelayMs: 1, readOnly: true });

    const write = await client.post("/sale/checkoutshoppingcart", {}).catch((error: unknown) => error);
    expect(write).toBeInstanceOf(ReadOnlyModeError);

    const read = await client.get("/class/classvisits").catch((error: unknown) => error);
    expect(read).not.toBeInstanceOf(ReadOnlyModeError);
  });

  it("installs the global axios guard and a Mindbody-scoped fetch guard", async () => {
    const savedFetch = globalThis.fetch;
    const savedAdapter = axios.defaults.adapter;
    const savedApiUrl = process.env.MINDBODY_API_URL;
    const sent: string[] = [];
    axios.defaults.adapter = async (config) => {
      sent.push(`axios ${(config.method ?? "get").toUpperCase()} ${config.url}`);
      return { data: {}, status: 200, statusText: "OK", headers: {}, config };
    };
    process.env.MINDBODY_API_URL = "https://api.mindbodyonline.com/public/v6";
    configureReadOnlyMode(decision(true));
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      sent.push(`fetch ${String(input)} ${(init?.method ?? "GET").toUpperCase()}`);
      return new Response("ok");
    }) as typeof fetch;

    let axiosGuard: number | undefined;
    try {
      axiosGuard = installReadOnlyGuards();
      await expect(axios.post("/sale/checkoutshoppingcart", {})).rejects.toThrow(ReadOnlyModeError);
      await expect(axios.put("/client/updateclient", {})).rejects.toThrow(ReadOnlyModeError);
      await expect(axios.patch("/client/updateclient", {})).rejects.toThrow(ReadOnlyModeError);
      await expect(axios.delete("/class/removeclientfromclass")).rejects.toThrow(ReadOnlyModeError);
      await axios.post("/usertoken/issue", {});
      await globalThis.fetch("https://team.cloudflareaccess.com/cdn-cgi/access/certs");
      await globalThis.fetch("https://api.mindbodyonline.com/public/v6/class/classes");
      await expect(
        globalThis.fetch("https://api.mindbodyonline.com/public/v6/sale/checkoutshoppingcart", { method: "POST" })
      ).rejects.toThrow(ReadOnlyModeError);
      expect(sent).toEqual([
        "axios POST /usertoken/issue",
        "fetch https://team.cloudflareaccess.com/cdn-cgi/access/certs GET",
        "fetch https://api.mindbodyonline.com/public/v6/class/classes GET",
      ]);
    } finally {
      if (axiosGuard !== undefined) axios.interceptors.request.eject(axiosGuard);
      globalThis.fetch = savedFetch;
      axios.defaults.adapter = savedAdapter;
      if (savedApiUrl === undefined) delete process.env.MINDBODY_API_URL;
      else process.env.MINDBODY_API_URL = savedApiUrl;
    }
  });

  it("leaves no global axios guard behind once the guard test has ejected it", async () => {
    const savedAdapter = axios.defaults.adapter;
    const sent: string[] = [];
    axios.defaults.adapter = async (config) => {
      sent.push(`${(config.method ?? "get").toUpperCase()} ${config.url}`);
      return { data: {}, status: 200, statusText: "OK", headers: {}, config };
    };
    configureReadOnlyMode(decision(true));
    try {
      await axios.post("/sale/checkoutshoppingcart", {});
      expect(sent).toEqual(["POST /sale/checkoutshoppingcart"]);
    } finally {
      axios.defaults.adapter = savedAdapter;
    }
  });
});

describe("client interceptor order", () => {
  const savedEnv = {
    MINDBODY_API_KEY: process.env.MINDBODY_API_KEY,
    MINDBODY_SITE_ID: process.env.MINDBODY_SITE_ID,
    MINDBODY_SOURCE_NAME: process.env.MINDBODY_SOURCE_NAME,
    MINDBODY_SOURCE_PASSWORD: process.env.MINDBODY_SOURCE_PASSWORD,
  };
  let issue: ReturnType<typeof spyOn<typeof axios, "post">>;

  beforeEach(() => {
    process.env.MINDBODY_API_KEY = STUB_FIXTURES.apiKey;
    process.env.MINDBODY_SITE_ID = "-99";
    process.env.MINDBODY_SOURCE_NAME = STUB_FIXTURES.sourceName;
    process.env.MINDBODY_SOURCE_PASSWORD = STUB_FIXTURES.sourcePassword;
    mindbodyAuth.resetTokenState();
    issue = spyOn(axios, "post").mockResolvedValue({
      data: { AccessToken: "issued-token", Expires: new Date(Date.now() + 3_600_000).toISOString() },
    });
  });

  afterEach(() => {
    issue.mockRestore();
    mindbodyAuth.resetTokenState();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  function instanceOf(client: MindbodyApiClient): AxiosInstance {
    return (client as unknown as { client: AxiosInstance }).client;
  }

  it("refuses a blocked write before any user token is issued, even past request()", async () => {
    const client = new MindbodyApiClient({ apiUrl: "http://127.0.0.1:1", retryDelayMs: 1, readOnly: true });

    await expect(client.post("/sale/checkoutshoppingcart", {})).rejects.toBeInstanceOf(ReadOnlyModeError);
    await expect(instanceOf(client).post("/sale/checkoutshoppingcart", {})).rejects.toBeInstanceOf(ReadOnlyModeError);
    expect(issue).not.toHaveBeenCalled();
  });

  it("still attaches a bearer token to an allowed read", async () => {
    const client = new MindbodyApiClient({ apiUrl: "http://127.0.0.1:1", retryDelayMs: 1, readOnly: true });
    let authorization: unknown;
    instanceOf(client).defaults.adapter = async (config) => {
      authorization = config.headers?.Authorization;
      return { data: {}, status: 200, statusText: "OK", headers: {}, config };
    };

    await client.get("/site/activationcode");

    expect(authorization).toBe("Bearer issued-token");
    expect(issue).toHaveBeenCalledTimes(1);
  });
});
