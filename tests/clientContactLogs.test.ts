import { describe, expect, it } from "bun:test";
import { readFileSync } from "fs";
import { resolve } from "path";
import type { AxiosRequestConfig } from "axios";
import type { IMindbodyClient } from "../src/api/client.js";
import {
  addContactLogTool,
  CONTACT_LOG_END_DATE,
  CONTACT_LOG_START_DATE,
  deleteContactLogTool,
  getClientContactLogsTool,
} from "../src/tools/clientManagement.js";
import { SpecValidatingClient } from "./spec-validating-client.js";

const spec = JSON.parse(readFileSync(resolve(__dirname, "../docs/openapi.json"), "utf-8"));

const CLIENT = "c-1001";
const OTHER_CLIENT = "c-1002";

function logRow(id: number, overrides: Record<string, unknown> = {}) {
  return {
    Id: id,
    Text: `Contact log ${id}`,
    ContactMethod: "Email",
    ContactName: "Grace Hopper",
    CreatedDateTime: "2026-03-01T09:00:00",
    FollowupByDate: "2026-03-08T09:00:00",
    Client: { Id: CLIENT, FirstName: "Grace", LastName: "Hopper" },
    CreatedBy: { Id: 42, Name: "Ada Lovelace", FirstName: "Ada", LastName: "Lovelace" },
    ...overrides,
  };
}

class StubClient implements IMindbodyClient {
  readonly gets: Array<{ url: string; params: Record<string, any> }> = [];
  readonly posts: Array<{ url: string; body: any }> = [];
  readonly deletes: Array<{ url: string; params: Record<string, any> }> = [];
  logs: any[];
  pageSize = 2;
  ignoreClientFilter = false;
  getFailure?: Error;
  postFailure?: Error;
  deleteFailure?: Error;
  postResponse: any = { Id: 7001, CreatedBy: { Id: 42, Name: "Ada Lovelace" } };
  private readonly validator = new SpecValidatingClient(spec, {});

  constructor(logs: any[] = []) {
    this.logs = logs;
  }

  async request<T>(): Promise<T> {
    throw new Error("request() is not used");
  }

  async get<T>(url: string, config?: AxiosRequestConfig): Promise<T> {
    await this.validator.get(url, config);
    const params = config?.params ?? {};
    this.gets.push({ url, params });
    if (this.getFailure) throw this.getFailure;
    if (url !== "/client/contactlogs") throw new Error(`unexpected GET ${url}`);
    const visible = this.ignoreClientFilter
      ? this.logs
      : this.logs.filter((log) => String(log.Client?.Id) === String(params.ClientId));
    const offset = Number(params.Offset ?? 0);
    const limit = Math.min(Number(params.Limit ?? this.pageSize), this.pageSize);
    const rows = visible.slice(offset, offset + limit);
    return {
      ContactLogs: rows,
      PaginationResponse: {
        RequestedLimit: Number(params.Limit ?? limit),
        RequestedOffset: offset,
        PageSize: rows.length,
        TotalResults: visible.length,
      },
    } as T;
  }

  async post<T>(url: string, data?: unknown): Promise<T> {
    await this.validator.post(url, data);
    this.posts.push({ url, body: structuredClone(data) });
    if (this.postFailure) throw this.postFailure;
    return this.postResponse as T;
  }

  async delete<T>(url: string, config?: AxiosRequestConfig): Promise<T> {
    await this.validator.delete(url, config);
    const params = config?.params ?? {};
    this.deletes.push({ url, params });
    if (this.deleteFailure) throw this.deleteFailure;
    return {} as T;
  }
}

describe("getClientContactLogsTool", () => {
  it("reads every page and maps CreatedBy staff id and name onto each row", async () => {
    const client = new StubClient([
      logRow(7001),
      logRow(7002, { CreatedBy: { Id: 43, FirstName: "Charles", LastName: "Babbage" } }),
      logRow(7003),
      logRow(7100, { Client: { Id: OTHER_CLIENT } }),
    ]);

    const result = await getClientContactLogsTool(CLIENT, client);

    expect(result.totalContactLogs).toBe(3);
    expect(result.contactLogs.map((row) => row.id)).toEqual([7001, 7002, 7003]);
    expect(result.contactLogs[0]).toEqual({
      id: 7001,
      text: "Contact log 7001",
      contactMethod: "Email",
      contactName: "Grace Hopper",
      createdDateTime: "2026-03-01T09:00:00",
      followupByDate: "2026-03-08T09:00:00",
      createdBy: { id: 42, name: "Ada Lovelace" },
    });
    expect(result.contactLogs[1].createdBy).toEqual({ id: 43, name: "Charles Babbage" });

    expect(client.gets.map((call) => call.params.Offset)).toEqual([0, 2]);
    for (const call of client.gets) {
      expect(call.url).toBe("/client/contactlogs");
      expect(call.params).toMatchObject({
        ClientId: CLIENT,
        StartDate: CONTACT_LOG_START_DATE,
        EndDate: CONTACT_LOG_END_DATE,
        Limit: 200,
      });
    }
  });

  it("falls back to DisplayName when Name is absent, and leaves createdBy undefined when CreatedBy is absent", async () => {
    const client = new StubClient([
      logRow(7001, {
        CreatedBy: { Id: 44, DisplayName: "Charlie", FirstName: "Charles", LastName: "Babbage" },
      }),
      logRow(7002, { CreatedBy: null }),
    ]);

    const result = await getClientContactLogsTool(CLIENT, client);

    expect(result.contactLogs[0].createdBy).toEqual({ id: 44, name: "Charlie" });
    expect(result.contactLogs[1].createdBy).toBeUndefined();
  });

  it("refuses an empty clientId before any request", async () => {
    const client = new StubClient([logRow(7001)]);
    await expect(getClientContactLogsTool("   ", client)).rejects.toThrow("needs a clientId");
    expect(client.gets).toHaveLength(0);
  });
});

describe("addContactLogTool", () => {
  it("sends the documented body and returns the new log ID", async () => {
    const client = new StubClient();
    client.postResponse = { Id: 7001, CreatedBy: { Id: 42, Name: "Ada Lovelace" } };

    const result = await addContactLogTool(CLIENT, "Email", "Follow up about the class pack", true, undefined, client);

    expect(result).toEqual({
      success: true,
      id: 7001,
      message: "Added contact log 7001 for client c-1001",
    });
    expect(client.posts).toEqual([
      {
        url: "/client/addcontactlog",
        body: {
          ClientId: CLIENT,
          ContactMethod: "Email",
          Text: "Follow up about the class pack",
          IsComplete: true,
        },
      },
    ]);
  });

  it("sends IsComplete: false and omits Text when isComplete is false and text is omitted", async () => {
    const client = new StubClient();
    const result = await addContactLogTool(CLIENT, "Phone", undefined, false, false, client);

    expect(result.success).toBe(true);
    expect(client.posts[0].body).toEqual({
      ClientId: CLIENT,
      ContactMethod: "Phone",
      IsComplete: false,
    });
  });

  it("with test: true sends Test: true, returns dryRun: true and no ID, and says CreatedBy is not filled", async () => {
    const client = new StubClient();
    client.postResponse = { Id: 0 };

    const result = await addContactLogTool(CLIENT, "Phone", undefined, undefined, true, client);

    expect(result.success).toBe(true);
    expect(result.dryRun).toBe(true);
    expect("id" in result).toBe(false);
    expect(result.message).toContain("CreatedBy");
    expect(client.posts[0].body).toEqual({
      ClientId: CLIENT,
      ContactMethod: "Phone",
      Test: true,
    });
  });

  it("refuses a non-boolean test, isComplete or text before any request", async () => {
    for (const args of [
      [CLIENT, "Email", undefined, undefined, "true"],
      [CLIENT, "Email", undefined, "yes", true],
      [CLIENT, "Email", 42, undefined, undefined],
    ] as const) {
      const client = new StubClient();
      const result = await addContactLogTool(
        args[0] as string,
        args[1] as string,
        args[2] as string | undefined,
        args[3] as boolean | undefined,
        args[4] as boolean | undefined,
        client
      );
      expect(result.success).toBe(false);
      expect(client.posts).toHaveLength(0);
    }
  });

  it("refuses a missing clientId or contactMethod before any request", async () => {
    for (const [clientId, contactMethod] of [
      ["", "Email"],
      ["   ", "Email"],
      [CLIENT, ""],
      [CLIENT, "   "],
    ]) {
      const client = new StubClient();
      const result = await addContactLogTool(clientId, contactMethod, undefined, undefined, undefined, client);
      expect(result.success).toBe(false);
      expect(client.posts).toHaveLength(0);
    }
  });

  it("ignores test: false in the body and still returns the real log ID", async () => {
    const client = new StubClient();
    client.postResponse = { Id: 7002 };
    const result = await addContactLogTool(CLIENT, "Email", "Hello", undefined, false, client);
    expect(result.id).toBe(7002);
    expect(result.dryRun).toBeUndefined();
    expect("Test" in client.posts[0].body).toBe(false);
  });

  it("reports a failed POST as success: false with the error message", async () => {
    const client = new StubClient();
    client.postFailure = new Error("ContactMethod is required");
    const result = await addContactLogTool(CLIENT, "Email", undefined, undefined, undefined, client);
    expect(result.success).toBe(false);
    expect(result.message).toBe("ContactMethod is required");
    expect(result.id).toBeUndefined();
  });

  it("reports success: false when Mindbody returns no positive contact log ID", async () => {
    const client = new StubClient();
    client.postResponse = { Id: 0 };
    const result = await addContactLogTool(CLIENT, "Email", undefined, undefined, undefined, client);
    expect(result.success).toBe(false);
    expect(result.id).toBeUndefined();
    expect(result.message).toContain("no contact log ID");
  });
});

describe("deleteContactLogTool", () => {
  it("reads the client's logs across pages and sends DELETE with ClientId and ContactLogId when found", async () => {
    const client = new StubClient([logRow(7001), logRow(7002), logRow(7003)]);

    const result = await deleteContactLogTool(CLIENT, 7003, client);

    expect(result).toEqual({
      success: true,
      deleted: true,
      contactLogId: 7003,
      message: "Deleted contact log 7003 for client c-1001",
    });
    expect(client.gets.map((call) => call.params.Offset)).toEqual([0, 2]);
    expect(client.deletes).toEqual([
      {
        url: "/client/deletecontactlog",
        params: { ClientId: CLIENT, ContactLogId: 7003 },
      },
    ]);
  });

  it("refuses a log that is not on the given client, with no DELETE request", async () => {
    const client = new StubClient([logRow(7001), logRow(7100, { Client: { Id: OTHER_CLIENT } })]);

    const result = await deleteContactLogTool(CLIENT, 7100, client);

    expect(result.success).toBe(false);
    expect(result.message).toContain("is not on client c-1001");
    expect(client.deletes).toHaveLength(0);
    expect(client.gets).toHaveLength(1);
  });

  it("refuses a log that the client's log list does not hold at all, with no DELETE request", async () => {
    const client = new StubClient([logRow(7001)]);
    const result = await deleteContactLogTool(CLIENT, 9999, client);
    expect(result.success).toBe(false);
    expect(client.deletes).toHaveLength(0);
  });

  it("refuses a returned log whose Client.Id names another client, with no DELETE request", async () => {
    const client = new StubClient([logRow(7001), logRow(7100, { Client: { Id: OTHER_CLIENT } })]);
    client.ignoreClientFilter = true;

    const result = await deleteContactLogTool(CLIENT, 7100, client);

    expect(result.success).toBe(false);
    expect(client.deletes).toHaveLength(0);
  });

  it("refuses an empty clientId or an invalid contactLogId before any request", async () => {
    for (const [clientId, contactLogId] of [
      ["", 7001],
      ["   ", 7001],
      [CLIENT, 0],
      [CLIENT, -1],
      [CLIENT, 1.5],
      [CLIENT, Number.NaN],
      [CLIENT, undefined],
    ] as const) {
      const client = new StubClient([logRow(7001)]);
      const result = await deleteContactLogTool(clientId as string, contactLogId as number, client);
      expect(result.success).toBe(false);
      expect(client.gets).toHaveLength(0);
      expect(client.deletes).toHaveLength(0);
    }
  });

  it("refuses and sends no DELETE when the contact log read fails", async () => {
    const client = new StubClient([logRow(7001)]);
    client.getFailure = new Error("read timed out");

    const result = await deleteContactLogTool(CLIENT, 7001, client);

    expect(result.success).toBe(false);
    expect(result.message).toContain("Could not read the client's contact logs");
    expect(result.message).toContain("read timed out");
    expect(client.deletes).toHaveLength(0);
  });

  it("reports a failed DELETE as success: false", async () => {
    const client = new StubClient([logRow(7001)]);
    client.deleteFailure = new Error("delete refused");

    const result = await deleteContactLogTool(CLIENT, 7001, client);

    expect(result.success).toBe(false);
    expect(result.message).toBe("delete refused");
    expect(result.deleted).toBeUndefined();
  });
});
