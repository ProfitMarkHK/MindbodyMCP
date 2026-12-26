import { mindbodyClient, type IMindbodyClient } from '../api/client.js';
import type { PostPath } from '../api/specPaths.js';
import { classCache, SimpleCache } from '../cache/index.js';
import { nonBooleanFlagRefusal } from '../utils/booleanFlags.js';
import { errorMessage } from '../utils/errors.js';
import {
  LATE_CANCEL_WINDOW_ENV,
  LATE_CANCEL_WINDOW_UNKNOWN,
  lateCancelConfig,
  lateCancelConfigRefusal,
  lateCancelWindowRefusal,
  positiveIdOrUndefined,
  resolveLateCancelWindow,
  type LateCancelConfig,
  type LateCancelContext,
  type LateCancelWindow,
} from '../utils/lateCancel.js';
import { getSiteTimeZone, siteDateString, siteDateStringPlusDays, siteLocalToEpochMs } from '../utils/siteTime.js';
import { cancelAppointmentsTool, lookupAppointmentsForClient, ownedAppointmentRow } from './appointmentManagement.js';
import { buildImpact, readSnapshot, resolvePayingService, type CancelImpact, type ServiceRef } from './cancelImpact.js';
import { removeClientFromClassTool } from './classManagement.js';
import { DEFAULT_CLIENT_SCHEDULE_WINDOW_DAYS, getClientScheduleTool, type ClientBooking } from './clientSchedule.js';
import { cancelEnrollmentVisitsTool } from './enrollmentManagement.js';
import { appointmentRefusal, parseAppointmentStatus } from './appointmentStatus.js';

export type CancelOutcome = 'cancelled' | 'still-booked' | 'unknown' | 'refused';
export type CancelMode = 'late' | 'normal';
export type CancelDelegate = 'cancelAppointments' | 'cancelEnrollmentVisits' | 'removeClientFromClass';

export interface CancelClientBookingRequest {
  clientId: string;
  classId?: number;
  appointmentId?: number;
  visitId?: number;
  startDateTime?: string;
  classScheduleId?: number;
  sendEmail?: boolean;
  lateCancel?: boolean;
  observeBalance?: boolean;
}

export interface CancelDecision {
  mode: CancelMode;
  requested?: boolean;
  windowHours?: number;
  windowSource?: string;
  hoursUntilStart: number;
  reason: string;
}

export interface CancelReceipt {
  tool: CancelDelegate;
  endpoint?: string;
  request?: Record<string, unknown>;
  response?: unknown;
  error?: string;
  sentAt?: string;
  toolResult: unknown;
}

export interface CancelReconcile {
  readAt: string;
  booking: ClientBooking | null;
  error?: string;
}

export interface FailedCancelReconcile extends CancelReconcile {
  error: string;
}

interface SentCancellation {
  mode: CancelMode;
  booking: ClientBooking;
  decision: CancelDecision;
  receipt: CancelReceipt;
  impact?: CancelImpact;
  message: string;
}

export interface CancelledResult extends SentCancellation {
  success: true;
  outcome: 'cancelled';
  reconcile?: CancelReconcile;
}

export interface StillBookedResult extends SentCancellation {
  success: false;
  outcome: 'still-booked';
  reconcile: CancelReconcile;
}

export interface UnknownOutcomeResult extends SentCancellation {
  success: false;
  outcome: 'unknown';
  reconcile: FailedCancelReconcile;
}

export interface RefusedResult {
  success: false;
  outcome: 'refused';
  mode?: CancelMode;
  booking?: ClientBooking;
  candidates?: ClientBooking[];
  decision?: CancelDecision;
  receipt?: CancelReceipt;
  impact?: CancelImpact;
  message: string;
}

export type CancelClientBookingResult = CancelledResult | StillBookedResult | UnknownOutcomeResult | RefusedResult;

interface PostRecord {
  endpoint: string;
  body: Record<string, unknown>;
  sentAt: string;
  response?: unknown;
  error?: string;
}

function recordingClient(inner: IMindbodyClient): { client: IMindbodyClient; posts: PostRecord[] } {
  const posts: PostRecord[] = [];
  const client = Object.create(inner) as IMindbodyClient;
  client.post = async <T>(url: PostPath, data?: unknown, config?: Parameters<IMindbodyClient['post']>[2]): Promise<T> => {
    const record: PostRecord = { endpoint: url, body: { ...(data as Record<string, unknown>) }, sentAt: new Date().toISOString() };
    posts.push(record);
    try {
      const response = await inner.post<T>(url, data, config);
      record.response = response;
      return response;
    } catch (error: unknown) {
      record.error = errorMessage(error, 'request failed');
      throw error;
    }
  };
  return { client, posts };
}

const LOCATORS = ['classId', 'appointmentId', 'visitId', 'startDateTime'] as const;
const START_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/;

const refused = (message: string, extra: Omit<Partial<RefusedResult>, 'success' | 'outcome' | 'message'> = {}): RefusedResult => ({
  success: false,
  outcome: 'refused',
  ...extra,
  message,
});

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function padToSeconds(value: string): string {
  return value.length === 16 ? `${value}:00` : value;
}

const ID_FIELDS = ['classId', 'appointmentId', 'visitId', 'classScheduleId'] as const;

function locatorError(req: CancelClientBookingRequest): string | null {
  const given = LOCATORS.filter((key) => req[key] !== undefined);
  if (given.length !== 1) {
    return `exactly one of ${LOCATORS.join(', ')} is required (got ${given.length === 0 ? 'none' : given.join(', ')})`;
  }
  return null;
}

function idFieldError(key: (typeof ID_FIELDS)[number], value: number | undefined): string | null {
  if (value !== undefined && !isPositiveInteger(value)) return `${key} must be a positive integer`;
  return null;
}

function startDateTimeError(req: CancelClientBookingRequest): string | null {
  if (req.startDateTime === undefined) return null;
  if (typeof req.startDateTime === 'string' && START_DATE_TIME.test(req.startDateTime)) return null;
  return 'startDateTime must be site-local YYYY-MM-DDTHH:MM[:SS] with no offset';
}

function classScheduleIdError(req: CancelClientBookingRequest): string | null {
  if (req.classScheduleId !== undefined && req.startDateTime === undefined) {
    return 'classScheduleId narrows a startDateTime match and needs startDateTime';
  }
  return null;
}

function requestErrors(req: CancelClientBookingRequest): string[] {
  const errors: string[] = [];
  if (typeof req.clientId !== 'string' || req.clientId.trim() === '') errors.push('clientId is required');
  const locator = locatorError(req);
  if (locator) errors.push(locator);
  for (const key of ID_FIELDS) {
    const error = idFieldError(key, req[key]);
    if (error) errors.push(error);
  }
  const flagRefusal = nonBooleanFlagRefusal({ lateCancel: req.lateCancel, sendEmail: req.sendEmail });
  for (const error of [startDateTimeError(req), classScheduleIdError(req), flagRefusal]) {
    if (error) errors.push(error);
  }
  return errors;
}

function matchesLocator(row: ClientBooking, req: CancelClientBookingRequest): boolean {
  if (req.classId !== undefined) return row.classId === req.classId;
  if (req.appointmentId !== undefined) return row.appointmentId === req.appointmentId;
  if (req.visitId !== undefined) return row.visitId === req.visitId;
  if (padToSeconds(String(row.startDateTime)) !== padToSeconds(req.startDateTime!)) return false;
  return req.classScheduleId === undefined || row.classScheduleId === req.classScheduleId;
}

function notCancellableReason(row: ClientBooking, nowMs: number, timeZone: string): string | null {
  if (row.kind === 'waitlist' || row.state === 'waitlisted') return 'is a waitlist entry, not a seat; nothing to cancel';
  if (row.kind === 'appointment') {
    const statusRefusal = appointmentRefusal(row.appointmentStatus, 'cancel');
    if (statusRefusal) return statusRefusal;
  }
  if (row.state === 'late-cancelled') return 'is already late-cancelled';
  if (row.state === 'signed-in') return 'the client is already signed in';
  const startMs = siteLocalToEpochMs(String(row.startDateTime), timeZone);
  if (Number.isNaN(startMs)) return 'start time could not be parsed';
  if (startMs <= nowMs) return 'has already started or is in the past';
  return null;
}

function describe(row: ClientBooking): string {
  return `${row.kind} visit ${row.visitId}${row.name ? ` "${row.name}"` : ''} at ${row.startDateTime}`;
}

function sameBooking(row: ClientBooking, booking: ClientBooking): boolean {
  return booking.kind === 'appointment' ? row.appointmentId === booking.appointmentId : row.visitId === booking.visitId;
}

function stillBooked(row: ClientBooking | null): boolean {
  if (!row || row.lateCancelled) return false;
  const status = parseAppointmentStatus(row.appointmentStatus);
  return status !== 'Cancelled' && status !== 'LateCancelled';
}

type WindowResolution =
  | { kind: 'window'; window: LateCancelWindow }
  | { kind: 'none'; refusal: string }
  | { kind: 'undecidable'; refusal: string };

type Decided =
  | { kind: 'decided'; decision: CancelDecision }
  | { kind: 'refused'; refusal: string; decision: CancelDecision };

function fromRuleResolution(resolved: ReturnType<typeof resolveLateCancelWindow>): WindowResolution {
  if ('window' in resolved) return { kind: 'window', window: resolved.window };
  return resolved.unmatched === true
    ? { kind: 'none', refusal: resolved.refusal }
    : { kind: 'undecidable', refusal: resolved.refusal };
}

async function bookingContext(
  booking: ClientBooking,
  clientId: string,
  client: IMindbodyClient,
  cache: SimpleCache
): Promise<LateCancelContext> {
  if (booking.kind !== 'appointment') {
    return { serviceId: booking.productId, programId: booking.programId, sessionTypeId: booking.sessionTypeId };
  }
  const lookup = await lookupAppointmentsForClient(client, cache, clientId, [booking.appointmentId!], 0);
  if (!lookup.ok) return {};
  const owned = ownedAppointmentRow(lookup.rows ?? [], booking.appointmentId!, clientId);
  if ('reason' in owned) return {};
  return { programId: positiveIdOrUndefined(owned.row?.ProgramId), sessionTypeId: positiveIdOrUndefined(owned.row?.SessionTypeId) };
}

async function windowFor(
  booking: ClientBooking,
  clientId: string,
  config: LateCancelConfig,
  client: IMindbodyClient,
  cache: SimpleCache
): Promise<WindowResolution> {
  if (config.rules.length === 0) {
    return config.defaultHours === undefined
      ? { kind: 'none', refusal: LATE_CANCEL_WINDOW_UNKNOWN }
      : { kind: 'window', window: { hours: config.defaultHours, source: LATE_CANCEL_WINDOW_ENV } };
  }
  return fromRuleResolution(resolveLateCancelWindow(await bookingContext(booking, clientId, client, cache), config));
}

interface DecisionBase {
  requested?: boolean;
  windowHours?: number;
  windowSource?: string;
  hoursUntilStart: number;
}

function decideRequestedLate(base: DecisionBase, refusal: string | null): Decided {
  const decision: CancelDecision = { ...base, mode: 'late', reason: 'lateCancel: true was requested' };
  return refusal ? { kind: 'refused', refusal, decision } : { kind: 'decided', decision };
}

function decideWithoutWindow(base: DecisionBase, rulesConfigured: boolean): Decided {
  return {
    kind: 'decided',
    decision: {
      ...base,
      mode: 'normal',
      reason: rulesConfigured
        ? `no rule in MINDBODY_LATE_CANCEL_WINDOW_RULES matches and ${LATE_CANCEL_WINDOW_ENV} is unset, so the cancellation is not treated as late`
        : 'MINDBODY_LATE_CANCEL_WINDOW_HOURS is unset, so no cancellation is treated as late',
    },
  };
}

function decideUndecidable(base: DecisionBase, refusal: string): Decided {
  return {
    kind: 'refused',
    refusal: `${refusal} (lateCancel was omitted, and neither late nor normal can be chosen safely: pass lateCancel explicitly)`,
    decision: { ...base, mode: 'normal', reason: 'the late-cancel window could not be decided' },
  };
}

function decideInsideWindow(
  base: DecisionBase,
  startMs: number,
  nowMs: number,
  window: LateCancelWindow
): Decided {
  const inside = lateCancelWindowRefusal(startMs, nowMs, window.hours, window.source) === null;
  const of = window.source === LATE_CANCEL_WINDOW_ENV ? '' : ` of ${window.source}`;
  return {
    kind: 'decided',
    decision: {
      ...base,
      mode: inside ? 'late' : 'normal',
      reason: inside
        ? `starts in ${base.hoursUntilStart}h, inside the ${window.hours}h late-cancel window${of}`
        : `starts in ${base.hoursUntilStart}h, outside the ${window.hours}h late-cancel window${of}`,
    },
  };
}

function hoursBetween(startMs: number, nowMs: number): number {
  return Math.round(((startMs - nowMs) / 3_600_000) * 100) / 100;
}

function decideRequestedNormal(startMs: number, nowMs: number): Decided {
  const base: DecisionBase = { requested: false, windowHours: undefined, windowSource: undefined, hoursUntilStart: hoursBetween(startMs, nowMs) };
  return { kind: 'decided', decision: { ...base, mode: 'normal', reason: 'lateCancel: false was requested' } };
}

function decide(
  req: CancelClientBookingRequest,
  startMs: number,
  nowMs: number,
  resolution: WindowResolution,
  rulesConfigured: boolean
): Decided {
  const window = resolution.kind === 'window' ? resolution.window : undefined;
  const base: DecisionBase = { requested: req.lateCancel, windowHours: window?.hours, windowSource: window?.source, hoursUntilStart: hoursBetween(startMs, nowMs) };
  const lateRequested = req.lateCancel === true;
  switch (resolution.kind) {
    case 'window':
      return lateRequested
        ? decideRequestedLate(base, lateCancelWindowRefusal(startMs, nowMs, resolution.window.hours, resolution.window.source))
        : decideInsideWindow(base, startMs, nowMs, resolution.window);
    case 'none':
      return lateRequested ? decideRequestedLate(base, resolution.refusal) : decideWithoutWindow(base, rulesConfigured);
    case 'undecidable':
      return lateRequested ? decideRequestedLate(base, resolution.refusal) : decideUndecidable(base, resolution.refusal);
    default: {
      const unhandled: never = resolution;
      throw new Error(`unhandled late-cancel window resolution: ${JSON.stringify(unhandled)}`);
    }
  }
}

function delegateMessage(result: any): string {
  const reasons = Array.isArray(result?.rejected)
    ? result.rejected.map((r: any) => r?.reason).filter(Boolean)
    : [];
  return [result?.message, ...reasons].filter(Boolean).join(': ');
}

function lateCancelPolicy(req: CancelClientBookingRequest): { refusal?: string; config: LateCancelConfig } {
  const loaded = lateCancelConfig();
  const config: LateCancelConfig = 'config' in loaded ? loaded.config : { rules: [] };
  if (req.lateCancel === false) return { config };
  const refusal = 'error' in loaded ? loaded.error : req.lateCancel === true ? lateCancelConfigRefusal(loaded) : null;
  return refusal ? { refusal, config } : { config };
}

interface CancellationContext {
  timeZone: string;
  startDate: string;
  endDate: string;
  bookings: ClientBooking[];
  nowMs: number;
}

async function resolveCancellationContext(
  req: CancelClientBookingRequest,
  client: IMindbodyClient,
  cache: SimpleCache
): Promise<{ context: CancellationContext } | { refusal: CancelClientBookingResult }> {
  let timeZone: string;
  try {
    timeZone = await getSiteTimeZone(client, cache);
  } catch (error: unknown) {
    return { refusal: refused(`Could not determine the site timezone; nothing was cancelled: ${errorMessage(error, 'unknown error')}`) };
  }

  const now = new Date();
  const startDate = req.startDateTime ? req.startDateTime.slice(0, 10) : siteDateString(now, timeZone);
  const endDate = req.startDateTime ? startDate : siteDateStringPlusDays(now, timeZone, DEFAULT_CLIENT_SCHEDULE_WINDOW_DAYS);

  let bookings: ClientBooking[];
  try {
    ({ bookings } = await getClientScheduleTool(req.clientId, startDate, endDate, client, cache));
  } catch (error: unknown) {
    return { refusal: refused(`Could not read the client's schedule; nothing was cancelled: ${errorMessage(error, 'unknown error')}`) };
  }
  return { context: { timeZone, startDate, endDate, bookings, nowMs: now.getTime() } };
}

function noCancellableBooking(
  matched: ClientBooking[],
  context: CancellationContext,
  clientId: string
): CancelClientBookingResult {
  if (matched.length === 0) {
    return refused(`No booking for client ${clientId} matches the locator between ${context.startDate} and ${context.endDate}; nothing was cancelled.`);
  }
  const reasons = matched.map((row) => `${describe(row)} ${notCancellableReason(row, context.nowMs, context.timeZone)}`);
  return refused(`No cancellable booking matches; nothing was cancelled: ${reasons.join('; ')}.`, { candidates: matched });
}

function ambiguousBooking(cancellable: ClientBooking[]): CancelClientBookingResult {
  return refused(
    `${cancellable.length} bookings match; nothing was cancelled. Narrow the request with classId, appointmentId or visitId.`,
    { candidates: cancellable }
  );
}

async function selectCancellationTarget(
  req: CancelClientBookingRequest,
  context: CancellationContext,
  lateConfig: LateCancelConfig,
  client: IMindbodyClient,
  cache: SimpleCache
): Promise<{ booking: ClientBooking; decision: CancelDecision } | { refusal: CancelClientBookingResult }> {
  const matched = context.bookings.filter((row) => matchesLocator(row, req));
  const cancellable = matched.filter((row) => notCancellableReason(row, context.nowMs, context.timeZone) === null);
  if (cancellable.length === 0) return { refusal: noCancellableBooking(matched, context, req.clientId) };
  if (cancellable.length > 1) return { refusal: ambiguousBooking(cancellable) };

  const booking = cancellable[0];
  const startMs = siteLocalToEpochMs(String(booking.startDateTime), context.timeZone);
  const decided = req.lateCancel === false
    ? decideRequestedNormal(startMs, context.nowMs)
    : decide(req, startMs, context.nowMs, await windowFor(booking, req.clientId, lateConfig, client, cache), lateConfig.rules.length > 0);
  const { decision } = decided;
  if (decided.kind === 'refused') {
    return { refusal: refused(`${decided.refusal}. Nothing was cancelled.`, { mode: decision.mode, booking, decision }) };
  }
  return { booking, decision };
}

async function observeBefore(
  booking: ClientBooking,
  clientId: string,
  observe: boolean,
  client: IMindbodyClient,
  cache: SimpleCache
) {
  const serviceRef = observe ? await resolvePayingService(booking, clientId, client, cache) : undefined;
  const before = serviceRef ? await readSnapshot(clientId, serviceRef.serviceId, client, cache) : undefined;
  return { serviceRef, before };
}

async function sendCancellation(
  booking: ClientBooking,
  req: CancelClientBookingRequest,
  late: boolean,
  sendEmail: boolean,
  recorder: IMindbodyClient,
  cache: SimpleCache
): Promise<{ tool: CancelDelegate; toolResult: any }> {
  if (booking.kind === 'appointment') {
    return {
      tool: 'cancelAppointments',
      toolResult: await cancelAppointmentsTool(req.clientId, [booking.appointmentId!], late, sendEmail, undefined, recorder, cache),
    };
  }
  if (booking.kind === 'enrollment') {
    return {
      tool: 'cancelEnrollmentVisits',
      toolResult: await cancelEnrollmentVisitsTool(req.clientId, [booking.visitId], late, sendEmail, recorder, cache),
    };
  }
  return {
    tool: 'removeClientFromClass',
    toolResult: await removeClientFromClassTool(req.clientId, booking.classId!, late, recorder, cache, sendEmail),
  };
}

async function readAfter(
  before: Awaited<ReturnType<typeof readSnapshot>> | undefined,
  post: PostRecord | undefined,
  serviceRef: ServiceRef | undefined,
  clientId: string,
  client: IMindbodyClient,
  cache: SimpleCache
): Promise<Awaited<ReturnType<typeof readSnapshot>> | undefined> {
  if (!before || !post || before.error) return undefined;
  return readSnapshot(clientId, serviceRef.serviceId, client, cache);
}

async function executeCancellation(
  booking: ClientBooking,
  decision: CancelDecision,
  req: CancelClientBookingRequest,
  client: IMindbodyClient,
  cache: SimpleCache
) {
  const late = decision.mode === 'late';
  const sendEmail = req.sendEmail ?? false;
  const observed = await observeBefore(booking, req.clientId, req.observeBalance === true, client, cache);
  const recorder = recordingClient(client);
  const { tool, toolResult } = await sendCancellation(booking, req, late, sendEmail, recorder.client, cache);
  const post = recorder.posts.at(-1);
  const receipt: CancelReceipt = {
    tool,
    endpoint: post?.endpoint,
    request: post?.body,
    response: post?.response,
    error: post?.error,
    sentAt: post?.sentAt,
    toolResult,
  };
  const after = await readAfter(observed.before, post, observed.serviceRef, req.clientId, client, cache);
  const impact = observed.before ? buildImpact(observed.serviceRef, observed.before, after) : undefined;
  return { mode: decision.mode, booking, decision, receipt, impact, post, late };
}

type ReconcileOutcome =
  | { failed: false; reconcile: CancelReconcile }
  | { failed: true; reconcile: FailedCancelReconcile };

async function reconcileBooking(
  req: CancelClientBookingRequest,
  context: CancellationContext,
  booking: ClientBooking,
  client: IMindbodyClient,
  cache: SimpleCache
): Promise<ReconcileOutcome> {
  const readAt = new Date().toISOString();
  try {
    const { bookings: after } = await getClientScheduleTool(req.clientId, context.startDate, context.endDate, client, cache);
    return { reconcile: { readAt, booking: after.find((row) => sameBooking(row, booking)) ?? null }, failed: false };
  } catch (error: unknown) {
    return { reconcile: { readAt, booking: null, error: errorMessage(error, 'unknown error') }, failed: true };
  }
}

async function reportCancellation(
  execution: Awaited<ReturnType<typeof executeCancellation>>,
  req: CancelClientBookingRequest,
  context: CancellationContext,
  client: IMindbodyClient,
  cache: SimpleCache
): Promise<CancelClientBookingResult> {
  const { mode, booking, decision, receipt, impact, post, late } = execution;
  const common = { mode, booking, decision, receipt, ...(impact ? { impact } : {}) };
  const what = `${late ? 'late' : 'normal'} cancel of ${describe(booking)} via ${receipt.tool}`;

  if (!post) {
    return refused(`${receipt.tool} refused the ${what}: ${delegateMessage(receipt.toolResult)}`, common);
  }
  if (post.error === undefined) {
    return { success: true, outcome: 'cancelled', ...common, message: `Done: ${what}.` };
  }

  const outcome = await reconcileBooking(req, context, booking, client, cache);
  if (outcome.failed) {
    return {
      success: false,
      outcome: 'unknown',
      ...common,
      reconcile: outcome.reconcile,
      message: `The ${what} failed (${post.error}) and the schedule re-read failed too (${outcome.reconcile.error}); check the booking in Mindbody before retrying.`,
    };
  }
  if (stillBooked(outcome.reconcile.booking)) {
    return {
      success: false,
      outcome: 'still-booked',
      ...common,
      reconcile: outcome.reconcile,
      message: `The ${what} failed (${post.error}); the schedule re-read still shows the booking, so it was not cancelled.`,
    };
  }
  return {
    success: true,
    outcome: 'cancelled',
    ...common,
    reconcile: outcome.reconcile,
    message: `The ${what} reported a failure (${post.error}), but the schedule re-read no longer shows the booking as booked: it was cancelled.`,
  };
}

export async function cancelClientBookingTool(
  req: CancelClientBookingRequest,
  client: IMindbodyClient = mindbodyClient,
  cache: SimpleCache = classCache
): Promise<CancelClientBookingResult> {
  const errors = requestErrors(req);
  if (errors.length > 0) return refused(`Request rejected; nothing was cancelled: ${errors.join('; ')}.`);

  const policy = lateCancelPolicy(req);
  if (policy.refusal) return refused(`${policy.refusal}. Nothing was cancelled.`);

  const resolved = await resolveCancellationContext(req, client, cache);
  if ('refusal' in resolved) return resolved.refusal;

  const target = await selectCancellationTarget(req, resolved.context, policy.config, client, cache);
  if ('refusal' in target) return target.refusal;

  const execution = await executeCancellation(target.booking, target.decision, req, client, cache);
  return reportCancellation(execution, req, resolved.context, client, cache);
}
