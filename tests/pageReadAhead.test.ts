import { describe, expect, it } from "bun:test";
import type { AxiosRequestConfig } from "axios";
import { fetchAllPages, type IMindbodyClient } from "../src/api/client.js";
import { MAX_READ_AHEAD_REQUESTS } from "../src/api/pageReadAhead.js";

type Reply = { rows: number[]; total?: number };

function slowServer(answer: (offset: number, limit: number, attempt: number) => Reply, delayMs = 5) {
  const offsets: number[] = [];
  let inFlight = 0;
  let peak = 0;
  const client = {
    post: async () => { throw new Error("unused"); },
    get: async (_url: string, config?: AxiosRequestConfig) => {
      const { Offset, Limit } = config!.params;
      offsets.push(Offset);
      const attempt = offsets.filter((offset) => offset === Offset).length;
      const early = Offset > 0 ? 1 : 0;
      inFlight += early;
      peak = Math.max(peak, inFlight);
      try {
        await Bun.sleep(delayMs + (Offset % 3) * delayMs);
        const { rows, total } = answer(Offset, Limit, attempt);
        return { Things: rows.map((Id) => ({ Id })), PaginationResponse: { TotalResults: total } };
      } finally {
        inFlight -= early;
      }
    },
  } as unknown as IMindbodyClient;
  return { client, offsets, peak: () => peak };
}

const range = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
const slice = (total: number, offset: number, limit: number) => range(total).slice(offset, offset + limit);
const read = (client: IMindbodyClient, options = {}) =>
  fetchAllPages<{ Id: number }>(client, "/sale/sales", {}, "Things", 10, { pagesAhead: 4, ...options });
const idsOf = ({ items }: { items: Array<{ Id: number }> }) => items.map((item) => item.Id);

describe("fetchAllPages with pagesAhead", () => {
  it("returns every row in offset order, asks for each page once and overlaps the requests", async () => {
    const server = slowServer((offset, limit) => ({ rows: slice(95, offset, limit), total: 95 }));
    expect(idsOf(await read(server.client))).toEqual(range(95));
    expect([...server.offsets].sort((a, b) => a - b)).toEqual([0, 10, 20, 30, 40, 50, 60, 70, 80, 90]);
    expect(server.peak()).toBe(4);
  });

  it("reads one page at a time when pagesAhead is not set", async () => {
    const server = slowServer((offset, limit) => ({ rows: slice(45, offset, limit), total: 45 }));
    await read(server.client, { pagesAhead: undefined });
    expect(server.offsets).toEqual([0, 10, 20, 30, 40]);
    expect(server.peak()).toBe(1);
  });

  it("stops at the real end when an ignored TotalResults overstates the rows", async () => {
    const server = slowServer((offset, limit) => ({ rows: slice(25, offset, limit), total: 60 }));
    expect(idsOf(await read(server.client, { ignoreTotalResults: true }))).toEqual(range(25));
  });

  it("finishes the walk when an ignored TotalResults understates the rows", async () => {
    const server = slowServer((offset, limit) => ({ rows: slice(45, offset, limit), total: 20 }));
    expect(idsOf(await read(server.client, { ignoreTotalResults: true }))).toEqual(range(45));
  });

  it("does not read ahead when the server caps page one below the requested size", async () => {
    const server = slowServer((offset, limit) => ({ rows: slice(30, offset, Math.min(limit, 7)), total: 30 }));
    expect(idsOf(await read(server.client))).toEqual(range(30));
    expect(server.offsets).toEqual([0, 7, 14, 21, 28]);
  });

  it("drops the early pages and misses no row when a later page comes back short", async () => {
    const server = slowServer((offset, limit) => ({ rows: slice(60, offset, offset === 20 ? 6 : limit), total: 60 }));
    expect(idsOf(await read(server.client))).toEqual(range(60));
  });

  it("asks again, alone, for a page whose early request failed", async () => {
    const server = slowServer((offset, limit, attempt) => {
      if (offset === 30 && attempt === 1) throw new Error("429");
      return { rows: slice(80, offset, limit), total: 80 };
    });
    expect(idsOf(await read(server.client))).toEqual(range(80));
  });

  it("fails the whole read when a page keeps failing", async () => {
    const server = slowServer((offset, limit) => {
      if (offset === 30) throw new Error("page down");
      return { rows: slice(80, offset, limit), total: 80 };
    });
    await expect(read(server.client)).rejects.toThrow("page down");
  });

  it("throws, not truncates, when rows end before the promised total", async () => {
    const server = slowServer((offset, limit) => ({ rows: slice(30, offset, limit), total: 60 }));
    await expect(read(server.client)).rejects.toThrow("30 items fetched of TotalResults=60");
  });

  it("keeps early requests from simultaneous reads within the process-wide cap", async () => {
    const server = slowServer((offset, limit) => ({ rows: slice(200, offset, limit), total: 200 }));
    const results = await Promise.all(Array.from({ length: 5 }, () => read(server.client)));
    for (const result of results) expect(idsOf(result)).toEqual(range(200));
    expect(server.peak()).toBe(MAX_READ_AHEAD_REQUESTS);
  });
});
