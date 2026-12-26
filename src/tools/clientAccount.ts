import { fetchAllPages, mindbodyClient, type IMindbodyClient } from '../api/client.js';
import { Client, ClientContract, ClientMembership } from '../types/mindbody.js';

interface MembershipSummary {
  id: number;
  name: string;
  remainingClasses?: number;
  activeDate: string;
  expirationDate?: string;
  paymentDate?: string;
  programName?: string;
  programId?: number;
  siteId: number;
  iconCode?: string;
  action?: string;
}

interface ContractSummary {
  id: number;
  contractId?: number;
  name: string;
  soldDate?: string;
  startDate: string;
  endDate?: string;
  autopayStatus?: string;
  autoRenewing?: boolean;
  isMonthToMonth?: boolean;
  terminationDate?: string;
  siteId: number;
}

export function toMembership(membership: ClientMembership): MembershipSummary {
  return {
    id: membership.Id,
    name: membership.Name,
    remainingClasses: membership.Remaining,
    activeDate: membership.ActiveDate,
    expirationDate: membership.ExpirationDate,
    paymentDate: membership.PaymentDate,
    programName: membership.Program?.Name,
    programId: membership.Program?.Id,
    siteId: membership.SiteId,
    iconCode: membership.IconCode,
    action: membership.Action,
  };
}

export function toContract(contract: ClientContract): ContractSummary {
  return {
    id: contract.Id,
    contractId: contract.ContractID,
    name: contract.ContractName,
    soldDate: contract.AgreementDate,
    startDate: contract.StartDate,
    endDate: contract.EndDate,
    autopayStatus: contract.AutopayStatus,
    autoRenewing: contract.AutoRenewing,
    isMonthToMonth: contract.IsMonthToMonth,
    terminationDate: contract.TerminationDate,
    siteId: contract.SiteId,
  };
}

export async function getClientMembershipsTool(
  clientId: string,
  locationId?: number,
  client: IMindbodyClient = mindbodyClient
): Promise<{
  memberships: MembershipSummary[];
  totalMemberships: number;
}> {
  const { items: membershipRows } = await fetchAllPages<ClientMembership>(
    client,
    '/client/activeclientmemberships',
    {
      ClientId: clientId,
      LocationId: locationId,
    },
    'ClientMemberships'
  );

  const memberships = membershipRows.map(toMembership);

  return {
    memberships,
    totalMemberships: memberships.length,
  };
}

export async function getClientAccountBalancesTool(
  clientId: string,
  client: IMindbodyClient = mindbodyClient
): Promise<{
  accountBalance: number;
  creditCard?: {
    cardType?: string;
    lastFour?: string;
  };
}> {
  const { items: balanceRows } = await fetchAllPages<Client>(
    client,
    '/client/clientaccountbalances',
    { ClientIds: [clientId] },
    'Clients'
  );

  const clientData = balanceRows[0];
  if (!clientData) {
    throw new Error(`Client ${clientId} not found: Mindbody returned no account balance for this id.`);
  }
  const card = clientData.ClientCreditCard;
  return {
    accountBalance: clientData.AccountBalance || 0,
    creditCard: card ? {
      cardType: card.CardType,
      lastFour: card.LastFour,
    } : undefined,
  };
}

export async function getClientContractsTool(
  clientId: string,
  client: IMindbodyClient = mindbodyClient
): Promise<{
  contracts: ContractSummary[];
  totalContracts: number;
}> {
  const { items: contractsRaw, totalResults } = await fetchAllPages<ClientContract>(
    client,
    '/client/clientcontracts',
    { ClientId: clientId },
    'Contracts'
  );

  const contracts = contractsRaw.map(toContract);

  return {
    contracts,
    totalContracts: totalResults || contracts.length,
  };
}
