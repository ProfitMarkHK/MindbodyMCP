export const MAX_READ_AHEAD_REQUESTS = 8;

let activeRequests = 0;
const waiting: Array<() => void> = [];

async function withRequestSlot<T>(work: () => Promise<T>): Promise<T> {
  if (activeRequests >= MAX_READ_AHEAD_REQUESTS) {
    await new Promise<void>((resolve) => waiting.push(resolve));
  } else {
    activeRequests += 1;
  }
  try {
    return await work();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else activeRequests -= 1;
  }
}

type SettledPage = { ok: true; response: any } | { ok: false };

interface PlannedPage {
  offset: number;
  settled: Promise<SettledPage>;
}

export class PageReadAhead {
  private planned: PlannedPage[] = [];
  private nextOffset = 0;
  private endOffset = 0;

  constructor(
    private readonly request: (offset: number) => Promise<any>,
    private readonly pageSize: number,
    private readonly pagesAhead: number = 0
  ) {}

  plan(fromOffset: number, expectedRows: number): void {
    this.nextOffset = fromOffset;
    this.endOffset = expectedRows;
    this.fill();
  }

  async read(offset: number): Promise<any> {
    if (this.planned[0]?.offset !== offset) {
      this.stop();
      return this.request(offset);
    }
    const page = await this.planned.shift()!.settled;
    if (!page.ok) {
      this.stop();
      return this.request(offset);
    }
    this.fill();
    return page.response;
  }

  private stop(): void {
    this.planned = [];
    this.endOffset = 0;
  }

  private fill(): void {
    while (this.planned.length < this.pagesAhead && this.nextOffset < this.endOffset) {
      const offset = this.nextOffset;
      const settled = withRequestSlot(() => this.request(offset)).then(
        (response): SettledPage => ({ ok: true, response }),
        (): SettledPage => ({ ok: false })
      );
      this.planned.push({ offset, settled });
      this.nextOffset += this.pageSize;
    }
  }
}
