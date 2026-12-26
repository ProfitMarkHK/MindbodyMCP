import { fetchAllPages, mindbodyClient, type IMindbodyClient } from '../api/client.js';
import { errorMessage } from '../utils/errors.js';
import type { AddContactLogRequest, ContactLog, Staff } from '../types/mindbody.js';

export const CONTACT_LOG_START_DATE = '2000-01-01';
export const CONTACT_LOG_END_DATE = '2100-12-31';

export interface ContactLogCreator {
  id: number;
  name: string;
}

export interface ContactLogRow {
  id: number;
  text?: string;
  contactMethod?: string;
  contactName?: string;
  createdDateTime?: string;
  followupByDate?: string;
  createdBy?: ContactLogCreator;
}

export interface GetClientContactLogsResult {
  contactLogs: ContactLogRow[];
  totalContactLogs: number;
}

export interface AddContactLogResult {
  success: boolean;
  dryRun?: boolean;
  id?: number;
  message: string;
}

export interface DeleteContactLogResult {
  success: boolean;
  deleted?: boolean;
  contactLogId?: number;
  message: string;
}

function creatorName(staff: Staff): string {
  const fullName = [staff.FirstName, staff.LastName].filter(Boolean).join(' ');
  return staff.Name || staff.DisplayName || fullName;
}

function creatorOf(staff: Staff | undefined): ContactLogCreator | undefined {
  if (!staff) return undefined;
  return { id: staff.Id, name: creatorName(staff) };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function booleanFieldRefusal(name: string, value: unknown): string | null {
  if (value === undefined || typeof value === 'boolean') return null;
  return `${name} ${JSON.stringify(value)} is not a boolean`;
}

function rowOf(log: ContactLog): ContactLogRow {
  return {
    id: log.Id,
    text: log.Text,
    contactMethod: log.ContactMethod,
    contactName: log.ContactName,
    createdDateTime: log.CreatedDateTime,
    followupByDate: log.FollowupByDate,
    createdBy: creatorOf(log.CreatedBy),
  };
}

async function fetchClientContactLogs(
  clientId: string,
  client: IMindbodyClient
): Promise<ContactLog[]> {
  const { items } = await fetchAllPages<ContactLog>(
    client,
    '/client/contactlogs',
    { ClientId: clientId, StartDate: CONTACT_LOG_START_DATE, EndDate: CONTACT_LOG_END_DATE },
    'ContactLogs'
  );
  return items;
}

export async function getClientContactLogsTool(
  clientId: string,
  client: IMindbodyClient = mindbodyClient
): Promise<GetClientContactLogsResult> {
  if (!isNonEmptyString(clientId)) {
    throw new Error('getClientContactLogs needs a clientId');
  }
  const items = await fetchClientContactLogs(clientId, client);
  const contactLogs = items.map(rowOf);
  return { contactLogs, totalContactLogs: contactLogs.length };
}

function addContactLogRefusal(
  clientId: unknown,
  contactMethod: unknown,
  text: unknown,
  isComplete: unknown,
  test: unknown
): string | null {
  if (!isNonEmptyString(clientId)) return 'clientId is required';
  if (!isNonEmptyString(contactMethod)) return 'contactMethod is required';
  if (text !== undefined && typeof text !== 'string') return 'text must be a string';
  return booleanFieldRefusal('isComplete', isComplete) ?? booleanFieldRefusal('test', test);
}

function addContactLogBody(
  clientId: string,
  contactMethod: string,
  text: string | undefined,
  isComplete: boolean | undefined,
  test: boolean | undefined
): AddContactLogRequest {
  return {
    ClientId: clientId,
    ContactMethod: contactMethod,
    ...(text !== undefined ? { Text: text } : {}),
    ...(isComplete !== undefined ? { IsComplete: isComplete } : {}),
    ...(test === true ? { Test: true } : {}),
  };
}

function addedLogId(response: ContactLog | undefined): number | undefined {
  const id = Number(response?.Id);
  return Number.isInteger(id) && id > 0 ? id : undefined;
}

export async function addContactLogTool(
  clientId: string,
  contactMethod: string,
  text?: string,
  isComplete?: boolean,
  test?: boolean,
  client: IMindbodyClient = mindbodyClient
): Promise<AddContactLogResult> {
  const refusal = addContactLogRefusal(clientId, contactMethod, text, isComplete, test);
  if (refusal) return { success: false, message: refusal };

  try {
    const response = await client.post<ContactLog>(
      '/client/addcontactlog',
      addContactLogBody(clientId, contactMethod, text, isComplete, test)
    );

    if (test === true) {
      return {
        success: true,
        dryRun: true,
        message:
          'Dry run: Mindbody validated the contact log and saved nothing. CreatedBy is not filled on a dry run; repeat without test to add the log, then read it back with getClientContactLogs.',
      };
    }

    const id = addedLogId(response);
    if (id === undefined) {
      return {
        success: false,
        message: `Mindbody accepted the add but returned no contact log ID (Id ${JSON.stringify(response?.Id)}); read the client's contact logs with getClientContactLogs to see whether the log was saved`,
      };
    }

    return {
      success: true,
      id,
      message: `Added contact log ${id} for client ${clientId}`,
    };
  } catch (error: unknown) {
    return { success: false, message: errorMessage(error, 'Failed to add contact log') };
  }
}

function belongsToClient(log: ContactLog, clientId: string): boolean {
  const logClientId = log.Client?.Id;
  return logClientId === undefined || logClientId === null || String(logClientId) === clientId;
}

export async function deleteContactLogTool(
  clientId: string,
  contactLogId: number,
  client: IMindbodyClient = mindbodyClient
): Promise<DeleteContactLogResult> {
  if (!isNonEmptyString(clientId)) {
    return { success: false, message: 'clientId is required' };
  }
  if (typeof contactLogId !== 'number' || !Number.isInteger(contactLogId) || contactLogId <= 0) {
    return { success: false, message: 'contactLogId must be a positive integer' };
  }

  let logs: ContactLog[];
  try {
    logs = await fetchClientContactLogs(clientId, client);
  } catch (error: unknown) {
    return {
      success: false,
      message: `Could not read the client's contact logs; nothing was deleted: ${errorMessage(error, 'unknown error')}`,
    };
  }

  const found = logs.some((log) => Number(log.Id) === contactLogId && belongsToClient(log, clientId));
  if (!found) {
    return {
      success: false,
      message: `Contact log ${contactLogId} is not on client ${clientId}; nothing was deleted`,
    };
  }

  try {
    await client.delete('/client/deletecontactlog', {
      params: { ClientId: clientId, ContactLogId: contactLogId },
    });
  } catch (error: unknown) {
    return { success: false, message: errorMessage(error, 'Failed to delete contact log') };
  }

  return {
    success: true,
    deleted: true,
    contactLogId,
    message: `Deleted contact log ${contactLogId} for client ${clientId}`,
  };
}
