#!/usr/bin/env bun
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListToolsRequestSchema,
  type CallToolRequest,
  type CallToolResult,
  type ListToolsResult,
} from '@modelcontextprotocol/sdk/types.js';
import dotenv from 'dotenv';
import http from 'http';
import https from 'https';
import { fileURLToPath } from 'node:url';

dotenv.config();

import { getTeacherScheduleTool } from './tools/teacherSchedule.js';
import { getSignInPrompt, LOCAL_SIGN_IN_TOOLS, localSignInHandlers, SIGN_IN_PROMPT } from './tools/localSignIn.js';
import { errorMessage } from './utils/errors.js';
import { PACKAGE_VERSION } from './packageVersion.js';
import {
  assertToolAllowed,
  configureReadOnlyMode,
  decorateTools,
  describeReadOnlyMode,
  isReadOnlyMode,
  resolveReadOnlyMode,
} from './readOnly.js';
import { installReadOnlyGuards } from './api/readOnlyTransport.js';
import { assertCallerCredential } from './api/auth.js';
import {
  assertTransportAllowed,
  currentAuthSetup,
  effectiveHttpHost,
  isLocalOAuth,
  LOCAL_CALLER,
  START_SIGN_IN_TOOL,
  type AuthSetup,
} from './api/authMode.js';
import { runWithCaller } from './api/callerContext.js';
import { EncryptedFileTokenStore, tokenStoreSettingsForAuthSetup } from './api/fileTokenStore.js';
import { OAuthSignIn, resolveOAuthSignInSettings } from './api/oauthSignIn.js';
import { CallerTokenRenewal } from './api/tokenRenewal.js';
import type { TokenStore } from './api/tokenStore.js';
import { resolveSseAuthToken } from './sseAuth.js';
import { loadSseTls, type SseTlsMaterial, type SseTlsPaths } from './sseTls.js';
import { createSseRequestHandler, resolveDnsRebindingSettings, type DnsRebindingSettings } from './sseServer.js';
import { startHttpServer, createAccessJwtVerifier } from './httpServer.js';
import { cacheScopeForAuthSetup, cacheScopeForCaller } from './cache/callerScope.js';
import { runWithCacheScopeOrBypass } from './cache/scope.js';
import {
  getClassesTool,
  getClassDescriptionsTool,
  addClientToClassTool,
  removeClientFromClassTool,
  getWaitlistEntriesTool,
  substituteClassTeacherTool,
  getClassSchedulesTool,
  getClassVisitsTool,
} from './tools/classManagement.js';
import {
  getClientsTool,
  addClientTool,
  updateClientTool,
  getClientVisitsTool,
  getClientMembershipsTool,
  addClientArrivalTool,
  getClientAccountBalancesTool,
  getClientContractsTool,
  getClientFormulaNotesTool,
  getClientCompleteInfoTool,
  getClientScheduleTool,
  getClientPurchasesTool,
  getClientContactLogsTool,
  addContactLogTool,
  deleteContactLogTool,
} from './tools/clientManagement.js';
import {
  getServicesTool,
  getPackagesTool,
  getProductsTool,
  checkoutShoppingCartTool,
  purchaseContractTool,
  getContractsTool,
  getCustomPaymentMethodsTool,
} from './tools/salesManagement.js';
import { getSaleTool, getSalesTool } from './tools/salesHistory.js';
import {
  getSessionTypePricingOptionsTool,
  setSessionTypeServiceTool,
  resolveCheckoutServiceTool,
} from './tools/checkoutPricing.js';
import { getPricingMapTool, setStylistTierTool } from './tools/stylistTiers.js';
import { STYLIST_TIERS, type StylistTier } from './utils/pricingMap.js';
import {
  getSitesTool,
  getLocationsTool,
  getProgramsTool,
  getResourcesTool,
  getSessionTypesTool,
  getStaffTool,
  getActivationCodeTool,
} from './tools/siteManagement.js';
import { getSignedInStaffTool } from './tools/staffIdentity.js';
import {
  getStaffAppointmentsTool,
  getStaffAppointmentCountsTool,
  addAppointmentTool,
  updateAppointmentTool,
  cancelAppointmentsTool,
  MAX_CANCELLATIONS_PER_REQUEST,
  UPDATE_APPOINTMENT_EXECUTE_VALUES,
  type UpdateAppointmentExecute,
  getBookableItemsTool,
  getActiveSessionTimesTool,
  getScheduleItemsTool,
} from './tools/appointmentManagement.js';
import { cancelClientBookingTool } from './tools/cancelBooking.js';
import {
  getEnrollmentsTool,
  addClientToEnrollmentTool,
  getClientEnrollmentsTool,
  cancelEnrollmentVisitsTool,
  MAX_ENROLLMENT_CANCELLATIONS_PER_REQUEST,
} from './tools/enrollmentManagement.js';

const USAGE = `Mindbody MCP Server v${PACKAGE_VERSION}

Usage: mindbody-mcp [options]

Options:
  -t, --transport <stdio|sse|http>  Transport to serve (default: stdio)
  -p, --port <number>          Port for the sse/http transport (default: 3000)
      --host <hostname>        Host to bind for sse/http (default: 0.0.0.0)
      --ssl-cert <path>        TLS certificate (sse only); requires --ssl-key
      --ssl-key <path>         TLS private key (sse only); requires --ssl-cert
      --read-only             Block every write tool and non-GET Mindbody request
      --no-writes             Alias for --read-only
      --allow-writes          Allow writes (overrides MCP_READ_ONLY)
  -h, --help                   Show this help and exit

Put a space between an option and its value: --port 3000, not --port=3000.

Read-only mode:
  On by default for every site, sandbox included. The sandbox launchers
  (dev:sandbox, launch:sandbox, the sandbox sidecar) set MCP_READ_ONLY=false
  unless it is already set. MCP_READ_ONLY=true|1|false|0 overrides the default;
  any other value refuses startup. A flag overrides MCP_READ_ONLY.
  In read-only mode only GET, HEAD and OPTIONS reach Mindbody, plus the internal
  POST /usertoken/issue and POST /usertoken/renew used for authentication.

Transports:
  stdio  Local MCP clients over stdin/stdout (default).
  sse    Server-Sent Events at /sse, guarded by a bearer token (MCP_AUTH_TOKEN).
  http   Streamable HTTP at /mcp, guarded by a Cloudflare Access JWT
         (CF_ACCESS_TEAM_DOMAIN + CF_ACCESS_AUD).

Deployment and credential:
  MINDBODY_DEPLOYMENT=local (default) or remote; MINDBODY_CREDENTIAL=shared
  (default) or oauth. Allowed: local + shared, local + oauth, remote + oauth.
  local serves stdio, sse (shared only) or http on a loopback host.
  local + oauth uses one staff member's own Mindbody login: sign in with
  bun run signin or the ${START_SIGN_IN_TOOL} tool, sign out with
  bun run signout or the signOutOfMindbody tool.
  remote + oauth requires the http transport behind Cloudflare Access and
  serves no caller without a stored Mindbody token; sign-in is served at
  /oauth/start and /oauth/callback. MINDBODY_AUTH_MODE was removed.

See README.md for full setup and tool documentation.`;

function isHelpRequested(): boolean {
  return process.argv.slice(2).some((arg) => arg === '--help' || arg === '-h');
}

if (isHelpRequested()) {
  console.log(USAGE);
  process.exit(0);
}

const requiredEnvVars = [
  'MINDBODY_API_KEY',
  'MINDBODY_SITE_ID',
];

let authSetup: AuthSetup;
try {
  authSetup = currentAuthSetup();
} catch (error) {
  console.error(errorMessage(error));
  process.exit(1);
}

if (authSetup.credential === 'shared') {
  requiredEnvVars.push('MINDBODY_SOURCE_NAME', 'MINDBODY_SOURCE_PASSWORD');
}

for (const envVar of requiredEnvVars) {
  if (!process.env[envVar]) {
    console.error(`Missing required environment variable: ${envVar}`);
    console.error('Set them in the environment as 1Password references and launch through op run; see README, 1Password setup');
    process.exit(1);
  }
}

let readOnlyDecision;
try {
  readOnlyDecision = resolveReadOnlyMode({
    argv: process.argv.slice(2),
    env: process.env,
    siteId: process.env.MINDBODY_SITE_ID!,
  });
} catch (error) {
  console.error(errorMessage(error));
  process.exit(1);
}
configureReadOnlyMode(readOnlyDecision);
installReadOnlyGuards();
console.error(describeReadOnlyMode(readOnlyDecision));

type JsonSchemaType = 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean' | 'null';

interface PropSchema {
  type: JsonSchemaType | JsonSchemaType[];
  description?: string;
  enum?: Array<string | number | boolean | null>;
  items?: PropSchema;
  properties?: Record<string, PropSchema>;
  required?: string[];
  minimum?: number;
}

interface ToolDef {
  name: string;
  description: string;
  inputSchema: { type: 'object'; properties: Record<string, PropSchema>; required?: string[] };
}

export const listToolsHandler = async (): Promise<ListToolsResult> => {
  return {
    tools: [...(isLocalOAuth(authSetup) ? LOCAL_SIGN_IN_TOOLS : []), ...decorateTools<ToolDef>([
      {
        name: 'getTeacherSchedule',
        description: 'Get a teacher\'s class schedule for a specified date range',
        inputSchema: {
          type: 'object',
          properties: {
            teacherName: { type: 'string', description: 'The name of the teacher' },
            startDate: { type: 'string', description: 'Start date (YYYY-MM-DD, site-local). Without endDate, covers only this day. With neither date: today through 7 days ahead at the site' },
            endDate: { type: 'string', description: 'End date (YYYY-MM-DD, site-local), inclusive. Without startDate, covers only this day' },
          },
          required: ['teacherName'],
        },
      },
      {
        name: 'getStaff',
        description: 'Get all staff members with optional filters. `sessionTypeId` and `locationId` are SINGLE ids — the API has no plural form of either, and the plural spelling is silently ignored. They only narrow the result when `startDateTime` is also supplied.',
        inputSchema: {
          type: 'object',
          properties: {
            staffIds: { type: 'array', items: { type: 'number' }, description: 'Specific staff IDs to retrieve' },
            filters: { type: 'array', items: { type: 'string' }, description: 'Filters to apply' },
            sessionTypeId: { type: 'number', description: 'Session type ID (single id, not a list)' },
            locationId: { type: 'number', description: 'Location ID (single id, not a list)' },
            startDateTime: { type: 'string', description: 'Start date/time in ISO format; required for sessionTypeId/locationId to narrow' },
          },
        },
      },
      {
        name: 'getSignedInStaff',
        description:
          'Report the staff identity behind the current Mindbody credential. Reads the login email from /connect/userinfo, then matches it case-insensitively against GET /staff/staff (cached 60 minutes). Returns staffId, firstName, lastName, displayName, email, userType and siteId only when exactly one staff member matches; userType comes from the bearer token and is omitted when it is not a decodable JWT. With none or several matches it returns matchCount and a reason and no ID. Never returns another staff member\'s details. Read-only, works in shared and per-user auth mode.',
        inputSchema: { type: 'object', properties: {} },
      },
      
      {
        name: 'getClasses',
        description: 'Get all classes with filtering options',
        inputSchema: {
          type: 'object',
          properties: {
            startDate: { type: 'string', description: 'Start date (YYYY-MM-DD, site-local). Without endDate, covers only this day. With neither date: now through 7 days ahead at the site' },
            endDate: { type: 'string', description: 'End date (YYYY-MM-DD, site-local), inclusive. Without startDate, covers only this day' },
            locationIds: { type: 'array', items: { type: 'number' }, description: 'Location IDs to filter by' },
            classDescriptionIds: { type: 'array', items: { type: 'number' }, description: 'Class description IDs' },
            staffIds: { type: 'array', items: { type: 'number' }, description: 'Staff IDs to filter by' },
          },
        },
      },
      {
        name: 'getClassDescriptions',
        description: 'Get all class types/descriptions offered',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'getClassSchedules',
        description: 'Get class schedules (recurring class templates). `days` lists the weekdays each schedule runs on, built from the schedule\'s seven Day* flags, and `isAvailable` is the schedule\'s own availability flag. `sessionTypeIds` filters by session type; there is no class-description filter on this endpoint.',
        inputSchema: {
          type: 'object',
          properties: {
            locationIds: { type: 'array', items: { type: 'number' }, description: 'Location IDs' },
            sessionTypeIds: { type: 'array', items: { type: 'number' }, description: 'Session type IDs' },
            staffIds: { type: 'array', items: { type: 'number' }, description: 'Staff IDs' },
            programIds: { type: 'array', items: { type: 'number' }, description: 'Program IDs' },
          },
        },
      },
      {
        name: 'addClientToClass',
        description: 'Book a client into a class. test: true is a dry run that validates the booking and saves nothing (result has dryRun: true, no visitId)',
        inputSchema: {
          type: 'object',
          properties: {
            clientId: { type: 'string', description: 'Client ID' },
            classId: { type: 'number', description: 'Class ID to book' },
            requirePayment: { type: 'boolean', description: 'Require payment (default true)' },
            waitlist: { type: 'boolean', description: 'Add to waitlist if full (default false)' },
            test: {
              type: 'boolean',
              description:
                'Dry run (default false): sent as Test. Mindbody validates the booking, saves no visit and the result carries dryRun: true with no visitId. Repeat without test to book.',
            },
          },
          required: ['clientId', 'classId'],
        },
      },
      {
        name: 'removeClientFromClass',
        description: 'Cancel a client\'s class booking. Before any write it resolves the site timezone, reads GET /class/classes for the class and GET /client/clientschedule for the client on that day, and refuses (with no POST) a class that is not upcoming or has started, a client with no visit (or more than one) for it, and a visit that is waitlisted, signed in or already late-cancelled; any failed read refuses too. Not a dry run: sendEmail (default false) can email a real client.',
        inputSchema: {
          type: 'object',
          properties: {
            clientId: { type: 'string', description: 'Client ID' },
            classId: { type: 'number', description: 'Class ID' },
            lateCancel: { type: 'boolean', description: 'Mark as late cancel (default false). The class and the client\'s seat are checked first, as for any cancel. Then refused unless a late-cancel window applies to it (MINDBODY_LATE_CANCEL_WINDOW_RULES first match, else MINDBODY_LATE_CANCEL_WINDOW_HOURS), and then only for a class starting within that window' },
            sendEmail: { type: 'boolean', description: 'Email the client about the cancellation (default false)' },
          },
          required: ['clientId', 'classId'],
        },
      },
      {
        name: 'getWaitlistEntries',
        description: 'Get waitlist entries for classes. At least one of classScheduleIds, classIds or clientIds is REQUIRED: the API answers HTTP 400 MissingRequiredFields when it receives none of ClassScheduleIds, ClientIds, WaitlistEntryIds or ClassIds. Entries carry no queue position — the endpoint has no such field.',
        inputSchema: {
          type: 'object',
          properties: {
            classScheduleIds: { type: 'array', items: { type: 'number' }, description: 'Class schedule IDs' },
            classIds: { type: 'array', items: { type: 'number' }, description: 'Class IDs' },
            clientIds: { type: 'array', items: { type: 'string' }, description: 'Client IDs' },
          },
        },
      },
      {
        name: 'substituteClassTeacher',
        description: 'Substitute the teacher for a class. The API takes the INCOMING teacher\'s staff id in `substituteTeacherId`; the original teacher is implied by the class, so it is not a parameter. The response is unverified against the sandbox (the endpoint has no Test flag) — see the tool documentation.',
        inputSchema: {
          type: 'object',
          properties: {
            classId: { type: 'number', description: 'Class ID' },
            substituteTeacherId: { type: 'number', description: 'Substitute (incoming) teacher staff ID' },
          },
          required: ['classId', 'substituteTeacherId'],
        },
      },
      {
        name: 'getClassVisits',
        description: 'Get client visits/attendance for a specific class. Returns all clients who booked or attended the class, including sign-in status, late cancellations, and service information.',
        inputSchema: {
          type: 'object',
          properties: {
            classId: { type: 'number', description: 'The ID of the class to get visits for' },
            lastModifiedDate: { type: 'string', description: 'Only return visits modified after this date (YYYY-MM-DD format)' },
          },
          required: ['classId'],
        },
      },

      {
        name: 'getClients',
        description: 'Search and retrieve clients',
        inputSchema: {
          type: 'object',
          properties: {
            searchText: { type: 'string', description: 'Search text for client name/email/phone' },
            clientIds: { type: 'array', items: { type: 'string' }, description: 'Specific client IDs, any number (batched 20 per API request)' },
            lastModifiedDate: { type: 'string', description: 'Get clients modified after this date' },
            isProspect: { type: 'boolean', description: 'Filter for prospects only' },
          },
        },
      },
      {
        name: 'addClient',
        description: 'Add a new client',
        inputSchema: {
          type: 'object',
          properties: {
            firstName: { type: 'string', description: 'First name' },
            lastName: { type: 'string', description: 'Last name' },
            email: { type: 'string', description: 'Email address' },
            mobilePhone: { type: 'string', description: 'Mobile phone' },
            birthDate: { type: 'string', description: 'Birth date in YYYY-MM-DD format' },
            addressLine1: { type: 'string', description: 'Street address' },
            city: { type: 'string', description: 'City' },
            state: { type: 'string', description: 'State/Province' },
            postalCode: { type: 'string', description: 'Postal code' },
            country: { type: 'string', description: 'Country' },
            emergencyContactName: { type: 'string', description: 'Emergency contact name' },
            emergencyContactPhone: { type: 'string', description: 'Emergency contact phone' },
            emergencyContactRelationship: { type: 'string', description: 'Emergency contact relationship' },
            sendAccountEmails: { type: 'boolean', description: 'Send account emails (default true)' },
            referredBy: { type: 'string', description: 'Referral source' },
          },
          required: ['firstName', 'lastName'],
        },
      },
      {
        name: 'updateClient',
        description: 'Update client information',
        inputSchema: {
          type: 'object',
          properties: {
            clientId: { type: 'string', description: 'Client ID to update' },
            updates: {
              type: 'object',
              properties: {
                firstName: { type: 'string' },
                lastName: { type: 'string' },
                email: { type: 'string' },
                mobilePhone: { type: 'string' },
                birthDate: { type: 'string' },
                addressLine1: { type: 'string' },
                city: { type: 'string' },
                state: { type: 'string' },
                postalCode: { type: 'string' },
                emergencyContactName: { type: 'string' },
                emergencyContactPhone: { type: 'string' },
                sendAccountEmails: { type: 'boolean' },
              },
            },
          },
          required: ['clientId', 'updates'],
        },
      },
      {
        name: 'getClientVisits',
        description:
          'Get one client\'s visit/attendance history. For everyone\'s visits on a date use getStaffAppointments. ' +
          'serviceId is the purchased service that paid for the visit, often a package bought earlier: to value the visit, find that service in ' +
          'getClientCompleteInfo (with a past startDate) and its price with getClientPurchases on its payment date, then divide by its count',
        inputSchema: {
          type: 'object',
          properties: {
            clientId: { type: 'string', description: 'Client ID' },
            startDate: { type: 'string', description: 'Start date (YYYY-MM-DD, site-local). Without endDate, covers only this day. With neither date: the last 30 days through today at the site' },
            endDate: { type: 'string', description: 'End date (YYYY-MM-DD, site-local), inclusive. Without startDate, covers only this day' },
          },
          required: ['clientId'],
        },
      },
      {
        name: 'getClientSchedule',
        description: 'A client\'s bookings in a window, one flat row per booking, for resolving which booking to cancel. Reads GET /client/clientschedule (every page, waitlist entries included) and, for class rows, GET /class/classes to learn the program. Each row has `kind`: `waitlist` (has waitlistEntryId), `appointment` (appointmentId, for cancelAppointments), `enrollment` (class in an Enrollment program; visitId for cancelEnrollmentVisits) or `class` (classId for removeClientFromClass), checked in that order. Rows carry visitId, classId, appointmentId, start/end (site-local), name, staff, location, service, program, state (booked, signed-in, late-cancelled or waitlisted; not on appointments), signedIn, lateCancelled, missed and isWaitlisted. Staff and location names come from the cached catalogues and are undefined when the id is not in them. Read-only, and it does not say whether a cancellation would be late. Without dates: today through 30 days ahead in the site timezone.',
        inputSchema: {
          type: 'object',
          properties: {
            clientId: { type: 'string', description: 'Client ID' },
            startDate: { type: 'string', description: 'Start date (YYYY-MM-DD, site-local). Without endDate, covers only this day. With neither date: today through 30 days ahead at the site' },
            endDate: { type: 'string', description: 'End date (YYYY-MM-DD, site-local), inclusive. Without startDate, covers only this day' },
          },
          required: ['clientId'],
        },
      },
      {
        name: 'getClientMemberships',
        description: 'Get client\'s active memberships',
        inputSchema: {
          type: 'object',
          properties: {
            clientId: { type: 'string', description: 'Client ID' },
            locationId: { type: 'number', description: 'Location ID (optional)' },
          },
          required: ['clientId'],
        },
      },
      {
        name: 'addClientArrival',
        description:
          'Check in a client (mark arrival). If Mindbody answers without adding an arrival, the result is success: false and the message says the client was not checked in. ' +
          'success: false with no arrivalAdded means the outcome is unknown, because Mindbody did not say whether the arrival was added, answered with a server error (5xx), a redirect or an unreadable reply, or sent no response (timeout or lost connection): check in Mindbody before retrying',
        inputSchema: {
          type: 'object',
          properties: {
            clientId: { type: 'string', description: 'Client ID' },
            locationId: { type: 'number', description: 'Location ID' },
          },
          required: ['clientId', 'locationId'],
        },
      },
      {
        name: 'getClientAccountBalances',
        description: 'Get client\'s account balances. An id that returns no client is a not-found error, not a zero balance',
        inputSchema: {
          type: 'object',
          properties: {
            clientId: { type: 'string', description: 'Client ID' },
          },
          required: ['clientId'],
        },
      },
      {
        name: 'getClientContracts',
        description: 'Get client\'s contracts/memberships',
        inputSchema: {
          type: 'object',
          properties: {
            clientId: { type: 'string', description: 'Client ID' },
          },
          required: ['clientId'],
        },
      },
      {
        name: 'getClientFormulaNotes',
        description:
          'Get a client\'s formula notes (read-only). Give clientId, appointmentId, or both. Many notes are saved without an ' +
          'appointment, and an appointmentId lookup misses them: to tell whether a visit has a note, read by clientId alone ' +
          'and compare each note\'s date with the visit',
        inputSchema: {
          type: 'object',
          properties: {
            clientId: { type: 'string', description: 'Client ID' },
            appointmentId: { type: 'number', description: 'Only notes linked to this appointment. An empty result does not mean the visit has no note' },
          },
        },
      },
      {
        name: 'getClientPurchases',
        description:
          'Get a client\'s purchase history with prices (read-only): description, price, amount paid, discount, tax, ' +
          'account-payment flag and the nested sale with its items and payments. Default window: the last 365 days through ' +
          'today in the site timezone; with only endDate, the 365 days before it; with only startDate, through today or its own day if later. Use a one-day window to check for an existing sale before a checkout, or saleId to read one sale back. ' +
          'sale.saleDateTime is site-local (no UTC offset); do not convert it',
        inputSchema: {
          type: 'object',
          properties: {
            clientId: { type: 'string', description: 'Client ID' },
            startDate: { type: ['string', 'null'], description: 'Purchases on or after this site-local date (YYYY-MM-DD, sent as T00:00:00). A timestamp with a T keeps its own time; the time is not validated and an offset is not interpreted. The date part must be a valid calendar date; given alone, it must be in the years 1900 to 2100, and T24 on today or a later day is refused. Its day must not be after the day of endDate; on one day, two offset-free YYYY-MM-DDTHH:MM:SS timestamps (fraction optional) must also be in time order. Leave out or pass null for the default; an empty string is refused. Default: 365 days before endDate, or before today when endDate is not given either' },
            endDate: { type: ['string', 'null'], description: 'Purchases up to this site-local date (YYYY-MM-DD, sent as T23:59:59). A timestamp with a T keeps its own time, so 2026-10-31T12:00:00 stops at noon: pass only the date for the whole day. The date part must be a valid calendar date; given alone, it and the start 365 days before it must be in the years 1900 to 2100. The time is not validated and an offset is not interpreted. Leave out or pass null for the default; an empty string is refused. Default: today at the site, or the day of startDate if later (the next midnight when startDate is a timestamp on that last day)' },
            saleId: { type: 'number', description: 'Only the record for this sale ID' },
          },
          required: ['clientId'],
        },
      },
      {
        name: 'getClientCompleteInfo',
        description:
          'Get a client\'s whole wallet in one call: account balance, purchased services, contracts, memberships and arrival programs. ' +
          'By default only services expiring on or after today are returned; pass a wide past startDate (e.g. 2000-01-01) to include expired purchase history',
        inputSchema: {
          type: 'object',
          properties: {
            clientId: { type: 'string', description: 'Client ID' },
            requiredClientData: {
              type: 'array',
              items: { type: 'string', enum: ['Services', 'Contracts', 'Memberships', 'ArrivalPrograms'] },
              description:
                'Collections to return. Omit for all four. Only these four values are accepted by the API; ' +
                'anything else is silently ignored and returns every collection',
            },
            showActiveOnly: {
              type: 'boolean',
              description: 'When true, services are narrowed to the ones that can pay now (Current). Other collections are unaffected',
            },
            startDate: {
              type: 'string',
              description:
                'ISO date. Includes services EXPIRING on or after this date (observed behaviour; the spec claims purchase date). ' +
                'Omit for the default window, which drops expired purchases',
            },
          },
          required: ['clientId'],
        },
      },
      {
        name: 'getClientContactLogs',
        description:
          'Get a client\'s contact logs (read-only), every page fetched. Each row carries createdBy: { id, name } of the staff member who created the log. Always sends a wide StartDate/EndDate, because the endpoint defaults to the current date only',
        inputSchema: {
          type: 'object',
          properties: {
            clientId: { type: 'string', description: 'Client ID' },
          },
          required: ['clientId'],
        },
      },
      {
        name: 'addContactLog',
        description:
          'Add one contact log for a client. test: true is a dry run: sent as Test: true, Mindbody validates the log and saves nothing, and the result has dryRun: true and no id (CreatedBy is not filled on a dry run)',
        inputSchema: {
          type: 'object',
          properties: {
            clientId: { type: 'string', description: 'Client ID' },
            contactMethod: { type: 'string', description: 'How the client wants to be contacted' },
            text: { type: 'string', description: 'The contact log body' },
            isComplete: { type: 'boolean', description: 'Marks the contact log complete' },
            test: {
              type: 'boolean',
              description:
                'Dry run (default false): sent as Test. Mindbody validates the log, saves nothing and the result carries dryRun: true with no id. CreatedBy is not filled on a dry run.',
            },
          },
          required: ['clientId', 'contactMethod'],
        },
      },
      {
        name: 'deleteContactLog',
        description:
          'Delete one contact log by ID for a client. The log is looked up on that client first; a log not found on the given client is refused and no delete request is sent',
        inputSchema: {
          type: 'object',
          properties: {
            clientId: { type: 'string', description: 'Client ID' },
            contactLogId: { type: 'number', description: 'The contact log ID' },
          },
          required: ['clientId', 'contactLogId'],
        },
      },

      {
        name: 'getServices',
        description: 'Get available services (class packages, memberships)',
        inputSchema: {
          type: 'object',
          properties: {
            programIds: { type: 'array', items: { type: 'number' }, description: 'Program IDs' },
            sessionTypeIds: { type: 'array', items: { type: 'number' }, description: 'Session type IDs' },
            locationId: { type: 'number', description: 'Location ID' },
            classId: { type: 'number', description: 'Class ID' },
            hideRelatedPrograms: { type: 'boolean', description: 'Hide related programs' },
          },
        },
      },
      {
        name: 'resolveCheckoutService',
        description: 'At checkout, pick the single-visit service this staff member\'s title books for a session type, from the local pricing map. Checks the mapping against the live catalogue and returns the price. Pass serviceId as the cart item metadata.id. Any status other than "resolved" means stop and ask; never guess a title.',
        inputSchema: {
          type: 'object',
          properties: {
            staffId: { type: 'number', description: 'Staff ID of the stylist performing the session' },
            sessionTypeId: { type: 'number', description: 'Session type ID of the appointment' },
            locationId: { type: 'number', description: 'Location ID (optional)' },
          },
          required: ['staffId', 'sessionTypeId'],
        },
      },
      {
        name: 'getPricingMap',
        description: 'The local staff title and session-type pricing map, with live staff names. Flags staff no longer on the staff list.',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'setStylistTier',
        description: `Set or clear one staff member's title in the local pricing map. Titles: ${STYLIST_TIERS.join(', ')}. Pass tier null to clear. The staff ID must be on the live staff list.`,
        inputSchema: {
          type: 'object',
          properties: {
            staffId: { type: 'number', description: 'Staff ID' },
            tier: { type: ['string', 'null'], enum: [...STYLIST_TIERS, null], description: 'Title, or null to clear' },
          },
          required: ['staffId', 'tier'],
        },
      },
      {
        name: 'getSessionTypePricingOptions',
        description: 'Single-visit services that book a session type, with a suggested title for each (from the service name) and the mapping currently stored. Use it to fill in setSessionTypeService.',
        inputSchema: {
          type: 'object',
          properties: {
            sessionTypeId: { type: 'number', description: 'Session type ID' },
            locationId: { type: 'number', description: 'Location ID (optional)' },
          },
          required: ['sessionTypeId'],
        },
      },
      {
        name: 'setSessionTypeService',
        description: 'Set or clear the single-visit service a title books for a session type. The service must be offered for that session type in the live catalogue. Pass serviceId null to clear.',
        inputSchema: {
          type: 'object',
          properties: {
            sessionTypeId: { type: 'number', description: 'Session type ID' },
            tier: { type: 'string', enum: [...STYLIST_TIERS], description: 'Title' },
            serviceId: { type: ['number', 'null'], description: 'Service ID, or null to clear' },
            locationId: { type: 'number', description: 'Location ID (optional)' },
          },
          required: ['sessionTypeId', 'tier', 'serviceId'],
        },
      },
      {
        name: 'getPackages',
        description: 'Get class packages. A package has no price of its own: classCount and price are summed from the services it contains, and per-service prices are in services[].',
        inputSchema: {
          type: 'object',
          properties: {
            locationId: { type: 'number', description: 'Location ID' },
            packageIds: { type: 'array', items: { type: 'number' }, description: 'Package IDs' },
            sellOnline: { type: 'boolean', description: 'Only packages that can be sold online' },
          },
        },
      },
      {
        name: 'getProducts',
        description: 'Get retail products',
        inputSchema: {
          type: 'object',
          properties: {
            productIds: { type: 'array', items: { type: 'number' }, description: 'Product IDs' },
            searchText: { type: 'string', description: 'Search text' },
            categoryIds: { type: 'array', items: { type: 'number' }, description: 'Category IDs' },
            subCategoryIds: { type: 'array', items: { type: 'number' }, description: 'Subcategory IDs' },
            sellOnline: { type: 'boolean', description: 'Filter for online products' },
          },
        },
      },
      {
        name: 'getContracts',
        description: 'Get available contracts/memberships. `locationId` is REQUIRED: the API answers HTTP 400 MissingRequiredFields without it. Categories of a product and the type of a contract are not returned by the API, so only their ids are exposed.',
        inputSchema: {
          type: 'object',
          properties: {
            locationId: { type: 'number', description: 'Location ID (required)' },
            contractIds: { type: 'array', items: { type: 'number' }, description: 'Contract IDs' },
            soldOnline: { type: 'boolean', description: 'Filter for online contracts' },
          },
          required: ['locationId'],
        },
      },
      {
        name: 'getCustomPaymentMethods',
        description: 'List the site\'s custom payment methods with their ids. A Custom checkout payment needs one of these ids as metadata.id.',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'getSales',
        description: 'Read-only sales history (GET /sale/sales) with a per-sales-rep summary of retail product sales. Optionally matches product sales to staff on same-day appointments (best effort). ' +
          'Sales do not show what a visit was worth: a visit is often paid from an earlier package, so start from getStaffAppointments and its clientServiceId. ' +
          'Every sale is listed, so a busy site\'s month is too large for one result: for totals pass summaryOnly, for one client use getClientPurchases, otherwise read a few days at a time. ' +
          'Two kinds of line are not what they look like. isAccountTopUp marks money added to a client\'s account (Mindbody flags it isService): leave it out of revenue and spend, or it counts twice when used. ' +
          'A line with contractId is one contract instalment, so never divide it by the package\'s session count. ' +
          'A null salesRepId means no rep was recorded. saleDateTime is site-local (no UTC offset); do not convert it.',
        inputSchema: {
          type: 'object',
          properties: {
            startDate: { type: 'string', description: 'Start date (YYYY-MM-DD, site-local). Without endDate, covers only this day. With neither date: the 1st of the current month through today at the site' },
            endDate: { type: 'string', description: 'End date (YYYY-MM-DD, site-local), inclusive. Without startDate, covers only this day' },
            productsOnly: { type: 'boolean', description: 'Keep only retail product items (IsService false) and drop sales left empty' },
            salesRepIds: { type: 'array', items: { type: 'number' }, description: 'Only sales credited to these sales rep (staff) IDs' },
            clientIds: { type: 'array', items: { type: 'string' }, description: 'Only sales to these client IDs' },
            matchAppointments: { type: 'boolean', description: 'Also attribute product sales to staff on any appointment the same client had that site-local day (default false)' },
            summaryOnly: { type: 'boolean', description: 'Return byClient totals (services, products and account top-ups apart, returns excluded, highest serviceTotal first) and bySalesRep instead of the sales (default false)' },
          },
        },
      },
      {
        name: 'getSale',
        description: 'Read the one sale with this id on this site-local day (GET /sale/sales). SaleId is always sent with the day\'s StartSaleDateTime/EndSaleDateTime, because SaleId alone only searches the API\'s recent window and returns an empty 200 for an older sale (D-15). A wrong id or day is a not-found error, not an empty result. If the day is unknown, find the sale with getSales or getClientPurchases first. A null salesRepId means Mindbody recorded no rep: do not infer one from the appointment. saleDateTime is site-local (no UTC offset); do not convert it.',
        inputSchema: {
          type: 'object',
          properties: {
            saleId: { type: 'number', description: 'Sale ID to read (required)' },
            date: { type: 'string', description: 'The sale\'s site-local day (YYYY-MM-DD, required). Sent as StartSaleDateTime T00:00:00 and EndSaleDateTime T23:59:59' },
          },
          required: ['saleId', 'date'],
        },
      },
      {
        name: 'checkoutShoppingCart',
        description:
          'Process a shopping cart checkout. Commits a real sale unless test is true (dry run). ' +
          'Each item is sold at its catalogue price: the Mindbody API has no per-sale price override, and ' +
          'discountAmount can only lower a price. A sale that needs a different price (for example a 0-priced, ' +
          'hourly-billed option) must be recorded in the Mindbody web app instead; a client purchases read can then confirm it.',
        inputSchema: {
          type: 'object',
          properties: {
            clientId: { type: 'string', description: 'Client ID' },
            items: {
              type: 'array',
              description: 'Cart items',
              items: {
                type: 'object',
                properties: {
                  item: {
                    type: 'object',
                    properties: {
                      type: { type: 'string', enum: ['Service', 'Product', 'Package', 'Tip'] },
                      metadata: {
                        type: 'object',
                        description:
                          'Service, Product, Package: { id } (the pricing option, product or package ID). Tip: { amount }. ' +
                          'Only that key is sent; any other key (price, name, ...) is dropped without error.',
                        properties: {
                          id: { type: 'number', description: 'Service, Product or Package ID' },
                          amount: { type: 'number', description: 'Tip amount (Tip only)' },
                        },
                      },
                    },
                  },
                  quantity: { type: 'number' },
                  appointmentIds: {
                    type: 'array',
                    items: { type: 'number' },
                    description: 'Existing appointment IDs this item pays for (reconciles). Each must belong to clientId, else the whole checkout is refused',
                  },
                  discountAmount: {
                    type: 'number',
                    minimum: 0,
                    description: 'Amount taken off this item, sent as DiscountAmount. Non-negative; a negative or non-numeric value refuses the checkout. Mindbody ignores it for packages. It cannot raise a price.',
                  },
                  appointmentBookingRequests: {
                    type: 'array',
                    description: 'New appointments to book and pay for with this item (pricing option items only). Sent as AppointmentBookingRequests.',
                    items: {
                      type: 'object',
                      properties: {
                        staffId: { type: 'number' },
                        locationId: { type: 'number' },
                        sessionTypeId: { type: 'number' },
                        startDateTime: { type: 'string', description: 'Site-local yyyy-mm-ddThh:mm:ss' },
                        notes: { type: 'string', description: 'Ignored by Mindbody: sent as Notes, but the booked appointment has no notes (verified on the sandbox). Add notes afterwards with updateAppointment' },
                      },
                      required: ['staffId', 'locationId', 'sessionTypeId', 'startDateTime'],
                    },
                  },
                },
              },
            },
            payments: {
              type: 'array',
              description: 'Payment methods',
              items: {
                type: 'object',
                properties: {
                  type: { type: 'string', enum: ['Cash', 'Check', 'CreditCard', 'Comp', 'Custom', 'StoredCard'] },
                  metadata: {
                    type: 'object',
                    description: 'Always { amount }. Cash/Check: optional notes. StoredCard: lastFour. Custom: id (required), from getCustomPaymentMethods.',
                    properties: {
                      amount: { type: 'number' },
                      id: { type: 'number', description: 'Custom payment method ID (Custom only)' },
                      notes: { type: 'string' },
                      lastFour: { type: 'string' },
                    },
                    required: ['amount'],
                  },
                },
              },
            },
            inStore: { type: 'boolean', description: 'In-store purchase' },
            promotionCode: { type: 'string', description: 'Promotion code' },
            sendEmail: { type: 'boolean', description: 'Send email receipt (default true)' },
            locationId: { type: 'number', description: 'Location ID' },
            test: {
              type: 'boolean',
              description: 'Dry run (default false): Mindbody validates the cart and returns its totals but records no sale. Mindbody does not check payments in test mode, so the tool checks that the payment amounts sum to GrandTotal and returns success false if not. The result carries dryRun: true and no sale ID. All other checks still run.',
            },
          },
          required: ['clientId', 'items', 'payments'],
        },
      },
      {
        name: 'purchaseContract',
        description:
          'Purchase a contract/membership. If Mindbody reports payment processing failures the result is success: false, ' +
          'but the contract may already exist: check getClientContracts before retrying, or the client may be sold it twice',
        inputSchema: {
          type: 'object',
          properties: {
            clientId: { type: 'string', description: 'Client ID' },
            contractId: { type: 'number', description: 'Contract ID' },
            startDate: { type: 'string', description: 'Start date in YYYY-MM-DD format' },
            firstPaymentOccurs: { type: 'string', enum: ['StartDate', 'UponSale', 'BillingDate'] },
            clientSignature: { type: 'string', description: 'Client signature' },
            promotionCode: { type: 'string', description: 'Promotion code' },
            locationId: { type: 'number', description: 'Location ID' },
            useAccountCredit: {
              type: 'boolean',
              description:
                'Bill the contract to the client account balance instead of a payment method. This endpoint ' +
                'refuses the request unless one of CreditCardInfo, StoredCardInfo, UseDirectDebit or ' +
                'UseAccountCredit is supplied, and this server exposes only this one — it takes no card or ' +
                'bank details. It is accepted against a zero balance: the contract commits and the charge is ' +
                'left on the client account.',
            },
          },
          required: ['clientId', 'contractId', 'startDate'],
        },
      },
      
      {
        name: 'getSites',
        description:
          'Get site/business information for the site this server operates on. If the API key reaches more than one site, no site data is returned unless MINDBODY_SITE_ID is configured or siteId is passed; the response then lists availableSites instead. In a sandbox launch, a siteId other than the configured site is refused.',
        inputSchema: {
          type: 'object',
          properties: {
            siteId: { type: 'string', description: 'Explicit site ID to query (overrides the configured default, except in sandbox launches where it must match the pinned site)' },
          },
        },
      },
      {
        name: 'getLocations',
        description: 'Get all studio locations',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'getPrograms',
        description: 'Get programs (yoga, pilates, etc.)',
        inputSchema: {
          type: 'object',
          properties: {
            scheduleType: { type: 'string', enum: ['All', 'Class', 'Enrollment', 'Appointment'] },
            onlineOnly: { type: 'boolean', description: 'Online programs only' },
          },
        },
      },
      {
        name: 'getResources',
        description: 'Get resources (rooms, equipment). Only the filters below are sent: the endpoint has no session-type or date filter, and passing an undocumented `sessionTypeIds` to it returns HTTP 500 rather than being ignored.',
        inputSchema: {
          type: 'object',
          properties: {
            locationIds: { type: 'array', items: { type: 'number' }, description: 'Location IDs' },
            programIds: { type: 'array', items: { type: 'number' }, description: 'Program IDs' },
            resourceIds: { type: 'array', items: { type: 'number' }, description: 'Resource IDs' },
            scheduleTypes: { type: 'array', items: { type: 'string' }, description: 'Schedule types' },
            includeInactive: { type: 'boolean', description: 'Include inactive resources' },
          },
        },
      },
      {
        name: 'getSessionTypes',
        description: 'Get session types (class types, appointment types)',
        inputSchema: {
          type: 'object',
          properties: {
            programIds: { type: 'array', items: { type: 'number' }, description: 'Program IDs' },
            onlineOnly: { type: 'boolean', description: 'Online sessions only' },
          },
        },
      },
      {
        name: 'getActivationCode',
        description: 'Get site activation code',
        inputSchema: { type: 'object', properties: {} },
      },
      
      {
        name: 'getStaffAppointments',
        description:
          "Get staff appointments. For counts, or any range over about a week across all staff, pass summaryOnly: the full list for a busy site's month is too large for one result. " +
          "clientServiceId is the purchased service paying for the appointment: a service id in getClientCompleteInfo (pass startDate there to include used-up services). " +
          "To value a visit paid from a package, take that service's payment date and count, find its price with getClientPurchases on that date, and divide by the count. Do not match visits to same-day sales by name",
        inputSchema: {
          type: 'object',
          properties: {
            staffIds: { type: 'array', items: { type: 'number' }, description: 'Staff IDs' },
            locationIds: { type: 'array', items: { type: 'number' }, description: 'Location IDs' },
            startDate: { type: 'string', description: 'Start date (YYYY-MM-DD, site-local). Without endDate, covers only this day. With neither date: today through 7 days ahead at the site' },
            endDate: { type: 'string', description: 'End date (YYYY-MM-DD, site-local), inclusive. Without startDate, covers only this day' },
            appointmentIds: { type: 'array', items: { type: 'number' }, description: 'Appointment IDs' },
            clientId: { type: 'string', description: 'Client ID (a single client)' },
            summaryOnly: { type: 'boolean', description: 'Return counts per staff member and status instead of the appointments (default false)' },
          },
          required: [],
        },
      },
      {
        name: 'addAppointment',
        description:
          'Book an appointment. test: true is a dry run: Mindbody validates the booking, saves nothing, and the result has dryRun: true with no appointment. ' +
          'success: true with no appointment and no dryRun means Mindbody sent no appointment details: look it up with getStaffAppointments before booking again, or the client may be booked twice',
        inputSchema: {
          type: 'object',
          properties: {
            clientId: { type: 'string', description: 'Client ID' },
            staffId: { type: 'number', description: 'Staff ID' },
            locationId: { type: 'number', description: 'Location ID' },
            sessionTypeId: { type: 'number', description: 'Session type ID' },
            startDateTime: { type: 'string', description: 'Start date/time in ISO format' },
            resourceIds: { type: 'array', items: { type: 'number' }, description: 'Resource IDs' },
            notes: { type: 'string', description: 'Appointment notes' },
            staffRequested: { type: 'boolean', description: 'Staff requested' },
            executePayment: { type: 'boolean', description: 'Deprecated and ignored: not part of the Mindbody API' },
            sendEmail: { type: 'boolean', description: 'Send confirmation email' },
            applyPayment: { type: 'boolean', description: 'Apply payment' },
            test: {
              type: 'boolean',
              description:
                'Dry run (default false): sent as Test. Mindbody validates the appointment, saves nothing and the result carries dryRun: true with no appointment. Refused with sendEmail or applyPayment. Repeat without test to book.',
            },
          },
          required: ['clientId', 'staffId', 'locationId', 'sessionTypeId', 'startDateTime'],
        },
      },
      {
        name: 'updateAppointment',
        description:
          "Update ONE appointment belonging to ONE client: reschedule, change staff, session type, notes or resources, or apply a " +
          `status action via execute (confirm, unconfirm, arrive, unarrive, complete). Guards, all checked before ` +
          `anything is written: clientId and appointmentId must both be given; the appointment must belong to that ` +
          `client, else "not found for this client"; a cancelled, late-cancelled or None appointment, or one with an ` +
          `unknown status, accepts no update; a completed or no-show one takes no status action (confirm and ` +
          `unconfirm included), no payment, no reschedule and no session type change (notes, staff and resources ` +
          `are still fine); booked, confirmed, requested and arrived ones accept every update; ` +
          `execute complete needs the appointment to have started, in the site's timezone. applyPayment may not be ` +
          `combined with a reschedule. test: true is a dry run: the same guards run, Mindbody validates the ` +
          `update and nothing is saved (result has dryRun: true). success: true with no appointment and no dryRun ` +
          `means Mindbody sent no appointment details: look it up with getStaffAppointments before repeating the ` +
          `update, which may already be applied. Does not cancel: use cancelAppointments.`,
        inputSchema: {
          type: 'object',
          properties: {
            clientId: { type: 'string', description: 'Client ID who owns the appointment; verified before any write' },
            appointmentId: { type: 'number', description: 'Appointment ID' },
            staffId: { type: 'number', description: 'Staff ID' },
            sessionTypeId: {
              type: 'number',
              description:
                'New session type (service), a positive integer. Allowed on Booked, Confirmed and Arrived ' +
                'appointments; refused on Completed, NoShow, Cancelled and LateCancelled. Not a reschedule, so it ' +
                'may be combined with applyPayment. Mindbody may reset the end time to the new type\'s duration; ' +
                'the response returns the updated times and sessionTypeId.',
            },
            startDateTime: { type: 'string', description: 'Start date/time' },
            endDateTime: { type: 'string', description: 'End date/time' },
            resourceIds: { type: 'array', items: { type: 'number' }, description: 'Resource IDs' },
            notes: { type: 'string', description: 'Notes' },
            execute: {
              type: 'string',
              enum: [...UPDATE_APPOINTMENT_EXECUTE_VALUES],
              description:
                'Status action to apply. Cancellation is not accepted here; use cancelAppointments. ' +
                'complete additionally requires the appointment to have started.',
            },
            executePayment: { type: 'boolean', description: 'Deprecated and ignored: not part of the Mindbody API' },
            sendEmail: { type: 'boolean', description: 'Send email' },
            applyPayment: {
              type: 'boolean',
              description:
                "Apply a current applicable client service from the client's account. Refused alongside a " +
                'reschedule, and on a Completed or NoShow appointment.',
            },
            test: {
              type: 'boolean',
              description:
                'Dry run (default false): sent as Test. Every guard still runs, so a dry run is refused wherever ' +
                'a real call would be. Refused with sendEmail or applyPayment. Mindbody validates the update and saves nothing; the result carries ' +
                'dryRun: true and no appointment. Repeat without test to apply it.',
            },
          },
          required: ['clientId', 'appointmentId'],
        },
      },
      {
        name: 'cancelAppointments',
        description:
          `Cancel future appointments for a single client. Guards, all checked before anything is cancelled: ` +
          `one client per call; 1-${MAX_CANCELLATIONS_PER_REQUEST} appointment IDs, no duplicates; ` +
          `each appointment must belong to that client, start in the future, and be booked, confirmed or requested; ` +
          `cancelled, late-cancelled, completed, no-show, arrived (un-arrive it or cancel in Mindbody directly), None ` +
          `and unknown statuses are refused. ` +
          `test: true is a dry run: the same guards run, Mindbody validates the cancellation and nothing is saved ` +
          `(result has dryRun: true and no cancelled IDs); it is refused with lateCancel or sendEmail. ` +
          `Otherwise sendEmail (default false) can email a real client. All-or-nothing: if any ID fails a guard, ` +
          `none are cancelled. Cancellations run one at a time and stop at the first failure.`,
        inputSchema: {
          type: 'object',
          properties: {
            clientId: { type: 'string', description: 'Client ID who owns every appointment' },
            appointmentIds: {
              type: 'array',
              items: { type: 'number' },
              description: `1-${MAX_CANCELLATIONS_PER_REQUEST} appointment IDs to cancel`,
            },
            lateCancel: { type: 'boolean', description: 'Record as late cancellations (default false). Refused unless a late-cancel window applies to each (MINDBODY_LATE_CANCEL_WINDOW_RULES first match, else MINDBODY_LATE_CANCEL_WINDOW_HOURS), and then only for sessions starting within that window' },
            sendEmail: { type: 'boolean', description: 'Email the client about the cancellation (default false)' },
            test: {
              type: 'boolean',
              description:
                'Dry run (default false): sent as Test with Execute: cancel. Every guard still runs, no cancellation is saved, and the result carries dryRun: true with an empty cancelled list. Refused with lateCancel or sendEmail.',
            },
          },
          required: ['clientId', 'appointmentIds'],
        },
      },
      {
        name: 'cancelClientBooking',
        description:
          'Cancel one booking for one client and choose late or normal. Give exactly one locator: classId, appointmentId, ' +
          'visitId, or startDateTime (site-local, optionally narrowed by classScheduleId). The client\'s schedule is read ' +
          '(the locator\'s day for startDateTime, otherwise today through 30 days) and only booked, non-waitlisted, ' +
          'non-signed-in, future rows are kept (an appointment must be Booked, Confirmed or Requested; any other status is refused before further reads); zero or several matches refuse with the candidates and write nothing. ' +
          'lateCancel omitted: late when the start is inside the booking\'s window (first matching MINDBODY_LATE_CANCEL_WINDOW_RULES entry, else MINDBODY_LATE_CANCEL_WINDOW_HOURS), normal otherwise (normal when no window applies; refused when a rule cannot be decided or either setting is invalid). ' +
          'lateCancel true: refused outside the window or when none applies. The write goes through cancelAppointments, ' +
          'cancelEnrollmentVisits or removeClientFromClass by kind, so all their guards apply; waitlist entries are refused. ' +
          'Never retried: if the POST fails the schedule is re-read once and outcome is cancelled, still-booked or unknown. ' +
          'observeBalance true: the paying service\'s Remaining and the account balance are read before and after the write ' +
          '(two GETs, three for an appointment) and returned as impact { observed, reason, serviceId, remainingBefore, remainingAfter, ' +
          'consumed, accountBalanceBefore, accountBalanceAfter, accountBalanceDelta, readAtBefore, readAtAfter, caveats }. ' +
          'It is the observed forfeit, never a fee: the API exposes no fee ledger. ' +
          'Returns { success, outcome, mode, booking, decision, receipt: { tool, endpoint, request (exact body), response, error }, impact?, message }.',
        inputSchema: {
          type: 'object',
          properties: {
            clientId: { type: 'string', description: 'Client ID who owns the booking' },
            classId: { type: 'number', description: 'Locator: the class ID of a drop-in or enrollment session' },
            appointmentId: { type: 'number', description: 'Locator: an appointment ID' },
            visitId: { type: 'number', description: 'Locator: a visit ID from getClientSchedule' },
            startDateTime: { type: 'string', description: 'Locator: site-local start, YYYY-MM-DDTHH:MM[:SS], no offset' },
            classScheduleId: { type: 'number', description: 'Narrows a startDateTime match to one class schedule' },
            lateCancel: { type: 'boolean', description: 'Omit to let the resolver decide; true forces late (refused outside the window); false forces normal' },
            sendEmail: { type: 'boolean', description: 'Email the client (default false)' },
            observeBalance: { type: 'boolean', description: 'Read the paying service\'s Remaining and the account balance before and after, and return impact (default false)' },
          },
          required: ['clientId'],
        },
      },
      {
        name: 'getBookableItems',
        description: 'Get available appointment slots',
        inputSchema: {
          type: 'object',
          properties: {
            sessionTypeIds: { type: 'array', items: { type: 'number' }, description: 'Session type IDs' },
            locationIds: { type: 'array', items: { type: 'number' }, description: 'Location IDs' },
            staffIds: { type: 'array', items: { type: 'number' }, description: 'Staff IDs' },
            startDate: { type: 'string', description: 'Start date (YYYY-MM-DD, site-local). Without endDate, covers only this day. With neither date: today through 7 days ahead at the site' },
            endDate: { type: 'string', description: 'End date (YYYY-MM-DD, site-local), inclusive. Without startDate, covers only this day' },
            appointmentId: { type: 'number', description: 'Appointment ID for rescheduling' },
          },
          required: ['sessionTypeIds'],
        },
      },
      {
        name: 'getActiveSessionTimes',
        description:
          'Get the active session start times (the business-hours increments at which sessions can be scheduled; not bookable availability, use getBookableItems for that). Returns activeTimes (all "HH:MM:SS" start times), bySessionType (sessionTypeId with its own activeTimes) and totalActiveTimes',
        inputSchema: {
          type: 'object',
          properties: {
            scheduleType: { type: 'string', enum: ['All', 'Class', 'Enrollment', 'Appointment'] },
            sessionTypeIds: { type: 'array', items: { type: 'number' }, description: 'Session type IDs' },
            startTime: { type: 'string', description: 'Start time' },
            endTime: { type: 'string', description: 'End time (HH:MM:SS)' },
          },
        },
      },
      {
        name: 'getScheduleItems',
        description: 'Get schedule items/availability',
        inputSchema: {
          type: 'object',
          properties: {
            locationIds: { type: 'array', items: { type: 'number' }, description: 'Location IDs' },
            staffIds: { type: 'array', items: { type: 'number' }, description: 'Staff IDs' },
            startDate: { type: 'string', description: 'Start date (YYYY-MM-DD, site-local). Without endDate, covers only this day. With neither date: today through 7 days ahead at the site' },
            endDate: { type: 'string', description: 'End date (YYYY-MM-DD, site-local), inclusive. Without startDate, covers only this day' },
            ignorePrepFinishTimes: { type: 'boolean', description: 'Ignore appointment prep/finish times' },
          },
        },
      },
      
      {
        name: 'getEnrollments',
        description: 'List enrollments (courses, workshops, series) scheduled at the site: GET /enrollment/enrollments. Each row is a ClassSchedule whose Program has ScheduleType Enrollment; its `id` is the classScheduleId that addClientToEnrollment takes. Without dates: today through 365 days ahead in the site timezone. Sessions (individual classes) are not included; getClasses has no enrollment filter, so call it with a date range, locationIds and staffIds and match the class name.',
        inputSchema: {
          type: 'object',
          properties: {
            locationIds: { type: 'array', items: { type: 'number' }, description: 'Location IDs' },
            classScheduleIds: { type: 'array', items: { type: 'number' }, description: 'Enrollment (class schedule) IDs' },
            staffIds: { type: 'array', items: { type: 'number' }, description: 'Staff IDs' },
            programIds: { type: 'array', items: { type: 'number' }, description: 'Program IDs (enrollment programs: getPrograms with scheduleType Enrollment)' },
            sessionTypeIds: { type: 'array', items: { type: 'number' }, description: 'Session type IDs' },
            startDate: { type: 'string', description: 'Start date (YYYY-MM-DD, site-local). Without endDate, covers only this day. With neither date: today through 365 days ahead at the site' },
            endDate: { type: 'string', description: 'End date (YYYY-MM-DD, site-local), inclusive. Without startDate, covers only this day' },
          },
        },
      },
      {
        name: 'addClientToEnrollment',
        description: 'Book one client into one enrollment: POST /enrollment/addclienttoenrollment. With neither enrollDateForward nor enrollOpenDates the client is booked into the whole enrollment. enrollDateForward books every session from that date on (the enrollment must allow date-forward enrollment); enrollOpenDates books only the listed sessions (the enrollment must allow open enrollment). Refuses to book a session the client already holds (Mindbody itself allows double booking). Returns the schedule with its sessions. To move a client to other dates, cancel with cancelEnrollmentVisits and add again; Mindbody has no move operation.',
        inputSchema: {
          type: 'object',
          properties: {
            clientId: { type: 'string', description: 'Client ID' },
            classScheduleId: { type: 'number', description: 'Enrollment ID (the `id` from getEnrollments)' },
            enrollDateForward: { type: 'string', description: 'Enroll from this date on (YYYY-MM-DD or YYYY-MM-DDTHH:MM[:SS], site-local, no offset). Takes priority over enrollOpenDates' },
            enrollOpenDates: { type: 'array', items: { type: 'string' }, description: 'Enroll only for these session date-times (YYYY-MM-DDTHH:MM[:SS], site-local, no offset)' },
            waitlist: { type: 'boolean', description: 'Add to the enrollment waitlist instead (default false)' },
            waitlistEntryId: { type: 'number', description: 'Move this waitlist entry into the enrollment' },
            sendEmail: { type: 'boolean', description: 'Email the client (default false)' },
            test: { type: 'boolean', description: 'Validate only; nothing is committed (default false)' },
          },
          required: ['clientId', 'classScheduleId'],
        },
      },
      {
        name: 'getClientEnrollments',
        description: 'A client\'s enrollments (courses, workshops, series) with every session they hold, grouped by enrollment. Reads the client schedule (GET /client/clientschedule, waitlist entries included) and resolves each visit\'s class (GET /class/classes); a visit counts as an enrollment session only when its class belongs to a Program with ScheduleType Enrollment, so drop-in classes and appointments are excluded. Each session carries the visitId that cancelEnrollmentVisits takes. Without dates: today through 365 days ahead in the site timezone, so past sessions appear only when startDate is given.',
        inputSchema: {
          type: 'object',
          properties: {
            clientId: { type: 'string', description: 'Client ID' },
            startDate: { type: 'string', description: 'Start date (YYYY-MM-DD); default today at the site' },
            endDate: { type: 'string', description: 'End date (YYYY-MM-DD); default 365 days after today at the site' },
          },
          required: ['clientId'],
        },
      },
      {
        name: 'cancelEnrollmentVisits',
        description: `Cancel 1 to ${MAX_ENROLLMENT_CANCELLATIONS_PER_REQUEST} future enrollment sessions for ONE client, by visit ID (from getClientEnrollments), via POST /class/removeclientfromclass. Before anything is written, every visit must be on the client's own schedule, be a booked enrollment session (not an appointment, waitlist entry or drop-in class), start in the future in the site timezone, and not be late-cancelled or signed in (Mindbody reports future unattended enrollment visits as missed, so that flag is not a guard). All-or-nothing: if any visit fails a guard nothing is cancelled and \`rejected\` says why. This is the only way to drop a client from an enrollment; to move them to other dates, cancel then addClientToEnrollment.`,
        inputSchema: {
          type: 'object',
          properties: {
            clientId: { type: 'string', description: 'Client ID who owns every visit' },
            visitIds: { type: 'array', items: { type: 'number' }, description: `1 to ${MAX_ENROLLMENT_CANCELLATIONS_PER_REQUEST} visit IDs, no duplicates` },
            lateCancel: { type: 'boolean', description: 'Record as late cancellations (default false). Refused unless a late-cancel window applies to each (MINDBODY_LATE_CANCEL_WINDOW_RULES first match, else MINDBODY_LATE_CANCEL_WINDOW_HOURS), and then only for sessions starting within that window' },
            sendEmail: { type: 'boolean', description: 'Email the client (default false)' },
          },
          required: ['clientId', 'visitIds'],
        },
      },
    ], isReadOnlyMode())],
  };
};

type ToolArguments = Record<string, unknown>;
type ToolHandler = (args: ToolArguments) => Promise<CallToolResult>;

function unknownToolResult(name: string): CallToolResult {
  return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };
}

function jsonResult(value: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] };
}

function toolErrorResult(error: unknown): CallToolResult {
  return { content: [{ type: 'text', text: `Error: ${errorMessage(error)}` }], isError: true };
}

const classToolHandlers: Record<string, ToolHandler> = {
  getTeacherSchedule: async (args) => {
    const teacherResult = await getTeacherScheduleTool(
      args.teacherName as string,
      args.startDate as string | undefined,
      args.endDate as string | undefined
    );
    return jsonResult(teacherResult);
  },
  getClasses: async (args) => {
    const classesResult = await getClassesTool(
      args.startDate as string | undefined,
      args.endDate as string | undefined,
      args.locationIds as number[] | undefined,
      args.classDescriptionIds as number[] | undefined,
      args.staffIds as number[] | undefined
    );
    return jsonResult(classesResult);
  },
  getClassDescriptions: async () => {
    const descriptionsResult = await getClassDescriptionsTool();
    return jsonResult(descriptionsResult);
  },
  getClassSchedules: async (args) => {
    const schedulesResult = await getClassSchedulesTool(
      args.locationIds as number[] | undefined,
      args.sessionTypeIds as number[] | undefined,
      args.staffIds as number[] | undefined,
      args.programIds as number[] | undefined
    );
    return jsonResult(schedulesResult);
  },
  addClientToClass: async (args) => {
    const addClassResult = await addClientToClassTool(
      args.clientId as string,
      args.classId as number,
      args.requirePayment as boolean | undefined,
      args.waitlist as boolean | undefined,
      args.test as boolean | undefined
    );
    return jsonResult(addClassResult);
  },
  removeClientFromClass: async (args) => {
    const removeClassResult = await removeClientFromClassTool(
      args.clientId as string,
      args.classId as number,
      args.lateCancel as boolean | undefined,
      undefined,
      undefined,
      args.sendEmail as boolean | undefined
    );
    return jsonResult(removeClassResult);
  },
  getWaitlistEntries: async (args) => {
    const waitlistResult = await getWaitlistEntriesTool(
      args.classScheduleIds as number[] | undefined,
      args.classIds as number[] | undefined,
      args.clientIds as string[] | undefined
    );
    return jsonResult(waitlistResult);
  },
  substituteClassTeacher: async (args) => {
    const subResult = await substituteClassTeacherTool(
      args.classId as number,
      args.substituteTeacherId as number
    );
    return jsonResult(subResult);
  },
  getClassVisits: async (args) => {
    const classVisitsResult = await getClassVisitsTool(
      args.classId as number,
      args.lastModifiedDate as string | undefined
    );
    return jsonResult(classVisitsResult);
  },
};

const clientToolHandlers: Record<string, ToolHandler> = {
  getClients: async (args) => {
    const clientsResult = await getClientsTool(
      args.searchText as string | undefined,
      args.clientIds as string[] | undefined,
      args.lastModifiedDate as string | undefined,
      args.isProspect as boolean | undefined
    );
    return jsonResult(clientsResult);
  },
  addClient: async (args) => {
    const addClientResult = await addClientTool(
      args.firstName as string,
      args.lastName as string,
      args.email as string | undefined,
      args.mobilePhone as string | undefined,
      args.birthDate as string | undefined,
      args.addressLine1 as string | undefined,
      args.city as string | undefined,
      args.state as string | undefined,
      args.postalCode as string | undefined,
      args.country as string | undefined,
      args.emergencyContactName as string | undefined,
      args.emergencyContactPhone as string | undefined,
      args.emergencyContactRelationship as string | undefined,
      args.sendAccountEmails as boolean | undefined,
      args.referredBy as string | undefined
    );
    return jsonResult(addClientResult);
  },
  updateClient: async (args) => {
    const updateClientResult = await updateClientTool(
      args.clientId as string,
      args.updates as any
    );
    return jsonResult(updateClientResult);
  },
  getClientVisits: async (args) => {
    const visitsResult = await getClientVisitsTool(
      args.clientId as string,
      args.startDate as string | undefined,
      args.endDate as string | undefined
    );
    return jsonResult(visitsResult);
  },
  getClientSchedule: async (args) => {
    const clientScheduleResult = await getClientScheduleTool(
      args.clientId as string,
      args.startDate as string | undefined,
      args.endDate as string | undefined
    );
    return jsonResult(clientScheduleResult);
  },
  getClientMemberships: async (args) => {
    const membershipsResult = await getClientMembershipsTool(
      args.clientId as string,
      args.locationId as number | undefined
    );
    return jsonResult(membershipsResult);
  },
  addClientArrival: async (args) => {
    const arrivalResult = await addClientArrivalTool(
      args.clientId as string,
      args.locationId as number
    );
    return jsonResult(arrivalResult);
  },
  getClientAccountBalances: async (args) => {
    const balancesResult = await getClientAccountBalancesTool(args.clientId as string);
    return jsonResult(balancesResult);
  },
  getClientContracts: async (args) => {
    const contractsResult = await getClientContractsTool(args.clientId as string);
    return jsonResult(contractsResult);
  },
  getClientFormulaNotes: async (args) => {
    const formulaNotesResult = await getClientFormulaNotesTool(
      args.clientId as string | undefined,
      args.appointmentId as number | undefined
    );
    return jsonResult(formulaNotesResult);
  },
  getClientPurchases: async (args) => {
    const purchasesResult = await getClientPurchasesTool(args.clientId as string, {
      startDate: args.startDate as string | undefined,
      endDate: args.endDate as string | undefined,
      saleId: typeof args.saleId === 'number' ? args.saleId : undefined,
    });
    return jsonResult(purchasesResult);
  },
  getClientCompleteInfo: async (args) => {
    const completeInfoResult = await getClientCompleteInfoTool(args.clientId as string, {
      requiredClientData: Array.isArray(args.requiredClientData)
        ? (args.requiredClientData as Array<'Services' | 'Contracts' | 'Memberships' | 'ArrivalPrograms'>)
        : undefined,
      showActiveOnly: args.showActiveOnly === true ? true : undefined,
      startDate: typeof args.startDate === 'string' ? args.startDate : undefined,
    });
    return jsonResult(completeInfoResult);
  },
  getClientContactLogs: async (args) => {
    const contactLogsResult = await getClientContactLogsTool(args.clientId as string);
    return jsonResult(contactLogsResult);
  },
  addContactLog: async (args) => {
    const addResult = await addContactLogTool(
      args.clientId as string,
      args.contactMethod as string,
      args.text as string | undefined,
      args.isComplete as boolean | undefined,
      args.test as boolean | undefined
    );
    return jsonResult(addResult);
  },
  deleteContactLog: async (args) => {
    const deleteResult = await deleteContactLogTool(
      args.clientId as string,
      args.contactLogId as number
    );
    return jsonResult(deleteResult);
  },
};

const salesToolHandlers: Record<string, ToolHandler> = {
  getServices: async (args) => {
    const servicesResult = await getServicesTool(
      args.programIds as number[] | undefined,
      args.sessionTypeIds as number[] | undefined,
      args.locationId as number | undefined,
      args.classId as number | undefined,
      args.hideRelatedPrograms as boolean | undefined
    );
    return jsonResult(servicesResult);
  },
  resolveCheckoutService: async (args) => {
    const resolved = await resolveCheckoutServiceTool(
      args.staffId as number,
      args.sessionTypeId as number,
      args.locationId as number | undefined
    );
    return jsonResult(resolved);
  },
  getPricingMap: async () => {
    const pricingMap = await getPricingMapTool();
    return jsonResult(pricingMap);
  },
  setStylistTier: async (args) => {
    const updatedTier = await setStylistTierTool(
      args.staffId as number,
      args.tier as StylistTier | null
    );
    return jsonResult(updatedTier);
  },
  getSessionTypePricingOptions: async (args) => {
    const options = await getSessionTypePricingOptionsTool(
      args.sessionTypeId as number,
      args.locationId as number | undefined
    );
    return jsonResult(options);
  },
  setSessionTypeService: async (args) => {
    const updatedService = await setSessionTypeServiceTool(
      args.sessionTypeId as number,
      args.tier as StylistTier,
      args.serviceId as number | null,
      args.locationId as number | undefined
    );
    return jsonResult(updatedService);
  },
  getPackages: async (args) => {
    const packagesResult = await getPackagesTool(
      args.locationId as number | undefined,
      args.packageIds as number[] | undefined,
      args.sellOnline as boolean | undefined
    );
    return jsonResult(packagesResult);
  },
  getProducts: async (args) => {
    const productsResult = await getProductsTool(
      args.productIds as number[] | undefined,
      args.searchText as string | undefined,
      args.categoryIds as number[] | undefined,
      args.subCategoryIds as number[] | undefined,
      args.sellOnline as boolean | undefined
    );
    return jsonResult(productsResult);
  },
  getContracts: async (args) => {
    const getContractsResult = await getContractsTool(
      args.locationId as number,
      args.contractIds as number[] | undefined,
      args.soldOnline as boolean | undefined
    );
    return jsonResult(getContractsResult);
  },
  getCustomPaymentMethods: async () => {
    const customPaymentMethodsResult = await getCustomPaymentMethodsTool();
    return jsonResult(customPaymentMethodsResult);
  },
  getSales: async (args) => {
    const salesResult = await getSalesTool({
      startDate: args.startDate as string | undefined,
      endDate: args.endDate as string | undefined,
      productsOnly: args.productsOnly as boolean | undefined,
      salesRepIds: args.salesRepIds as number[] | undefined,
      clientIds: args.clientIds as string[] | undefined,
      matchAppointments: args.matchAppointments as boolean | undefined,
      summaryOnly: args.summaryOnly as boolean | undefined,
    });
    return jsonResult(salesResult);
  },
  getSale: async (args) => {
    const saleResult = await getSaleTool(args.saleId as number, args.date as string);
    return jsonResult(saleResult);
  },
  checkoutShoppingCart: async (args) => {
    const checkoutResult = await checkoutShoppingCartTool(
      args.clientId as string,
      args.items as any,
      args.payments as any,
      args.inStore as boolean | undefined,
      args.promotionCode as string | undefined,
      args.sendEmail as boolean | undefined,
      args.locationId as number | undefined,
      undefined,
      undefined,
      args.test as boolean | undefined
    );
    return jsonResult(checkoutResult);
  },
  purchaseContract: async (args) => {
    const purchaseResult = await purchaseContractTool(
      args.clientId as string,
      args.contractId as number,
      args.startDate as string,
      args.firstPaymentOccurs as any,
      args.clientSignature as string | undefined,
      args.promotionCode as string | undefined,
      args.locationId as number | undefined,
      args.useAccountCredit as boolean | undefined
    );
    return jsonResult(purchaseResult);
  },
};

const siteToolHandlers: Record<string, ToolHandler> = {
  getStaff: async (args) => {
    const staffResult = await getStaffTool(
      args.staffIds as number[] | undefined,
      args.filters as string[] | undefined,
      args.sessionTypeId as number | undefined,
      args.locationId as number | undefined,
      args.startDateTime as string | undefined
    );
    return jsonResult(staffResult);
  },
  getSignedInStaff: async () => {
    const identityResult = await getSignedInStaffTool();
    return jsonResult(identityResult);
  },
  getSites: async (args) => {
    const sitesResult = await getSitesTool(args.siteId as string | undefined);
    return jsonResult(sitesResult);
  },
  getLocations: async () => {
    const locationsResult = await getLocationsTool();
    return jsonResult(locationsResult);
  },
  getPrograms: async (args) => {
    const programsResult = await getProgramsTool(
      args.scheduleType as any,
      args.onlineOnly as boolean | undefined
    );
    return jsonResult(programsResult);
  },
  getResources: async (args) => {
    const resourcesResult = await getResourcesTool(
      args.locationIds as number[] | undefined,
      args.programIds as number[] | undefined,
      args.resourceIds as number[] | undefined,
      args.scheduleTypes as string[] | undefined,
      args.includeInactive as boolean | undefined
    );
    return jsonResult(resourcesResult);
  },
  getSessionTypes: async (args) => {
    const sessionTypesResult = await getSessionTypesTool(
      args.programIds as number[] | undefined,
      args.onlineOnly as boolean | undefined
    );
    return jsonResult(sessionTypesResult);
  },
  getActivationCode: async () => {
    const activationResult = await getActivationCodeTool();
    return jsonResult(activationResult);
  },
  getStaffAppointments: async (args) => {
    const read = args.summaryOnly === true ? getStaffAppointmentCountsTool : getStaffAppointmentsTool;
    const appointmentsResult = await read(
      args.staffIds as number[],
      args.locationIds as number[] | undefined,
      args.startDate as string | undefined,
      args.endDate as string | undefined,
      args.appointmentIds as number[] | undefined,
      args.clientId as string | undefined
    );
    return jsonResult(appointmentsResult);
  },
  addAppointment: async (args) => {
    const addAppointmentResult = await addAppointmentTool(
      args.clientId as string,
      args.staffId as number,
      args.locationId as number,
      args.sessionTypeId as number,
      args.startDateTime as string,
      args.resourceIds as number[] | undefined,
      args.notes as string | undefined,
      args.staffRequested as boolean | undefined,
      args.executePayment as boolean | undefined,
      args.sendEmail as boolean | undefined,
      args.applyPayment as boolean | undefined,
      args.test as boolean | undefined
    );
    return jsonResult(addAppointmentResult);
  },
  updateAppointment: async (args) => {
    const updateAppointmentResult = await updateAppointmentTool(
      args.clientId as string,
      args.appointmentId as number,
      args.staffId as number | undefined,
      args.startDateTime as string | undefined,
      args.endDateTime as string | undefined,
      args.resourceIds as number[] | undefined,
      args.notes as string | undefined,
      args.executePayment as boolean | undefined,
      args.sendEmail as boolean | undefined,
      args.applyPayment as boolean | undefined,
      args.execute as UpdateAppointmentExecute | undefined,
      args.sessionTypeId as number | undefined,
      args.test as boolean | undefined
    );
    return jsonResult(updateAppointmentResult);
  },
  cancelAppointments: async (args) => {
    const cancelAppointmentsResult = await cancelAppointmentsTool(
      args.clientId as string,
      args.appointmentIds as number[],
      args.lateCancel as boolean | undefined,
      args.sendEmail as boolean | undefined,
      args.test as boolean | undefined
    );
    return jsonResult(cancelAppointmentsResult);
  },
  cancelClientBooking: async (args) => {
    const cancelBookingResult = await cancelClientBookingTool({
      clientId: args.clientId as string,
      classId: args.classId as number | undefined,
      appointmentId: args.appointmentId as number | undefined,
      visitId: args.visitId as number | undefined,
      startDateTime: args.startDateTime as string | undefined,
      classScheduleId: args.classScheduleId as number | undefined,
      lateCancel: args.lateCancel as boolean | undefined,
      sendEmail: args.sendEmail as boolean | undefined,
      observeBalance: args.observeBalance as boolean | undefined,
    });
    return jsonResult(cancelBookingResult);
  },
  getBookableItems: async (args) => {
    const bookableResult = await getBookableItemsTool(
      args.sessionTypeIds as number[],
      args.locationIds as number[] | undefined,
      args.staffIds as number[] | undefined,
      args.startDate as string | undefined,
      args.endDate as string | undefined,
      args.appointmentId as number | undefined
    );
    return jsonResult(bookableResult);
  },
  getActiveSessionTimes: async (args) => {
    const activeTimesResult = await getActiveSessionTimesTool(
      args.scheduleType as any,
      args.sessionTypeIds as number[] | undefined,
      args.startTime as string | undefined,
      args.endTime as string | undefined
    );
    return jsonResult(activeTimesResult);
  },
  getScheduleItems: async (args) => {
    const scheduleItemsResult = await getScheduleItemsTool(
      args.locationIds as number[] | undefined,
      args.staffIds as number[] | undefined,
      args.startDate as string | undefined,
      args.endDate as string | undefined,
      args.ignorePrepFinishTimes as boolean | undefined
    );
    return jsonResult(scheduleItemsResult);
  },
};

const enrollmentToolHandlers: Record<string, ToolHandler> = {
  getEnrollments: async (args) => {
    const enrollmentsResult = await getEnrollmentsTool(
      args.locationIds as number[] | undefined,
      args.classScheduleIds as number[] | undefined,
      args.staffIds as number[] | undefined,
      args.programIds as number[] | undefined,
      args.sessionTypeIds as number[] | undefined,
      args.startDate as string | undefined,
      args.endDate as string | undefined
    );
    return jsonResult(enrollmentsResult);
  },
  addClientToEnrollment: async (args) => {
    const addEnrollmentResult = await addClientToEnrollmentTool(
      args.clientId as string,
      args.classScheduleId as number,
      args.enrollDateForward as string | undefined,
      args.enrollOpenDates as string[] | undefined,
      args.waitlist as boolean | undefined,
      args.sendEmail as boolean | undefined,
      args.test as boolean | undefined,
      args.waitlistEntryId as number | undefined
    );
    return jsonResult(addEnrollmentResult);
  },
  getClientEnrollments: async (args) => {
    const clientEnrollmentsResult = await getClientEnrollmentsTool(
      args.clientId as string,
      args.startDate as string | undefined,
      args.endDate as string | undefined
    );
    return jsonResult(clientEnrollmentsResult);
  },
  cancelEnrollmentVisits: async (args) => {
    const cancelEnrollmentResult = await cancelEnrollmentVisitsTool(
      args.clientId as string,
      args.visitIds as number[],
      args.lateCancel as boolean | undefined,
      args.sendEmail as boolean | undefined
    );
    return jsonResult(cancelEnrollmentResult);
  },
};

const toolHandlers: Record<string, ToolHandler> = {
  ...classToolHandlers,
  ...clientToolHandlers,
  ...salesToolHandlers,
  ...siteToolHandlers,
  ...enrollmentToolHandlers,
};

let signInHandlers: ReturnType<typeof localSignInHandlers> = {};

function ownEntry<T>(table: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

export const callToolHandler = async (request: CallToolRequest): Promise<CallToolResult> => {
  const { name, arguments: args } = request.params;

  try {
    const signInHandler = ownEntry(signInHandlers, name);
    if (signInHandler) return await signInHandler(args);
    assertCallerCredential();
    assertToolAllowed(name);
    const handler = ownEntry(toolHandlers, name);
    if (!handler) return unknownToolResult(name);
    return await handler((args ?? {}) as ToolArguments);
  } catch (error: unknown) {
    return toolErrorResult(error);
  }
};

type ToolCallScope = (work: () => Promise<CallToolResult>) => Promise<CallToolResult>;

function createMcpServerForOneConnection(scopeToolCall?: ToolCallScope): Server {
  const chatSignIn = isLocalOAuth(authSetup);
  const server = new Server(
    {
      name: process.env.MCP_SERVER_NAME || 'mindbody-mcp',
      version: process.env.MCP_SERVER_VERSION || PACKAGE_VERSION,
    },
    {
      capabilities: {
        tools: {},
        ...(chatSignIn ? { prompts: {} } : {}),
      },
    }
  );

  server.setRequestHandler(ListToolsRequestSchema, listToolsHandler);
  server.setRequestHandler(
    CallToolRequestSchema,
    scopeToolCall ? (request) => scopeToolCall(() => callToolHandler(request)) : callToolHandler
  );
  if (chatSignIn) {
    server.setRequestHandler(ListPromptsRequestSchema, () => ({ prompts: [SIGN_IN_PROMPT] }));
    server.setRequestHandler(GetPromptRequestSchema, getSignInPrompt);
  }

  return server;
}

type TransportKind = 'stdio' | 'sse' | 'http';

const TRANSPORT_KINDS = new Set<TransportKind>(['stdio', 'sse', 'http']);

type ParsedFlag = 'transport' | 'port' | 'host' | 'sslCert' | 'sslKey';

const FLAG_NAMES: Record<string, ParsedFlag> = {
  '--transport': 'transport',
  '-t': 'transport',
  '--port': 'port',
  '-p': 'port',
  '--host': 'host',
  '--ssl-cert': 'sslCert',
  '--ssl-key': 'sslKey',
};

type ParsedFlags = Partial<Record<ParsedFlag, string>>;

function nonEmpty(value: string | undefined): string | undefined {
  return value ? value : undefined;
}

function refuseInlineValue(arg: string): void {
  const inline = /^(-[^=]*)=/.exec(arg);
  if (!inline) return;
  console.error(
    `Refusing to start: ${inline[1]}= is not supported. Put a space between an option and its value, as in --port 3000; see --help.`
  );
  process.exit(1);
}

function parseFlags(args: string[]): ParsedFlags {
  const flags: ParsedFlags = {};
  for (let i = 0; i < args.length; i++) {
    refuseInlineValue(args[i]);
    const flag = ownEntry(FLAG_NAMES, args[i]);
    if (flag) flags[flag] = args[++i];
  }
  return flags;
}

function resolveTransport(rawTransport: string | undefined): TransportKind {
  const transport = (nonEmpty(rawTransport) ?? nonEmpty(process.env.MCP_TRANSPORT) ?? 'stdio').toLowerCase();
  if (TRANSPORT_KINDS.has(transport as TransportKind)) return transport as TransportKind;
  console.error(`Unknown transport "${transport}"; expected stdio, sse or http.`);
  process.exit(1);
}

function parsePort(raw: string, source: string): number {
  const port = /^\d+$/.test(raw.trim()) ? Number(raw) : 0;
  if (port >= 1 && port <= 65535) return port;
  console.error(`Invalid port "${raw}" from ${source}; expected a whole number from 1 to 65535.`);
  process.exit(1);
}

function resolvePort(transport: TransportKind, flags: ParsedFlags): number | undefined {
  if (transport === 'stdio') return undefined;
  if ('port' in flags) return parsePort(flags.port ?? '', '--port');
  if (transport === 'http' && process.env.PORT) return parsePort(process.env.PORT, 'PORT');
  return process.env.MCP_PORT ? parsePort(process.env.MCP_PORT, 'MCP_PORT') : undefined;
}

function tlsPath(flags: ParsedFlags, flag: 'sslCert' | 'sslKey', fromEnv: string | undefined): string | undefined {
  return flag in flags ? flags[flag] ?? '' : nonEmpty(fromEnv);
}

function parseArgs(): { transport: TransportKind, port?: number, host?: string, sslCert?: string, sslKey?: string } {
  const flags = parseFlags(process.argv.slice(2));
  const transport = resolveTransport(flags.transport);

  return {
    transport,
    port: resolvePort(transport, flags),
    host: flags.host ?? process.env.MCP_HOST,
    sslCert: tlsPath(flags, 'sslCert', process.env.MCP_SSL_CERT),
    sslKey: tlsPath(flags, 'sslKey', process.env.MCP_SSL_KEY),
  };
}

function isLoopbackHost(host: string): boolean {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

function logDnsRebindingSettings(host: string, dnsRebinding: DnsRebindingSettings): void {
  if (!dnsRebinding.enableDnsRebindingProtection) {
    console.error('DNS rebinding protection: DISABLED (MCP_DNS_REBINDING_PROTECTION opt-out set)');
    return;
  }
  console.error(`DNS rebinding protection: ON (allowed hosts: ${dnsRebinding.allowedHosts.join(', ')})`);
  if (process.env.MCP_ALLOWED_HOSTS || isLoopbackHost(host)) return;
  console.error(
    `WARNING: bound to ${host} but no MCP_ALLOWED_HOSTS set. ` +
    'Remote clients will be rejected until you set MCP_ALLOWED_HOSTS to your public hostname, ' +
    'or set MCP_DNS_REBINDING_PROTECTION=false to disable the check.'
  );
}

function createSseHttpServer(tls: SseTlsMaterial | undefined, host: string, port: number): http.Server | https.Server {
  console.error(`Starting ${tls ? 'HTTPS' : 'HTTP'} SSE server on ${host}:${port}`);
  return tls ? https.createServer(tls) : http.createServer();
}

function logSseEndpoints(host: string, port: number, scheme: 'http' | 'https'): void {
  console.error(`Mindbody MCP Server v${PACKAGE_VERSION} (SSE) listening on ${host}:${port}`);
  console.error(`Health check: ${scheme}://${host}:${port}/health`);
  console.error(`SSE endpoint: ${scheme}://${host}:${port}/sse`);
}

function loadSseTlsOrExit(paths: SseTlsPaths): SseTlsMaterial | undefined {
  try {
    return loadSseTls(paths);
  } catch (error) {
    console.error(errorMessage(error));
    process.exit(1);
  }
}

async function startSSEServer(config: { port?: number, host?: string, sslCert?: string, sslKey?: string }) {
  const port = config.port || 3000;
  const host = config.host || '0.0.0.0';

  const authToken = resolveSseAuthToken(host, process.env.MCP_AUTH_TOKEN);

  const dnsRebinding = resolveDnsRebindingSettings(port);
  logDnsRebindingSettings(host, dnsRebinding);

  const tls = loadSseTlsOrExit(config);
  const httpServer = createSseHttpServer(tls, host, port);

  const sse = createSseRequestHandler({
    createMcpServer: () => createMcpServerForOneConnection(),
    authToken,
    dnsRebinding,
    corsOrigin: process.env.MCP_CORS_ORIGIN || '*',
    serverName: process.env.MCP_SERVER_NAME || 'mindbody-mcp',
    serverVersion: process.env.MCP_SERVER_VERSION || PACKAGE_VERSION,
  });
  httpServer.on('request', sse.listener);

  await new Promise<void>((resolve, reject) => {
    httpServer.listen(port, host, () => {
      logSseEndpoints(host, port, tls ? 'https' : 'http');
      resolve();
    });
    httpServer.on('error', reject);
  });
  
  const shutdown = async (signal: string) => {
    console.error(`\nShutting down SSE server gracefully (${signal})...`);
    await sse.closeAll();
    httpServer.close(() => {
      console.error('Server closed');
      process.exit(0);
    });
  };

  process.on('SIGINT', () => { void shutdown('SIGINT'); });

  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
}

async function startHttp(
  config: { port?: number, host?: string },
  tokenStore?: TokenStore,
  signIn?: OAuthSignIn,
  renewal?: CallerTokenRenewal
) {
  const env = process.env;
  const parseList = (value: string | undefined) =>
    value?.split(',').map((s) => s.trim()).filter(Boolean);

  exitUnlessCloudflareAccessIsFullyConfiguredOrAbsent(env);
  const allowUnauthenticated = env.MCP_ALLOW_UNAUTHENTICATED?.toLowerCase() === 'true';

  try {
    await startHttpServer({
      createServer: () => createMcpServerForOneConnection(),
      port: config.port || 3000,
      host: effectiveHttpHost({ host: config.host, allowUnauthenticated }),
      verifyAccessJwt: env.CF_ACCESS_TEAM_DOMAIN && env.CF_ACCESS_AUD
        ? createAccessJwtVerifier({
          teamDomain: env.CF_ACCESS_TEAM_DOMAIN,
          aud: env.CF_ACCESS_AUD,
          perUser: authSetup.deployment === 'remote',
        })
        : undefined,
      allowUnauthenticated,
      allowedHosts: parseList(env.MCP_ALLOWED_HOSTS),
      version: env.MCP_SERVER_VERSION || PACKAGE_VERSION,
      cacheScopeFor: cacheScopeForAuthSetup(authSetup, tokenStore),
      tokenStore,
      renewal,
      signIn,
      fixedCaller: isLocalOAuth(authSetup) ? LOCAL_CALLER : undefined,
    });
  } catch (error) {
    console.error(errorMessage(error));
    process.exit(1);
  }
}

function exitUnlessCloudflareAccessIsFullyConfiguredOrAbsent(env: NodeJS.ProcessEnv): void {
  if (Boolean(env.CF_ACCESS_TEAM_DOMAIN) !== Boolean(env.CF_ACCESS_AUD)) {
    console.error('Set both CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD, or neither.');
    process.exit(1);
  }
}

function localCallerScope(tokens: TokenStore | undefined, renewal: CallerTokenRenewal | undefined): ToolCallScope | undefined {
  if (!isLocalOAuth(authSetup) || !tokens) return undefined;
  return (work) =>
    runWithCaller({ caller: LOCAL_CALLER, tokens, renewal }, () =>
      runWithCacheScopeOrBypass(cacheScopeForCaller(LOCAL_CALLER, tokens), work)
    );
}

async function startStdioServer(tokens?: TokenStore, renewal?: CallerTokenRenewal) {
  const theOnlyServerForTheSingleStdioClient = createMcpServerForOneConnection(localCallerScope(tokens, renewal));
  const transport = new StdioServerTransport();
  await theOnlyServerForTheSingleStdioClient.connect(transport);
  console.error(`Mindbody MCP Server v${PACKAGE_VERSION} started (STDIO) - Complete yoga studio management`);
}

function resolveCallerTokenStore(): EncryptedFileTokenStore | undefined {
  const settings = tokenStoreSettingsForAuthSetup(authSetup);
  return settings ? new EncryptedFileTokenStore(settings) : undefined;
}

function resolveCallerAuth(
  setup: AuthSetup,
  tokens: TokenStore | undefined
): { signIn?: OAuthSignIn; renewal?: CallerTokenRenewal; chatSignIn?: OAuthSignIn } {
  if (setup.credential !== 'oauth') return {};
  if (!tokens) throw new Error('OAuth sign-in needs the caller token store');
  const settings = resolveOAuthSignInSettings(process.env, tokens, setup);
  const renewal = new CallerTokenRenewal(settings);
  if (setup.deployment === 'remote') return { signIn: new OAuthSignIn(settings), renewal };
  const restartInstruction = `Start again with the ${START_SIGN_IN_TOOL} tool.`;
  return { chatSignIn: new OAuthSignIn({ ...settings, restartInstruction }), renewal };
}

export async function startServer(): Promise<void> {
  const config = parseArgs();

  try {
    assertTransportAllowed(authSetup, {
      transport: config.transport,
      host: config.host,
      allowUnauthenticated: process.env.MCP_ALLOW_UNAUTHENTICATED?.toLowerCase() === 'true',
      accessConfigured: Boolean(process.env.CF_ACCESS_TEAM_DOMAIN && process.env.CF_ACCESS_AUD),
    });
  } catch (error) {
    console.error(errorMessage(error));
    process.exit(1);
  }

  let callerTokens: EncryptedFileTokenStore | undefined;
  let signIn: OAuthSignIn | undefined;
  let renewal: CallerTokenRenewal | undefined;
  try {
    callerTokens = resolveCallerTokenStore();
    const callerAuth = resolveCallerAuth(authSetup, callerTokens);
    ({ signIn, renewal } = callerAuth);
    if (callerAuth.chatSignIn) signInHandlers = localSignInHandlers(callerAuth.chatSignIn, callerTokens);
  } catch (error) {
    console.error(errorMessage(error));
    process.exit(1);
  }

  console.error(`Starting Mindbody MCP Server v${PACKAGE_VERSION}`);
  console.error(`Transport: ${config.transport.toUpperCase()}`);
  
  if (config.transport === 'http') {
    await startHttp(config, callerTokens, signIn, renewal);
  } else if (config.transport === 'sse') {
    await startSSEServer(config);
  } else {
    await startStdioServer(callerTokens, renewal);
  }
}

const isMainEntry =
  (import.meta as ImportMeta & { main?: boolean }).main ??
  process.argv[1] === fileURLToPath(import.meta.url);

if (isMainEntry) {
  startServer().catch((error) => {
    console.error('Fatal error:', error);
    process.exit(1);
  });
}
