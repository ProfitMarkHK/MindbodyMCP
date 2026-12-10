import { mindbodyClient, type IMindbodyClient } from '../api/client.js';
import { classCache, SimpleCache } from '../cache/index.js';
import { ClientServiceWithActivationType, GetClientCompleteInfoResponse } from '../types/mindbody.js';
import { toContract, toMembership } from './clientAccount.js';
import { nameFor } from './clientActivity.js';
import { locationNames } from './lookups.js';

function toService(service: ClientServiceWithActivationType) {
  return {
    id: service.Id,
    productId: service.ProductId,
    name: service.Name,
    count: service.Count,
    remaining: service.Remaining,
    current: service.Current,
    activeDate: service.ActiveDate,
    expirationDate: service.ExpirationDate,
    paymentDate: service.PaymentDate,
    programName: service.Program?.Name,
    programId: service.Program?.Id,
    siteId: service.SiteId,
    activationType: service.ActivationType,
    cannotPayForClassesBeforeActivation: service.CannotPayForClassesBeforeActivation,
  };
}

const REQUIRED_CLIENT_DATA_VALUES_THE_API_HONOURS = ['Services', 'Contracts', 'Memberships', 'ArrivalPrograms'] as const;
type RequiredClientData = (typeof REQUIRED_CLIENT_DATA_VALUES_THE_API_HONOURS)[number];

export interface ClientCompleteInfoOptions {
  requiredClientData?: ReadonlyArray<RequiredClientData>;
  showActiveOnly?: boolean;
  startDate?: string;
}

function requiredClientDataParam(options: ClientCompleteInfoOptions): string[] | undefined {
  if (options.requiredClientData === undefined) return undefined;
  const invalid = options.requiredClientData.filter(
    (value) => !(REQUIRED_CLIENT_DATA_VALUES_THE_API_HONOURS as readonly string[]).includes(value)
  );
  if (invalid.length > 0) {
    throw new Error(
      `requiredClientData accepts only Services, Contracts, Memberships and ArrivalPrograms. ` +
      `The Mindbody API ignores any other value silently and returns every collection instead: ${invalid.join(', ')}`
    );
  }
  if (options.requiredClientData.length === 0) return undefined;
  return [...options.requiredClientData];
}

function toClient(record: GetClientCompleteInfoResponse['Client']) {
  if (!record) return undefined;
  return {
    id: record.Id,
    firstName: record.FirstName,
    lastName: record.LastName,
    accountBalance: record.AccountBalance,
  };
}

function toArrival(arrival: NonNullable<GetClientCompleteInfoResponse['ClientArrivals']>[number], locations: Map<number, string>) {
  return {
    arrivalProgramId: arrival.ArrivalProgramID,
    arrivalProgramName: arrival.ArrivalProgramName,
    canAccess: arrival.CanAccess,
    locations: (arrival.LocationsIDs ?? []).map((id) => ({ id, name: nameFor(locations, id) })),
  };
}

function completeInfoResult(response: GetClientCompleteInfoResponse, locations: Map<number, string>) {
  const arrivalRows = response.ClientArrivals ?? [];
  return {
    client: toClient(response.Client),
    services: (response.ClientServices ?? []).map(toService),
    contracts: (response.ClientContracts ?? []).map(toContract),
    memberships: (response.ClientMemberships ?? []).map(toMembership),
    arrivals: arrivalRows.map((arrival) => toArrival(arrival, locations)),
  };
}

export async function getClientCompleteInfoTool(
  clientId: string,
  options: ClientCompleteInfoOptions = {},
  client: IMindbodyClient = mindbodyClient,
  cache: SimpleCache = classCache
): Promise<{
  client?: {
    id: string;
    firstName: string;
    lastName: string;
    accountBalance?: number;
  };
  services: Array<ReturnType<typeof toService>>;
  contracts: Array<ReturnType<typeof toContract>>;
  memberships: Array<ReturnType<typeof toMembership>>;
  arrivals: Array<{
    arrivalProgramId: number;
    arrivalProgramName?: string;
    canAccess: boolean;
    locations: Array<{ id: number; name?: string }>;
  }>;
}> {
  const params: Record<string, unknown> = { ClientId: clientId };
  const requiredClientData = requiredClientDataParam(options);
  if (requiredClientData) params.RequiredClientData = requiredClientData;
  if (options.showActiveOnly === true) params.ShowActiveOnly = true;
  if (options.startDate !== undefined) params.StartDate = options.startDate;

  const response = await client.get<GetClientCompleteInfoResponse>('/client/clientcompleteinfo', {
    params,
  });

  const arrivalRows = response.ClientArrivals ?? [];
  const anyArrivalToName = arrivalRows.length > 0;
  const locations = anyArrivalToName ? await locationNames(client, cache) : new Map<number, string>();

  return completeInfoResult(response, locations);
}
