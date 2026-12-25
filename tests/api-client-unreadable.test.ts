import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { mindbodyAuth } from "../src/api/auth.js";
import { MindbodyApiClient, fetchAllPages } from "../src/api/client.js";

const SAVED_API_KEY = process.env.MINDBODY_API_KEY;
const savedGetAuthHeaders = mindbodyAuth.getAuthHeaders;
const servers: Array<{ stop(): void }> = [];

beforeAll(() => {
  process.env.MINDBODY_API_KEY = "stub";
  mindbodyAuth.getAuthHeaders = async () => ({ "Api-Key": "stub" });
});

afterAll(() => {
  mindbodyAuth.getAuthHeaders = savedGetAuthHeaders;
  if (SAVED_API_KEY === undefined) delete process.env.MINDBODY_API_KEY;
  else process.env.MINDBODY_API_KEY = SAVED_API_KEY;
});

afterEach(() => {
  for (const server of servers.splice(0)) server.stop();
});

function serve(respond: () => Response) {
  const state = { hits: 0, urls: [] as string[], rawBodies: [] as string[] };
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const rawBody = await request.text();
      state.hits += 1;
      state.urls.push(request.url);
      state.rawBodies.push(rawBody);
      return respond();
    },
  });
  servers.push(server);
  return { state, apiUrl: `http://127.0.0.1:${server.port}` };
}

const client = (apiUrl: string) => new MindbodyApiClient({ apiUrl, retryDelayMs: 1, readOnly: false });

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected the request to fail");
}

const UNREADABLE_REPLIES = [
  {
    name: "an HTML page",
    body: "<html><body>BODY_MARKER_HTML</body></html>",
    contentType: "text/html",
    bodyMarker: "BODY_MARKER_HTML",
  },
  {
    name: "an empty body",
    body: "",
    contentType: "text/plain",
    bodyMarker: "",
  },
  {
    name: "truncated JSON",
    body: '{"ActivationCode":"BODY_MARKER_TRUNCATED"',
    contentType: "application/json",
    bodyMarker: "BODY_MARKER_TRUNCATED",
  },
] as const;

describe("MindbodyApiClient — an unreadable 200 is an error", () => {
  for (const reply of UNREADABLE_REPLIES) {
    it(`rejects a direct GET answered 200 with ${reply.name}, without leaking the query or body`, async () => {
      const { state, apiUrl } = serve(
        () => new Response(reply.body, { status: 200, headers: { "Content-Type": reply.contentType } })
      );
      const queryMarker = `QUERY_MARKER_${reply.name.replace(/\s+/g, "_").toUpperCase()}`;

      const error = await rejection(
        client(apiUrl).get("/site/activationcode", {
          params: { SearchText: queryMarker, ClientId: "CLIENT_MARKER_GET" },
        })
      );

      expect(error.message).toContain("Mindbody API Error: GET /site/activationcode returned HTTP 200");
      expect(error.message).toContain("unreadable body (not valid JSON)");
      expect(error.message).not.toContain(queryMarker);
      expect(error.message).not.toContain("CLIENT_MARKER_GET");
      if (reply.bodyMarker) expect(error.message).not.toContain(reply.bodyMarker);
      expect(state.urls[0]).toContain(queryMarker);
      expect(state.hits).toBe(1);
    });
  }

  it("rejects a POST answered 200 with an unreadable body after one request and says the write may have been applied", async () => {
    const responseMarker = "RESPONSE_BODY_MARKER_POST";
    const requestMarker = "REQUEST_BODY_MARKER_POST";
    const queryMarker = "QUERY_MARKER_POST";
    const { state, apiUrl } = serve(
      () => new Response(`<html>${responseMarker}</html>`, { status: 200, headers: { "Content-Type": "text/html" } })
    );

    const error = await rejection(
      client(apiUrl).post(
        "/client/addclient",
        { FirstName: requestMarker },
        { params: { SearchText: queryMarker } }
      )
    );

    expect(error.message).toMatch(/^Mindbody API Error: POST \/client\/addclient returned HTTP 200/);
    expect(error.message).toContain("unreadable body (not valid JSON)");
    expect(error.message).toContain("NOT retried");
    expect(error.message).toContain("write may already have been applied");
    expect(error.message).toContain("Reconcile before retrying");
    expect(error.message).not.toContain(responseMarker);
    expect(error.message).not.toContain(requestMarker);
    expect(error.message).not.toContain(queryMarker);
    expect(state.hits).toBe(1);
    expect(JSON.parse(state.rawBodies[0])).toEqual({ FirstName: requestMarker });
    expect(state.urls[0]).toContain(queryMarker);
  });

  it("still returns a valid empty page with TotalResults 0 as a success", async () => {
    const { state, apiUrl } = serve(() =>
      Response.json({
        Clients: [],
        PaginationResponse: { RequestedLimit: 200, RequestedOffset: 0, PageSize: 0, TotalResults: 0 },
      })
    );

    expect(await fetchAllPages(client(apiUrl), "/client/clients", {}, "Clients")).toEqual({
      items: [],
      totalResults: 0,
    });
    expect(state.hits).toBe(1);
  });
});
