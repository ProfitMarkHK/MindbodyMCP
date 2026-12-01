/**
 * Gate 13 type assertions. Never run: `bun run typecheck` compiles this file
 * through tsconfig.typecheck.json. Each `@ts-expect-error` marks a way to read a
 * paginated Mindbody GET as one page; if one ever compiles, the directive is
 * unused and the typecheck fails. The name does not match bun's test globs on
 * purpose. tests/pagination-gate.test.ts checks this file stays wired in.
 */
import { fetchAllPages, type IMindbodyClient, type MindbodyApiClient } from '../src/api/client.js';

declare const client: IMindbodyClient;
declare const concrete: MindbodyApiClient;
declare const somePath: string;

export async function gate13(): Promise<void> {
  // Allowed: a single GET on a path the spec does not paginate, a paginated one through the pager, a spec POST.
  await client.get('/class/classvisits');
  await concrete.get('/site/activationcode');
  await fetchAllPages(client, '/class/classes', {}, 'Classes');
  await client.post('/class/addclienttoclass', {});

  const hoisted = '/class/classes';
  const methodAsValue = client.get;

  // @ts-expect-error paginated path through a single get
  await client.get('/class/classes');
  // @ts-expect-error paginated path with params but no Limit/Offset
  await client.get('/class/classes', { params: { StartDateTime: '2026-01-01' } });
  // @ts-expect-error paginated path on the concrete client (the exported mindbodyClient)
  await concrete.get('/class/classes');
  // @ts-expect-error hoisted constant
  await client.get(hoisted);
  // @ts-expect-error method taken as a value
  await methodAsValue('/class/classes');
  // @ts-expect-error computed member
  await client['get']('/class/classes');
  // @ts-expect-error a path typed string
  await client.get(somePath);
  // @ts-expect-error non-paginated path through the pager
  await fetchAllPages(client, '/class/classvisits', {}, 'Visits');
  // @ts-expect-error GET path not in the spec
  await client.get('/class/nosuchpath');
  // @ts-expect-error POST path not in the spec
  await client.post('/class/nosuchpath');
  // @ts-expect-error request() is not on the interface
  await client.request({ url: '/class/classes' });
}
