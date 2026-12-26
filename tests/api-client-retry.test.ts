import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { createServer as createTcpServer, type Server as TcpServer } from "node:net";
import { MindbodyApiClient } from "../src/api/client.js";
import { mindbodyAuth } from "../src/api/auth.js";
import { MAX_BACKOFFS, nextStep, type RequestFailure, type RetryStep } from "../src/api/retryPolicy.js";

const SAVED_ENV = {
  MINDBODY_API_KEY: process.env.MINDBODY_API_KEY,
};
const savedGetAuthHeaders = mindbodyAuth.getAuthHeaders;

beforeAll(() => {
  process.env.MINDBODY_API_KEY = "stub";
  mindbodyAuth.getAuthHeaders = async () => ({ "Api-Key": "stub" });
});

afterAll(() => {
  mindbodyAuth.getAuthHeaders = savedGetAuthHeaders;
  for (const [key, value] of Object.entries(SAVED_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const servers: Array<{ stop(): void } | TcpServer> = [];
afterEach(() => {
  for (const server of servers.splice(0)) {
    if ("stop" in server) server.stop();
    else server.close();
  }
});

function httpServer(respond: (hit: number) => Response) {
  const state = { hits: 0 };
  const server = Bun.serve({ port: 0, fetch: () => respond(++state.hits) });
  servers.push(server);
  return { state, url: `http://127.0.0.1:${server.port}` };
}

async function droppingServer() {
  const state = { hits: 0 };
  const server = createTcpServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", () => {
      state.hits += 1;
      socket.destroy();
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return { state, url: `http://127.0.0.1:${port}` };
}

const json = (status: number, body: unknown) => Response.json(body, { status });
const client = (apiUrl: string) => new MindbodyApiClient({ apiUrl, retryDelayMs: 1, readOnly: false });

describe("MindbodyApiClient.request — GET retry is unchanged", () => {
  it("retries a 5xx and returns the first good answer", async () => {
    const { state, url } = httpServer((hit) => (hit < 3 ? json(503, {}) : json(200, { ok: hit })));
    expect(await client(url).get("/x")).toEqual({ ok: 3 });
    expect(state.hits).toBe(3);
  });

  it("gives up after the first attempt plus 3 retries, with the plain API error", async () => {
    const { state, url } = httpServer(() => json(502, {}));
    await expect(client(url).get("/x")).rejects.toThrow(/^API Error: 502/);
    expect(state.hits).toBe(4);
  });

  it("retries a lost response", async () => {
    const { state, url } = await droppingServer();
    await expect(client(url).get("/x")).rejects.toThrow(/^Network Error/);
    expect(state.hits).toBe(4);
  });

  it("follows a redirect", async () => {
    const { state, url } = httpServer((hit) => (hit === 1 ? new Response(null, { status: 302, headers: { Location: "/moved" } }) : json(200, { ok: hit })));
    expect(await client(url).get("/x")).toEqual({ ok: 2 });
    expect(state.hits).toBe(2);
  });

  it("does not retry a 4xx", async () => {
    const { state, url } = httpServer(() => json(404, { Error: { Message: "nope", Code: "NotFound" } }));
    await expect(client(url).get("/x")).rejects.toThrow("Mindbody API Error: nope (Code: NotFound)");
    expect(state.hits).toBe(1);
  });
});

describe("MindbodyApiClient.request — a POST is replayed only once and only after a 401 (nothing was applied); a 5xx or lost response is never replayed (v6 has no idempotency key)", () => {
  it("does not replay a POST the server applied before it returned 500", async () => {
    const applied: unknown[] = [];
    const server = Bun.serve({
      port: 0,
      fetch: async (req) => {
        applied.push(await req.json());
        return json(500, { Error: { Message: "boom after commit", Code: "ServerError" } });
      },
    });
    servers.push(server);

    const error = await client(`http://127.0.0.1:${server.port}`)
      .post("/sale/checkoutshoppingcart", { ClientId: "1" })
      .catch((e: Error) => e);

    expect(applied).toEqual([{ ClientId: "1" }]);
    expect((error as Error).message).toMatch(
      /^Mindbody API Error: boom after commit \(Code: ServerError\)\. The POST \/sale\/checkoutshoppingcart was NOT retried/
    );
    expect((error as Error).message).toMatch(/no idempotency key/);
    expect((error as Error).message).toMatch(/Reconcile before retrying/);
  });

  it("does not replay a POST whose response was lost", async () => {
    const { state, url } = await droppingServer();
    await expect(client(url).post("/appointment/updateappointment", {})).rejects.toThrow(/^Network Error.*NOT retried/);
    expect(state.hits).toBe(1);
  });

  it("reports a 4xx on a POST as before, without the reconcile advice", async () => {
    const { state, url } = httpServer(() => json(400, { Error: { Message: "bad", Code: "InvalidClient" } }));
    const error = await client(url).post("/client/addclient", {}).catch((e: Error) => e);
    expect((error as Error).message).toBe("Mindbody API Error: bad (Code: InvalidClient)");
    expect(state.hits).toBe(1);
  });

  it("still re-authenticates and replays once on a 401 (nothing was applied)", async () => {
    const { state, url } = httpServer((hit) => (hit === 1 ? json(401, {}) : json(200, { done: true })));
    expect(await client(url).post("/class/addclienttoclass", {})).toEqual({ done: true });
    expect(state.hits).toBe(2);
  });
});

describe("MindbodyApiClient.request - a DELETE is a write: never replayed after a 5xx, replayed once after a 401", () => {
  it("does not replay a DELETE the server applied before it returned 500", async () => {
    const { state, url } = httpServer(() =>
      json(500, { Error: { Message: "boom after delete", Code: "ServerError" } })
    );
    const error = await client(url)
      .delete("/client/deletecontactlog", { params: { ClientId: "c-1", ContactLogId: 7 } })
      .catch((e: Error) => e);
    expect(state.hits).toBe(1);
    expect((error as Error).message).toMatch(
      /^Mindbody API Error: boom after delete \(Code: ServerError\)\. The DELETE \/client\/deletecontactlog was NOT retried/
    );
  });

  it("re-authenticates and replays a DELETE once on a 401 (nothing was applied)", async () => {
    const { state, url } = httpServer((hit) => (hit === 1 ? json(401, {}) : json(200, {})));
    expect(await client(url).delete("/client/deletecontactlog", { params: { ClientId: "c-1", ContactLogId: 7 } })).toEqual({});
    expect(state.hits).toBe(2);
  });

  it("accepts the documented empty 200 for a contact log deletion", async () => {
    const { state, url } = httpServer(() => new Response(null, { status: 200 }));
    expect(await client(url).delete("/client/deletecontactlog")).toBeUndefined();
    expect(state.hits).toBe(1);
  });

  it("sends the query parameters: ClientId and ContactLogId", async () => {
    let seenUrl = "";
    const server = Bun.serve({
      port: 0,
      fetch: (req) => {
        seenUrl = req.url;
        return json(200, {});
      },
    });
    servers.push(server);
    await client(`http://127.0.0.1:${server.port}`).delete("/client/deletecontactlog", {
      params: { ClientId: "c-1", ContactLogId: 7 },
    });
    const parsed = new URL(seenUrl);
    expect(parsed.pathname).toBe("/client/deletecontactlog");
    expect(parsed.searchParams.get("ClientId")).toBe("c-1");
    expect(parsed.searchParams.get("ContactLogId")).toBe("7");
  });
});

describe("nextStep — one policy decides reauth and backoff", () => {
  const fresh = { reauthUsed: false, backoffs: 0 };
  const rows: Array<[RequestFailure, { reauthUsed: boolean; backoffs: number }, string, RetryStep]> = [
    ["unauthorized", fresh, "GET", "reauth"],
    ["unauthorized", fresh, "POST", "reauth"],
    ["unauthorized", { reauthUsed: true, backoffs: 0 }, "GET", "fail"],
    ["unauthorized", { reauthUsed: true, backoffs: 2 }, "POST", "fail"],
    ["transient", fresh, "GET", "backoff"],
    ["transient", { reauthUsed: true, backoffs: MAX_BACKOFFS - 1 }, "HEAD", "backoff"],
    ["transient", fresh, "OPTIONS", "backoff"],
    ["transient", { reauthUsed: false, backoffs: MAX_BACKOFFS }, "GET", "fail"],
    ["transient", fresh, "POST", "fail-unreconciled"],
    ["transient", fresh, "DELETE", "fail-unreconciled"],
    ["transient", { reauthUsed: true, backoffs: 0 }, "PUT", "fail-unreconciled"],
    ["final", fresh, "GET", "fail"],
    ["final", fresh, "POST", "fail"],
  ];
  for (const [failure, state, method, step] of rows) {
    it(`${failure} on ${method} with ${JSON.stringify(state)} → ${step}`, () => {
      expect(nextStep(failure, state, method)).toBe(step);
    });
  }
});

describe("MindbodyApiClient.request — reauth is once per call, not once per attempt", () => {
  const alternating = (hit: number) => (hit % 2 === 1 ? json(401, {}) : json(503, {}));

  it("sends a GET at most 5 times: the first attempt, one reauth and three backoffs", async () => {
    const reset = spyOn(mindbodyAuth, "resetTokenState");
    try {
      const { state, url } = httpServer((hit) => (hit === 1 ? json(401, {}) : json(503, {})));
      await expect(client(url).get("/x")).rejects.toThrow(/^API Error: 503/);
      expect(state.hits).toBe(5);
      expect(reset).toHaveBeenCalledTimes(1);
    } finally {
      reset.mockRestore();
    }
  });

  it("fails a GET on the second 401 even after a backoff, with one token reset", async () => {
    const reset = spyOn(mindbodyAuth, "resetTokenState");
    try {
      const { state, url } = httpServer(alternating);
      await expect(client(url).get("/x")).rejects.toThrow(/^Mindbody Auth Error \(401\)/);
      expect(state.hits).toBe(3);
      expect(reset).toHaveBeenCalledTimes(1);
    } finally {
      reset.mockRestore();
    }
  });

  it("fails a GET answered 401 twice in a row after two sends", async () => {
    const { state, url } = httpServer(() => json(401, {}));
    await expect(client(url).get("/x")).rejects.toThrow(/^Mindbody Auth Error \(401\)/);
    expect(state.hits).toBe(2);
  });

  it("sends a POST twice against 401 then 503, and asks to reconcile", async () => {
    const { state, url } = httpServer(alternating);
    await expect(client(url).post("/class/addclienttoclass", {})).rejects.toThrow(/was NOT retried.*Reconcile before retrying/s);
    expect(state.hits).toBe(2);
  });
});
