import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MindbodyStub, buildStubEnv } from "./support/mindbody-stub.js";

const CLIENTS_PATH = "/public/v6/client/clients";
const STAFF_PATH = "/public/v6/staff/staff";
const LOCATIONS_PATH = "/public/v6/site/locations";

const UNREADABLE_REPLIES = [
  {
    name: "an HTML page",
    rawBody: "<html><body>RESPONSE_BODY_MARKER_HTML</body></html>",
    contentType: "text/html",
    bodyMarker: "RESPONSE_BODY_MARKER_HTML",
  },
  {
    name: "an empty body",
    rawBody: "",
    contentType: "text/plain",
    bodyMarker: "",
  },
  {
    name: "truncated JSON",
    rawBody: '{"Clients":[{"Id":"RESPONSE_BODY_MARKER_TRUNCATED"',
    contentType: "application/json",
    bodyMarker: "RESPONSE_BODY_MARKER_TRUNCATED",
  },
] as const;

let stub: MindbodyStub;
let scratchDir: string;
let client: Client;

beforeAll(async () => {
  scratchDir = mkdtempSync(join(tmpdir(), "mindbody-mcp-unreadable-"));
  stub = await MindbodyStub.start();
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["run", resolve(__dirname, "../src/index.ts")],
    cwd: scratchDir,
    env: buildStubEnv({ apiUrl: stub.apiUrl, scratchDir }),
    stderr: "pipe",
  });
  client = new Client({ name: "unreadable-response-test", version: "0.0.0" });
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

afterEach(() => stub.clearFaults());

const textOf = (result: Awaited<ReturnType<Client["callTool"]>>) =>
  (result.content as Array<{ type: string; text: string }>).map((part) => part.text).join("\n");

describe("tools/call — unreadable 200 replies are errors, not empty lists", () => {
  for (const reply of UNREADABLE_REPLIES) {
    for (const tool of [
      {
        name: "getClients",
        path: CLIENTS_PATH,
        route: "/client/clients",
        arguments: { searchText: "QUERY_MARKER_CLIENTS" },
        listKey: "clients",
        totalKey: "totalClients",
      },
      {
        name: "getStaff",
        path: STAFF_PATH,
        route: "/staff/staff",
        arguments: {},
        listKey: "staff",
        totalKey: "totalStaff",
      },
    ]) {
      it(`${tool.name} returns isError true on ${reply.name}`, async () => {
        stub.setFault("GET", tool.path, {
          status: 200,
          rawBody: reply.rawBody,
          contentType: reply.contentType,
        });
        stub.resetLog();

        const result = await client.callTool({ name: tool.name, arguments: tool.arguments });
        const text = textOf(result);

        expect(result.isError).toBe(true);
        expect(text).toContain(`GET ${tool.route} returned HTTP 200`);
        expect(text).toContain("unreadable body (not valid JSON)");
        expect(text).not.toContain('"clients"');
        expect(text).not.toContain('"staff"');
        expect(text).not.toContain(`"${tool.listKey}"`);
        expect(text).not.toContain(tool.totalKey);
        expect(text).not.toContain("QUERY_MARKER_CLIENTS");
        if (reply.bodyMarker) expect(text).not.toContain(reply.bodyMarker);
        expect(stub.countTo(tool.route, "GET")).toBe(1);
      }, 20_000);
    }
  }

  it("getLocations fails on an unreadable 200 and asks Mindbody again on the next call", async () => {
    stub.setFault("GET", LOCATIONS_PATH, {
      status: 200,
      rawBody: "<html>RESPONSE_BODY_MARKER_LOCATIONS</html>",
      contentType: "text/html",
    });
    stub.resetLog();

    const failed = await client.callTool({ name: "getLocations", arguments: {} });
    expect(failed.isError).toBe(true);
    expect(textOf(failed)).toContain("GET /site/locations returned HTTP 200");
    expect(textOf(failed)).not.toContain("RESPONSE_BODY_MARKER_LOCATIONS");
    expect(stub.countTo("/site/locations", "GET")).toBe(1);

    stub.clearFaults();
    const recovered = await client.callTool({ name: "getLocations", arguments: {} });
    expect(recovered.isError).toBeFalsy();
    const locations = JSON.parse(textOf(recovered)) as {
      locations: Array<{ id: number }>;
      totalLocations: number;
    };
    expect(locations.locations.map((location) => location.id)).toEqual([1, 2]);
    expect(locations.totalLocations).toBe(2);
    expect(stub.countTo("/site/locations", "GET")).toBe(2);
  }, 20_000);

  it("getClients still returns an empty list as a success when the API answers a valid empty page", async () => {
    stub.setFault("GET", CLIENTS_PATH, {
      status: 200,
      body: {
        Clients: [],
        PaginationResponse: { RequestedLimit: 200, RequestedOffset: 0, PageSize: 0, TotalResults: 0 },
      },
    });

    const result = await client.callTool({ name: "getClients", arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(textOf(result))).toEqual({ clients: [], totalClients: 0 });
  }, 20_000);
});
