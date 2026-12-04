import { fetchAllPages, type IMindbodyClient } from '../api/client.js';

export const MAX_CLIENT_IDS_PER_REQUEST = 20;

export async function fetchClientsByIds<T extends { Id?: unknown }>(
  client: IMindbodyClient,
  params: Record<string, unknown>,
  clientIds?: string[]
): Promise<{ items: T[]; totalResults: number }> {
  if (!clientIds || clientIds.length === 0) {
    return fetchAllPages<T>(client, '/client/clients', { ...params, ClientIds: clientIds }, 'Clients');
  }

  const ids = [...new Set(clientIds)];
  const firstSeenById = new Map<string, T>();
  for (let i = 0; i < ids.length; i += MAX_CLIENT_IDS_PER_REQUEST) {
    const { items } = await fetchAllPages<T>(
      client,
      '/client/clients',
      { ...params, ClientIds: ids.slice(i, i + MAX_CLIENT_IDS_PER_REQUEST) },
      'Clients'
    );
    for (const row of items) {
      const key = String(row?.Id);
      if (!firstSeenById.has(key)) firstSeenById.set(key, row);
    }
  }
  const items = [...firstSeenById.values()];
  return { items, totalResults: items.length };
}
