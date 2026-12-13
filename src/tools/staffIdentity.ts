import { mindbodyAuth } from '../api/auth.js';
import { fetchAllPages, mindbodyClient, type IMindbodyClient } from '../api/client.js';
import { readLoginIdentity, userTypeFromToken } from '../api/identity.js';
import { IDENTITY_BASE_URL } from '../api/oauthSignIn.js';
import { classCache, SimpleCache } from '../cache/index.js';

export interface SignedInStaffIdentity {
  staffId?: number;
  firstName?: string;
  lastName?: string;
  displayName?: string;
  email?: string;
  siteId: string;
  userType?: string;
  matchCount: number;
  reason?: string;
}

interface StaffRow {
  Id?: unknown;
  FirstName?: unknown;
  LastName?: unknown;
  DisplayName?: unknown;
  Email?: unknown;
}

const STAFF_DIRECTORY_CACHE_KEY = 'staff-identity-directory';
const STAFF_DIRECTORY_TTL_MINUTES = 60;

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function normalizedEmail(value: unknown): string | undefined {
  return text(value)?.toLowerCase();
}

function staffIdOf(value: unknown): number | undefined {
  const id = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof id === 'number' && Number.isFinite(id) ? id : undefined;
}

async function staffDirectory(client: IMindbodyClient, cache: SimpleCache): Promise<StaffRow[]> {
  const cached = cache.get<StaffRow[]>(STAFF_DIRECTORY_CACHE_KEY);
  if (cached) return cached;
  const { items } = await fetchAllPages<StaffRow>(client, '/staff/staff', {}, 'StaffMembers');
  cache.set(STAFF_DIRECTORY_CACHE_KEY, items, STAFF_DIRECTORY_TTL_MINUTES);
  return items;
}

function noMatchReason(matchCount: number): string {
  if (matchCount === 0) return "No staff member has the signed-in login's email";
  return `${matchCount} staff members share the signed-in login's email; refusing to guess which one`;
}

export async function getSignedInStaffTool(
  client: IMindbodyClient = mindbodyClient,
  cache: SimpleCache = classCache,
  identityUrl: string = IDENTITY_BASE_URL
): Promise<SignedInStaffIdentity> {
  const siteId = process.env.MINDBODY_SITE_ID?.trim() ?? '';
  const accessToken = await mindbodyAuth.getUserToken();
  const login = await readLoginIdentity(accessToken, identityUrl);
  const userType = userTypeFromToken(accessToken);
  const wanted = login.email.toLowerCase();
  const staff = await staffDirectory(client, cache);
  const matches = staff.filter((row) => normalizedEmail(row.Email) === wanted);

  if (matches.length !== 1) {
    return {
      siteId,
      ...(userType ? { userType } : {}),
      matchCount: matches.length,
      reason: noMatchReason(matches.length),
    };
  }

  const [match] = matches;
  return {
    staffId: staffIdOf(match.Id),
    firstName: text(match.FirstName),
    lastName: text(match.LastName),
    displayName: text(match.DisplayName),
    email: text(match.Email),
    siteId,
    ...(userType ? { userType } : {}),
    matchCount: 1,
  };
}
