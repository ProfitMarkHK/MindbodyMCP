import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { once } from "node:events";
import { connect, createServer, type Server, type Socket } from "node:net";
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

function firstRequestEnd(received: Buffer): number | undefined {
  const headersEnd = received.indexOf("\r\n\r\n");
  if (headersEnd < 0) return undefined;
  const headers = received.subarray(0, headersEnd).toString("latin1");
  if (/^transfer-encoding:/im.test(headers)) throw new Error("the stub counts requests by Content-Length only");
  const end = headersEnd + 4 + Number(/^content-length: *(\d+)/im.exec(headers)?.[1] ?? 0);
  return received.length >= end ? end : undefined;
}

beforeAll(async () => {
  server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    let received = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      for (let end = firstRequestEnd(received); end !== undefined; end = firstRequestEnd(received)) {
        received = received.subarray(end);
        answer(socket, ++hits);
      }
    });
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
const redirect = (status: number) => (socket: Socket) => {
  socket.end(`HTTP/1.1 ${status} Stub\r\nLocation: ${apiUrl}/moved\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
};
const errorBody = (message: string, code: string) => JSON.stringify({ Error: { Message: message, Code: code } });

const stalledReply = (status: number) => (socket: Socket) => {
  socket.write(`HTTP/1.1 ${status} Stub\r\nContent-Length: 100\r\n\r\n{`);
};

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
    { name: "a timeout", answer: () => {}, timeoutMs: 1000, detail: "Network Error: timeout of 1000ms exceeded" },
    { name: "a dropped connection", answer: (socket: Socket) => socket.destroy(), detail: "Network Error: " },
    { name: "a 200 lost mid-body", answer: partialReply(200), detail: "API Error: 200 - OK. The POST /client/addarrival was NOT retried" },
    { name: "a 200 that stalls mid-body", answer: stalledReply(200), timeoutMs: 1000, detail: "Network Error: timeout of 1000ms exceeded" },
    { name: "a 400 that stalls mid-body", answer: stalledReply(400), timeoutMs: 1000, detail: "Network Error: timeout of 1000ms exceeded" },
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

  const redirects = [
    { status: 302, target: "a 404", answerAtTarget: reply(404, "{}") },
    { status: 302, target: "a 401", answerAtTarget: reply(401, "{}") },
    { status: 307, target: "a 200", answerAtTarget: reply(200, JSON.stringify({ ArrivalAdded: true })) },
  ];

  for (const { status, target, answerAtTarget } of redirects) {
    it(`B131: a ${status} to ${target} is not followed, omits arrivalAdded, and is sent once`, async () => {
      answer = (socket, hit) => (hit === 1 ? redirect(status) : answerAtTarget)(socket);
      const result = await checkIn();

      expect(result.success).toBe(false);
      expect("arrivalAdded" in result).toBe(false);
      expect(result.message).toStartWith(`${UNKNOWN_OUTCOME}API Error: ${status}`);
      expect(hits).toBe(1);
    });
  }

  it("B131: the stub counts a second request on a reused connection", async () => {
    answer = (socket) => void socket.write("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n");
    const request = "POST /x HTTP/1.1\r\nContent-Length: 2\r\n\r\n{}";
    const socket = connect(Number(new URL(apiUrl).port), "127.0.0.1");
    for (const expected of [1, 2]) {
      socket.write(request);
      await once(socket, "data");
      expect(hits).toBe(expected);
    }
    socket.destroy();
  });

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
