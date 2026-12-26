import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MindbodyStub, buildStubEnv } from "./support/mindbody-stub.js";

const PURCHASES_ROUTE = "/client/clientpurchases";

let stub: MindbodyStub;
let scratchDir: string;
let client: Client;

beforeAll(async () => {
  scratchDir = mkdtempSync(join(tmpdir(), "mindbody-mcp-purchase-dates-"));
  stub = await MindbodyStub.start();
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["run", resolve(__dirname, "../src/index.ts")],
    cwd: scratchDir,
    env: buildStubEnv({ apiUrl: stub.apiUrl, scratchDir }),
    stderr: "pipe",
  });
  client = new Client({ name: "purchase-dates-test", version: "0.0.0" });
  await client.connect(transport);
});

afterAll(async () => {
  try {
    await client?.close();
  } finally {
    await stub?.close();
    if (scratchDir) rmSync(scratchDir, { recursive: true, force: true });
  }
});

const callGetClientPurchases = (args: Record<string, unknown>) => {
  stub.resetLog();
  return client.callTool({ name: "getClientPurchases", arguments: args });
};

describe("tools/call getClientPurchases: supplied and omitted dates", () => {
  it.each([
    ["an empty startDate", { startDate: "" }, "startDate"],
    ["an empty endDate", { endDate: "" }, "endDate"],
    ["a blank startDate", { startDate: "  " }, "startDate"],
    ["an empty startDate beside an endDate", { startDate: "", endDate: "2026-10-31" }, "startDate"],
    ["an empty endDate beside a startDate", { startDate: "2026-10-01", endDate: "" }, "endDate"],
    ["a number for startDate", { startDate: 20261031 }, "startDate"],
    ["a number for endDate", { endDate: 20261031 }, "endDate"],
  ])("the MCP handler refuses a supplied value instead of treating it as omitted: %s", async (_case, dates, field) => {
    const result = await callGetClientPurchases({ clientId: "c-1", ...dates });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain(`getClientPurchases ${field} must be YYYY-MM-DD`);
    expect(stub.countTo(PURCHASES_ROUTE, "GET")).toBe(0);
  });

  it.each([
    ["left out", {}],
    ["null", { startDate: null, endDate: null }],
  ])("the MCP handler reads the default window when both dates are %s", async (_case, dates) => {
    await callGetClientPurchases({ clientId: "c-1", ...dates });
    expect(stub.countTo(PURCHASES_ROUTE, "GET")).toBe(1);
  });

  it("the schema advertises null for both dates, as the handler accepts it", async () => {
    const { tools } = await client.listTools();
    const properties = tools.find((tool) => tool.name === "getClientPurchases")?.inputSchema.properties;
    expect(properties).toMatchObject({ startDate: { type: ["string", "null"] }, endDate: { type: ["string", "null"] } });
  });
});
