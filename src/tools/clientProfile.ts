import { mindbodyClient, type IMindbodyClient } from '../api/client.js';
import { fetchClientsByIds } from '../utils/clientBatch.js';
import { nonBooleanFlagRefusal } from '../utils/booleanFlags.js';
import { errorMessage } from '../utils/errors.js';
import {
  AddClientResponse,
  ClientWithSuspensionInfo,
  UpdateClientResponse,
} from '../types/mindbody.js';

export async function getClientsTool(
  searchText?: string,
  clientIds?: string[],
  lastModifiedDate?: string,
  isProspect?: boolean,
  client: IMindbodyClient = mindbodyClient
): Promise<{
  clients: Array<{
    id: string;
    firstName: string;
    lastName: string;
    email?: string;
    phone?: string;
    birthDate?: string;
    addressLine1?: string;
    city?: string;
    state?: string;
    postalCode?: string;
    country?: string;
    isProspect: boolean;
    isOptedIn: boolean;
    liability?: {
      isReleased: boolean;
      agreedDate?: string;
    };
    emergencyContact?: {
      name: string;
      phone?: string;
      relationship?: string;
    };
    createdDate: string;
    status: string;
    membershipIcon?: number;
  }>;
  totalClients: number;
}> {
  const { items: clientRows, totalResults } = await fetchClientsByIds<ClientWithSuspensionInfo>(
    client,
    {
      SearchText: searchText,
      LastModifiedDate: lastModifiedDate,
      IsProspect: isProspect,
    },
    clientIds
  );

  const clients = clientRows.map((client: ClientWithSuspensionInfo) => ({
    id: client.Id,
    firstName: client.FirstName,
    lastName: client.LastName,
    email: client.Email,
    phone: client.MobilePhone || client.HomePhone,
    birthDate: client.BirthDate,
    addressLine1: client.AddressLine1,
    city: client.City,
    state: client.State,
    postalCode: client.PostalCode,
    country: client.Country,
    isProspect: client.IsProspect || false,
    isOptedIn: client.SendAccountEmails || false,
    liability: client.Liability ? {
      isReleased: client.Liability.IsReleased,
      agreedDate: client.Liability.AgreementDate,
    } : undefined,
    emergencyContact: client.EmergencyContactInfoName ? {
      name: client.EmergencyContactInfoName,
      phone: client.EmergencyContactInfoPhone,
      relationship: client.EmergencyContactInfoRelationship,
    } : undefined,
    createdDate: client.CreationDate,
    status: client.Status,
    membershipIcon: client.MembershipIcon,
  }));

  return {
    clients,
    totalClients: totalResults,
  };
}

export async function addClientTool(
  firstName: string,
  lastName: string,
  email?: string,
  mobilePhone?: string,
  birthDate?: string,
  addressLine1?: string,
  city?: string,
  state?: string,
  postalCode?: string,
  country?: string,
  emergencyContactName?: string,
  emergencyContactPhone?: string,
  emergencyContactRelationship?: string,
  sendAccountEmails: boolean = true,
  referredBy?: string,
  client: IMindbodyClient = mindbodyClient
): Promise<{
  success: boolean;
  client?: {
    id: string;
    firstName: string;
    lastName: string;
    email?: string;
  };
  message: string;
}> {
  const flagRefusal = nonBooleanFlagRefusal({ sendAccountEmails });
  if (flagRefusal) return { success: false, message: flagRefusal };

  try {
    const payload: Record<string, unknown> = {
      FirstName: firstName,
      LastName: lastName,
      Email: email,
      MobilePhone: mobilePhone,
      BirthDate: birthDate,
      AddressLine1: addressLine1,
      City: city,
      State: state,
      PostalCode: postalCode,
      Country: country,
      EmergencyContactInfoName: emergencyContactName,
      EmergencyContactInfoPhone: emergencyContactPhone,
      EmergencyContactInfoRelationship: emergencyContactRelationship,
      SendAccountEmails: sendAccountEmails,
      ReferredBy: referredBy ?? 'MindbodyMCP',
    };

    if (addressLine1) payload.Street = addressLine1;
    if (mobilePhone) payload.MobileNumber = mobilePhone;
    if (birthDate) payload.Birthday = birthDate;

    const response = await client.post<AddClientResponse>('/client/addclient', payload);

    return {
      success: true,
      client: {
        id: response.Client.Id,
        firstName: response.Client.FirstName,
        lastName: response.Client.LastName,
        email: response.Client.Email,
      },
      message: 'Client successfully created',
    };
  } catch (error: unknown) {
    return {
      success: false,
      message: errorMessage(error, 'Failed to create client'),
    };
  }
}

type ClientUpdates = Parameters<typeof updateClientTool>[1];

const CLIENT_UPDATE_FIELDS: ReadonlyArray<readonly [keyof ClientUpdates, string]> = [
  ['firstName', 'FirstName'],
  ['lastName', 'LastName'],
  ['email', 'Email'],
  ['mobilePhone', 'MobilePhone'],
  ['birthDate', 'BirthDate'],
  ['addressLine1', 'AddressLine1'],
  ['city', 'City'],
  ['state', 'State'],
  ['postalCode', 'PostalCode'],
  ['emergencyContactName', 'EmergencyContactInfoName'],
  ['emergencyContactPhone', 'EmergencyContactInfoPhone'],
];

function clientUpdatePayload(updates: ClientUpdates): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  for (const [from, to] of CLIENT_UPDATE_FIELDS) {
    const value = updates[from];
    if (value !== undefined && value !== null) payload[to] = value;
  }
  if (updates.sendAccountEmails !== undefined) payload.SendAccountEmails = updates.sendAccountEmails;
  return payload;
}

export async function updateClientTool(
  clientId: string,
  updates: {
    firstName?: string;
    lastName?: string;
    email?: string;
    mobilePhone?: string;
    birthDate?: string;
    addressLine1?: string;
    city?: string;
    state?: string;
    postalCode?: string;
    emergencyContactName?: string;
    emergencyContactPhone?: string;
    sendAccountEmails?: boolean;
  },
  client: IMindbodyClient = mindbodyClient
): Promise<{
  success: boolean;
  client?: {
    id: string;
    firstName: string;
    lastName: string;
    email?: string;
  };
  message: string;
}> {
  const flagRefusal = nonBooleanFlagRefusal({ sendAccountEmails: updates?.sendAccountEmails });
  if (flagRefusal) return { success: false, message: flagRefusal };

  try {
    const updateData: Record<string, unknown> = {
      Id: clientId,
      ...clientUpdatePayload(updates),
    };

    const response = await client.post<UpdateClientResponse>('/client/updateclient', {
      Client: updateData,
      CrossRegionalUpdate: false,
    });

    return {
      success: true,
      client: {
        id: response.Client.Id,
        firstName: response.Client.FirstName,
        lastName: response.Client.LastName,
        email: response.Client.Email,
      },
      message: 'Client successfully updated',
    };
  } catch (error: unknown) {
    return {
      success: false,
      message: errorMessage(error, 'Failed to update client'),
    };
  }
}
