import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { createServer, type Server, type Socket } from "node:net";
import type { AxiosInstance } from "axios";
import { MindbodyAuthError, mindbodyAuth } from "../src/api/auth.js";
import { MindbodyApiClient } from "../src/api/client.js";
import { addClientArrivalTool } from "../src/tools/clientManagement.js";

const UNKNOWN_OUTCOME =
  "The request failed after it may have reached Mindbody, so the outcome is unknown. " +
  "Check in Mindbody whether the client was checked in before retrying. Details: ";

const savedGetAuthHeaders = mindbodyAuth.getAuthHeaders;
const stubAuthHeaders = async () => ({ "Api-Key": "stub" });

let server: Server;
let apiUrl: string;
let hits = 0;
let answer: (socket: Socket, hit: number) => void;
const sockets = new Set<Socket>();

beforeAll(async () => {
  server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    socket.once("data", () => answer(socket, ++hits));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  apiUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

beforeEach(() => {
  hits = 0;
  mindbodyAuth.getAuthHeaders = stubAuthHeaders;
});

afterEach(() => {
  mindbodyAuth.getAuthHeaders = savedGetAuthHeaders;
  for (const socket of sockets) socket.destroy();
});

afterAll(() => {
  server.close();
});

const reply = (status: number, body: string) => (socket: Socket) => {
  socket.end(
    `HTTP/1.1 ${status} Stub\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`
  );
};
const errorBody = (message: string, code: string) => JSON.stringify({ Error: { Message: message, Code: code } });

const partialReply = (status: number) => (socket: Socket) => {
  socket.write(
    `HTTP/1.1 ${status} OK\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{`,
    () => setTimeout(() => socket.destroy(), 20)
  );
};

function clientWith(
  options: { readOnly?: boolean; timeoutMs?: number; apiUrl?: string; axiosDefaults?: Record<string, unknown> } = {}
): MindbodyApiClient {
  const client = new MindbodyApiClient({ apiUrl: options.apiUrl ?? apiUrl, retryDelayMs: 1, readOnly: options.readOnly ?? false });
  const { defaults } = (client as unknown as { client: AxiosInstance }).client;
  if (options.timeoutMs !== undefined) defaults.timeout = options.timeoutMs;
  Object.assign(defaults, options.axiosDefaults);
  return client;
}

const checkIn = (client = clientWith()) => addClientArrivalTool("c-9", 1, client);

describe("addClientArrivalTool: the outcome is unknown when the request may have reached Mindbody", () => {
  const cases = [
    { name: "a 500", answer: reply(500, errorBody("boom", "ServerError")), detail: "Mindbody API Error: boom (Code: ServerError)" },
    { name: "a 503", answer: reply(503, "{}"), detail: "API Error: 503" },
    { name: "a timeout", answer: () => {}, timeoutMs: 100, detail: "Network Error: timeout of 100ms exceeded" },
    { name: "a dropped connection", answer: (socket: Socket) => socket.destroy(), detail: "Network Error: " },
    { name: "a 200 lost mid-body", answer: partialReply(200), detail: "API Error: 200 - OK. The POST /client/addarrival was NOT retried" },
    { name: "a 200 that stalls mid-body", answer: (socket: Socket) => void socket.write("HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n{"), timeoutMs: 100, detail: "API Error: 200 - OK. " },
    { name: "a 304", answer: reply(304, ""), detail: "API Error: 304" },
    { name: "an unreadable 200", answer: reply(200, "<html>"), detail: "Mindbody API Error: POST /client/addarrival returned HTTP 200" },
  ];

  for (const { name, answer: respond, timeoutMs, detail } of cases) {
    it(`B131: ${name} omits arrivalAdded, says to check before retrying, and is sent once`, async () => {
      answer = respond;
      const result = await checkIn(clientWith({ timeoutMs }));

      expect(result.success).toBe(false);
      expect("arrivalAdded" in result).toBe(false);
      expect(result.message).toStartWith(UNKNOWN_OUTCOME + detail);
      expect(hits).toBe(1);
    });
  }

  it("B131: a 500 on the replay after a 401 is unknown too", async () => {
    answer = (socket, hit) => reply(hit === 1 ? 401 : 500, "{}")(socket);
    const result = await checkIn();

    expect("arrivalAdded" in result).toBe(false);
    expect(result.message).toStartWith(UNKNOWN_OUTCOME);
    expect(hits).toBe(2);
  });

  it("B131: a cancellation after the request was sent is unknown", async () => {
    const cancel = new AbortController();
    answer = () => cancel.abort();
    const result = await checkIn(clientWith({ axiosDefaults: { signal: cancel.signal } }));

    expect("arrivalAdded" in result).toBe(false);
    expect(result.message).toStartWith(UNKNOWN_OUTCOME + "Network Error: canceled");
    expect(hits).toBe(1);
  });

  it("B131: a refused connection is unknown", async () => {
    const result = await checkIn(clientWith({ apiUrl: "http://127.0.0.1:1" }));

    expect("arrivalAdded" in result).toBe(false);
    expect(result.message).toStartWith(UNKNOWN_OUTCOME);
  });
});

describe("addClientArrivalTool: the client was not checked in when Mindbody refused or nothing was sent", () => {
  for (const [status, code] of [[400, "InvalidClient"], [404, "NotFound"]] as const) {
    it(`B131: a ${status} reports arrivalAdded false with the error text`, async () => {
      answer = reply(status, errorBody("refused", code));

      expect(await checkIn()).toEqual({
        success: false,
        arrivalAdded: false,
        message: `Mindbody API Error: refused (Code: ${code})`,
      });
      expect(hits).toBe(1);
    });
  }

  it("B131: a 400 lost mid-body is still a refusal", async () => {
    answer = partialReply(400);

    expect(await checkIn()).toMatchObject({ success: false, arrivalAdded: false });
    expect(hits).toBe(1);
  });

  it("B131: a second 401 reports arrivalAdded false", async () => {
    answer = reply(401, errorBody("denied", "DeniedAccess"));

    expect(await checkIn()).toEqual({
      success: false,
      arrivalAdded: false,
      message: "Mindbody API Error: denied (Code: DeniedAccess)",
    });
    expect(hits).toBe(2);
  });

  const rejectedBeforeDispatch = [
    { name: "an unsupported protocol", options: () => ({ apiUrl: apiUrl.replace("http:", "ftp:") }), detail: "Unsupported protocol ftp:" },
    { name: "an API URL that cannot be parsed", options: () => ({ apiUrl: "http://[" }), detail: "" },
    { name: "an invalid axios option", options: () => ({ axiosDefaults: { httpVersion: 9 } }), detail: "Unsupported protocol version '9'" },
    { name: "a body over the size limit", options: () => ({ axiosDefaults: { maxBodyLength: 1 } }), detail: "Request body larger than maxBodyLength limit" },
  ];

  for (const { name, options, detail } of rejectedBeforeDispatch) {
    it(`B131: ${name} reports arrivalAdded false and sends nothing`, async () => {
      answer = reply(200, JSON.stringify({ ArrivalAdded: true }));
      const result = await checkIn(clientWith(options()));

      expect(result).toMatchObject({ success: false, arrivalAdded: false });
      expect(result.message).toStartWith(`Network Error: ${detail}`);
      expect(result.message).not.toContain("may already have applied");
      expect(hits).toBe(0);
    });
  }

  it("B131: read-only mode reports arrivalAdded false and sends nothing", async () => {
    const result = await checkIn(clientWith({ readOnly: true }));

    expect(result).toMatchObject({ success: false, arrivalAdded: false });
    expect(result.message).not.toContain("outcome is unknown");
    expect(hits).toBe(0);
  });

  for (const failure of [new MindbodyAuthError("sign-in failed"), new Error("token store unreadable")]) {
    it(`B131: a ${failure.name} while preparing the sign-in reports arrivalAdded false and sends nothing`, async () => {
      mindbodyAuth.getAuthHeaders = async () => {
        throw failure;
      };
      const result = await checkIn();

      expect(result).toMatchObject({ success: false, arrivalAdded: false });
      expect(result.message).toContain(failure.message);
      expect(result.message).not.toContain("outcome is unknown");
      expect(result.message).not.toContain("may already have applied");
      expect(hits).toBe(0);
    });
  }
});
