import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { loadConfig, NOTE_PREFIX, runContactLogTest, runNoteTest, type Http } from '../scripts/oauth-probe.ts';
import { STUB_FIXTURES } from './support/mindbody-stub.ts';

const CFG = loadConfig({ MB_OAUTH_CLIENT_ID: 'client-123', MINDBODY_API_KEY: STUB_FIXTURES.apiKey });
const RECORD_ID = 555;

type Step = 'read-back' | 'delete' | 're-read';

function mindbodyThatDrops(dropped: Step[]) {
  const sent: string[] = [];
  let deleteSent = false;
  const http: Http = async (url, init) => {
    const method = init?.method ?? 'GET';
    const path = new URL(url).pathname.replace('/public/v6', '');
    sent.push(`${method} ${path}`);
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    if (path === '/client/clients') return json({ Clients: [{ Id: 42 }] });
    if (method === 'POST') return json(String(init?.body).includes('"Test":true') ? { CreatedBy: null } : { Id: RECORD_ID });
    const step: Step = method === 'DELETE' ? 'delete' : deleteSent ? 're-read' : 'read-back';
    if (step === 'delete') deleteSent = true;
    if (dropped.includes(step)) throw new Error('ECONNRESET');
    const rows = step === 'read-back' ? [{ Id: RECORD_ID }] : [];
    return json({ FormulaNotes: rows, ContactLogs: rows });
  };
  return { http, sent };
}

let output: string[] = [];
const spies: { mockRestore(): void }[] = [];

function capture() {
  output = [];
  for (const method of ['log', 'error'] as const) {
    spies.push(spyOn(console, method).mockImplementation((...parts: unknown[]) => {
      output.push(parts.map(String).join(' '));
    }));
  }
}

afterEach(() => {
  while (spies.length) spies.pop()!.mockRestore();
});

const PROBES = [
  {
    record: 'note',
    deletePath: 'DELETE /client/clientformulanote',
    run: (http: Http) => runNoteTest(CFG, STUB_FIXTURES.accessToken, '42', 'test', undefined, undefined, http),
  },
  {
    record: 'contact log',
    deletePath: 'DELETE /client/deletecontactlog',
    run: (http: Http) => runContactLogTest(CFG, STUB_FIXTURES.accessToken, '42', 'test', undefined, true, undefined, http),
  },
];

for (const { record, deletePath, run } of PROBES) {
  describe(`oauth-probe clean-up of its own ${record}`, () => {
    it('deletes the record and exits 0 when every request is answered', async () => {
      capture();
      const { http, sent } = mindbodyThatDrops([]);
      expect(await run(http)).toBe(0);
      expect(sent.filter((call) => call === deletePath)).toHaveLength(1);
      expect(output.join('\n')).toContain(`Deleted ${record} ${RECORD_ID} (HTTP 200)`);
    });

    it('still deletes the record when the read-back request fails, and exits 1', async () => {
      capture();
      const { http, sent } = mindbodyThatDrops(['read-back']);
      expect(await run(http)).toBe(1);
      expect(sent.filter((call) => call === deletePath)).toHaveLength(1);
      const text = output.join('\n');
      expect(text).toContain(`Read-back did not find ${record} ${RECORD_ID}: request failed: ECONNRESET`);
      expect(text).toContain(`Deleted ${record} ${RECORD_ID} (HTTP 200)`);
    });

    for (const step of ['delete', 're-read'] satisfies Step[]) {
      it(`says how to remove the record by hand when the ${step} request fails, and sends one DELETE only`, async () => {
        capture();
        const { http, sent } = mindbodyThatDrops([step]);
        expect(await run(http)).toBe(1);
        expect(sent.filter((call) => call === deletePath)).toHaveLength(1);
        const text = output.join('\n');
        expect(text).toContain(`DELETE NOT CONFIRMED for ${record} ${RECORD_ID}`);
        expect(text).toContain(`Remove it in the web app; its text starts "${NOTE_PREFIX}"`);
      });
    }
  });
}
