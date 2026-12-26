import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { epochMsToSiteLocal, siteDateStringPlusDays } from '../../src/utils/siteTime.js';

export const API_PREFIX = '/public/v6';

export interface StubRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  queryAll: Record<string, string[]>;
  headers: Record<string, string>;
  body: unknown;
  host: string | undefined;
}

export interface StubResponse {
  status?: number;
  body?: unknown;
  rawBody?: string;
  contentType?: string;
}

type RouteHandler = (request: StubRequest) => StubResponse;

type UntypedFixture = Record<string, any>;

export const STUB_DEFAULT_LIMIT = 100;

export interface StubPaginationResponse {
  RequestedLimit: number;
  RequestedOffset: number;
  PageSize: number;
  TotalResults: number;
}

export function paginate<T>(
  items: readonly T[],
  query: Record<string, string>,
  maxPageSize: number = Infinity
): { page: T[]; PaginationResponse: StubPaginationResponse } {
  const limit = query.Limit === undefined ? STUB_DEFAULT_LIMIT : Number(query.Limit);
  const offset = query.Offset === undefined ? 0 : Number(query.Offset);
  const page = items.slice(offset, offset + Math.min(limit, maxPageSize));
  return {
    page,
    PaginationResponse: {
      RequestedLimit: limit,
      RequestedOffset: offset,
      PageSize: page.length,
      TotalResults: items.length,
    },
  };
}

function listResponse<T>(
  key: string,
  items: readonly T[],
  query: Record<string, string>,
  maxPageSize?: number
): StubResponse {
  const { page, PaginationResponse } = paginate(items, query, maxPageSize);
  return { status: 200, body: { [key]: page, PaginationResponse } };
}

export const STUB_PAGE_CAPS = {
  classes: 3,
  staff: 1,
  contactLogs: 2,
} as const;

export type TokenResponder = (attempt: number) => StubResponse;

interface Route {
  method: string;
  path: string;
  handler: RouteHandler;
}

export const STUB_FIXTURES = {
  apiKey: 'e2e-fake-api-key',
  siteId: '-99',
  sourceName: 'e2e-fake-source-name',
  sourcePassword: 'e2e-fake-source-password',
  accessToken: 'e2e-stub-access-token',
  accessTokenExpiry: '2099-01-01T00:00:00.000Z',

  siteTimeZone: 'America/Los_Angeles',
  site: {
    Id: -99,
    Name: 'E2E Stub Studio',
    Description: 'Stub site for end-to-end tests',
    LogoUrl: 'https://example.invalid/logo.png',
    PageColor1: '#000000',
    PageColor2: '#111111',
    PageColor3: '#222222',
    PageColor4: '#333333',
    AcceptsVisa: true,
    AcceptsMasterCard: true,
    AcceptsDiscover: false,
    AcceptsAmericanExpress: true,
    ContactEmail: 'studio@example.invalid',
    TaxInclusivePrices: false,
    CurrencyIsoCode: 'USD',
    CountryCode: 'US',
    TimeZone: 'America/Los_Angeles',
  },

  clientId: 'c-1001',
  clientUniqueId: 1001001,
  client: {
    Id: 'c-1001',
    FirstName: 'Grace',
    LastName: 'Hopper',
    Email: 'grace@example.invalid',
    MobilePhone: '555-0111',
    HomePhone: '555-0112',
    BirthDate: '1985-12-09',
    AddressLine1: '42 Compiler Way',
    City: 'Arlington',
    State: 'VA',
    PostalCode: '22201',
    Country: 'US',
    IsProspect: false,
    SendAccountEmails: true,
    LiabilityRelease: true,
    Liability: { AgreementDate: '2024-01-15', IsReleased: true, ReleasedBy: 42 },
    EmergencyContactInfoName: 'Alan Turing',
    EmergencyContactInfoPhone: '555-0199',
    EmergencyContactInfoRelationship: 'Spouse',
    CreationDate: '2024-01-15T10:00:00',
    Status: 'Active',
    MembershipIcon: 4,
  },
  prospectId: 'c-1002',
  prospect: {
    Id: 'c-1002',
    FirstName: 'Alan',
    LastName: 'Turing',
    Email: 'alan@example.invalid',
    MobilePhone: '555-0121',
    HomePhone: '555-0121',
    BirthDate: '1912-06-23',
    AddressLine1: '1 Wilmslow Road',
    City: 'Manchester',
    State: 'ENG',
    PostalCode: 'M13 9PL',
    Country: 'GB',
    IsProspect: true,
    SendAccountEmails: false,
    CreationDate: '2026-02-28T08:30:00',
    Status: 'Lead',
    MembershipIcon: 0,
  },

  visitAttended: {
    Id: 7001,
    ClassId: 101,
    Name: 'Vinyasa Flow',
    StartDateTime: '2026-03-02T09:00:00',
    EndDateTime: '2026-03-02T10:00:00',
    LocationId: 1,
    StaffId: 42,
    SignedIn: true,
    WebSignup: false,
    LateCancelled: false,
    ServiceId: 5,
    ServiceName: 'Drop-in',
  },
  visitLateCancelled: {
    Id: 7002,
    ClassId: 102,
    Name: 'Power Reformer',
    StartDateTime: '2026-03-03T18:00:00',
    EndDateTime: '2026-03-03T19:00:00',
    LocationId: 2,
    StaffId: 42,
    SignedIn: false,
    WebSignup: true,
    LateCancelled: true,
    ServiceId: 6,
    ServiceName: 'Reformer',
  },

  accountBalances: {
    Clients: [
      {
        Id: 'c-1001',
        AccountBalance: -42.5,
        ClientCreditCard: { CardId: 'cc-1', CardType: 'Visa', LastFour: '4242' },
      },
    ],
  },

  clientCompleteInfo: {
    Client: { Id: 'c-1001', FirstName: 'E2E', LastName: 'Client', AccountBalance: -42.5 },
    ClientServices: [
      {
        Id: 7101,
        ProductId: 55,
        Name: '10 Class Pack',
        Count: 10,
        Remaining: 6,
        Current: true,
        ActiveDate: '2026-02-01T00:00:00',
        ExpirationDate: '2026-08-01T00:00:00',
        PaymentDate: '2026-02-01T00:00:00',
        Program: { Id: 3, Name: 'Yoga', ScheduleType: 'Class' },
        SiteId: -99,
        ActivationType: 'OnFirstVisit',
        CannotPayForClassesBeforeActivation: false,
      },
      {
        Id: 7102,
        ProductId: 55,
        Name: 'Depleted Pack',
        Count: 10,
        Remaining: 0,
        Current: false,
        ActiveDate: '2026-02-01T00:00:00',
        ExpirationDate: '2026-08-01T00:00:00',
        PaymentDate: '2026-02-01T00:00:00',
        Program: { Id: 3, Name: 'Yoga', ScheduleType: 'Class' },
        SiteId: -99,
        ActivationType: 'OnFirstVisit',
        CannotPayForClassesBeforeActivation: false,
      },
      {
        Id: 7103,
        ProductId: 56,
        Name: 'Expired Pack',
        Count: 5,
        Remaining: 5,
        Current: false,
        ActiveDate: '2025-11-01T00:00:00',
        ExpirationDate: '2026-01-01T00:00:00',
        PaymentDate: '2025-11-01T00:00:00',
        Program: { Id: 3, Name: 'Yoga', ScheduleType: 'Class' },
        SiteId: -99,
        ActivationType: 'OnFirstVisit',
        CannotPayForClassesBeforeActivation: false,
      },
    ],
    ClientContracts: [],
    ClientArrivals: [{ ArrivalProgramID: 21, ArrivalProgramName: 'Front Desk', CanAccess: true, LocationsIDs: [1] }],
  },

  sessionType: {
    Id: 9,
    Name: 'Personal Training',
    DefaultTimeLength: 60,
    StaffTimeLength: 60,
    ResourceRequired: false,
    NumDeducted: 1,
    ProgramId: 3,
    Category: 'Appointment',
    CategoryId: 11,
    Subcategory: 'One to One',
    SubcategoryId: 12,
    Type: 'Appointment',
  },

  service: {
    Id: 501,
    Name: '10 Class Pack',
    Price: 220,
    OnlinePrice: 199,
    TaxIncluded: 25,
    TaxRate: 0.07,
    ProgramId: 3,
    Count: 10,
    ExpirationUnit: 'Months',
    ExpirationLength: 6,
    MembershipId: 77,
    Priority: 'High',
  },

  package: {
    Id: 601,
    Name: 'Unlimited Month',
    DiscountPercentage: 0,
    SellOnline: true,
    Services: [
      { Id: 501, Name: '10 Class Pack', Count: 10, Price: 149, OnlinePrice: 149, TaxIncluded: true },
    ],
    Products: [{ Id: 701, Name: 'Cork Yoga Mat', Count: 1 }],
  },

  product: {
    Id: 701,
    Name: 'Cork Yoga Mat',
    Price: 60,
    OnlinePrice: 55,
    ShortDescription: 'Natural cork, three-ply',
    LongDescription: 'A three-ply natural cork mat, 4mm thick.',
    CategoryId: 32,
    SubCategoryId: 33,
    Color: { Name: 'Natural' },
    Size: { Name: 'Standard' },
    TaxIncluded: 0,
    TaxRate: 0.07,
  },

  contract: {
    Id: 801,
    Name: 'Gold Unlimited',
    Description: 'Gold tier membership',
    AssignsMembershipId: 77,
    AssignsMembershipName: 'Gold Membership',
    SoldOnline: true,
    AgreementTerms: 'Cancel with 30 days notice',
    AutopaySchedule: {
      FrequencyType: 'Monthly',
      FrequencyValue: 1,
      FrequencyTimeUnit: 'Month',
    },
    FirstPaymentAmountTotal: 149,
    RecurringPaymentAmountTotal: 149,
    TotalContractAmountTotal: 1788,
    IntroOffer: 'NewAndReturningConsumer',
  },

  customPaymentMethods: [
    { Id: 13, Name: 'AMEX (AirWallex)' },
    { Id: 14, Name: 'Octopus' },
  ],

  shoppingCart: {
    ShoppingCart: {
      Id: 'cart-1',
      SubTotal: 280,
      TaxTotal: 0,
      DiscountTotal: 20,
      GrandTotal: 260,
      CartItems: [
        {
          Id: 'ci-1',
          Quantity: 1,
          DiscountAmount: 20,
          VisitIds: [],
          AppointmentIds: [],
          Appointments: [],
          Item: {
            Id: 501,
            Name: '10 Class Pack',
            Price: 220,
            OnlinePrice: 199,
            TaxRate: 0,
            TaxIncluded: true,
            Count: 10,
          },
        },
        {
          Id: 'ci-2',
          Quantity: 1,
          DiscountAmount: 0,
          VisitIds: [],
          AppointmentIds: [],
          Appointments: [],
          Item: {
            Id: 701,
            Name: 'Cork Yoga Mat',
            Price: 60,
            OnlinePrice: 55,
            TaxRate: 0,
            TaxIncluded: false,
            Count: 1,
          },
        },
      ],
    },
    Appointments: [
      {
        Id: 8002,
        Status: 'Booked',
        StartDateTime: '2026-03-05T10:00:00',
        EndDateTime: '2026-03-05T11:00:00',
        Notes: 'Booked via cart',
      },
    ],
  },

  clientContract: {
    ClientId: 'c-1001',
    UniqueClientId: 'u-c-1001',
    LocationId: 1,
    ContractId: 801,
    ClientContractId: 902,
    PaymentProcessingFailures: [],
    Totals: { SubTotal: 149, Discount: 0, Tax: 0, Total: 149, TransactionFee: 0 },
  },

  staffAppointment: {
    Id: 8001,
    StaffId: 42,
    Staff: { Id: 42, Name: 'Ada Lovelace', FirstName: 'Ada', LastName: 'Lovelace', DisplayName: 'Ada Lovelace' },
    SessionTypeId: 9,
    LocationId: 1,
    StartDateTime: '2026-03-05T10:00:00',
    EndDateTime: '2026-03-05T11:00:00',
    ClientId: 'c-1001',
    Notes: 'Bring a mat',
    StaffRequested: true,
    ProviderId: 'prov-1',
    Duration: 60,
    Status: 'Confirmed',
    FirstAppointment: false,
  },

  addedAppointment: {
    Appointment: {
      Id: 8003,
      Status: 'Booked',
      StartDateTime: '2026-03-06T09:00:00',
      EndDateTime: '2026-03-06T10:00:00',
      Duration: 60,
      Staff: { Id: 42, Name: 'Ada Lovelace', FirstName: 'Ada', LastName: 'Lovelace' },
      SessionTypeId: 9,
      LocationId: 1,
    },
    Message: 'Appointment created for Grace',
  },

  updatedAppointment: {
    Appointment: {
      Id: 8003,
      Status: 'Changed',
      StartDateTime: '2026-03-07T14:00:00',
      EndDateTime: '2026-03-07T15:00:00',
      Staff: { Id: 42, Name: 'Ada Lovelace' },
    },
  },

  activeSessionTimes: {
    ActiveSessionTimes: ['06:00:00', '06:30:00', '07:00:00', '07:30:00'],
    SessionTypeActiveSessionTimes: [
      { SessionTypeId: 23, ActiveSessionTimes: ['06:00:00', '06:30:00', '07:00:00'] },
      { SessionTypeId: 9, ActiveSessionTimes: ['07:00:00', '07:30:00'] },
    ],
  },
  bookableItem: {
    Id: 3001,
    Staff: { Id: 42, Name: 'Ada Lovelace' },
    SessionType: { Id: 9, Name: 'Personal Training' },
    Programs: [],
    StartDateTime: '2026-03-08T09:00:00',
    EndDateTime: '2026-03-08T10:00:00',
    BookableEndDateTime: '2026-03-08T09:55:00',
    Location: { Id: 1, Name: 'E2E Main Studio' },
    PrepTime: 0,
    FinishTime: 0,
    IsMasked: false,
    ShowPublic: true,
    ResourceAvailabilities: [],
  },

  staff: [
    { Id: 43, Name: 'Charles Babbage', FirstName: 'Charles', LastName: 'Babbage', Email: 'charles@example.invalid' },
    { Id: 42, Name: 'Ada Lovelace', FirstName: 'Ada', LastName: 'Lovelace', Email: 'ada@example.invalid' },
  ],
  classDescriptions: [
    { Id: 10, Name: 'Vinyasa Flow', Description: 'A dynamic class', ImageURL: 'https://example.invalid/v.png', Prereq: 'None', Level: { Name: 'All Levels' } },
    { Id: 11, Name: 'Power Reformer', Description: 'Reformer strength', Prereq: 'Intro to Reformer', Level: { Name: 'Intermediate' } },
  ],
  waitlistEntry: {
    Id: 5501,
    ClassId: 101,
    ClassDate: '2026-03-09T00:00:00',
    RequestDateTime: '2026-03-01T08:00:00',
    EnrollmentDateForward: '2026-03-02T00:00:00',
    Web: true,
    VisitRefNo: 0,
    Client: { Id: 'c-1001', FirstName: 'Grace', LastName: 'Hopper' },
    ClassSchedule: { Id: 301, ClassDescription: { Id: 10, Name: 'Vinyasa Flow' } },
  },
  classSchedule: {
    Id: 301,
    ClassDescription: { Id: 10, Name: 'Vinyasa Flow' },
    Staff: { Id: 42, Name: 'Ada Lovelace', FirstName: 'Ada', LastName: 'Lovelace' },
    Location: { Id: 1, Name: 'E2E Main Studio' },
    DaySunday: false,
    DayMonday: true,
    DayTuesday: false,
    DayWednesday: false,
    DayThursday: false,
    DayFriday: false,
    DaySaturday: false,
    IsAvailable: true,
    StartTime: '09:00:00',
    EndTime: '10:00:00',
    StartDate: '2026-01-05',
    EndDate: '2026-12-28',
  },

  clientMembership: {
    Id: 6601,
    MembershipId: 77,
    Name: 'Gold Membership',
    Remaining: 8,
    Count: 10,
    Current: true,
    ActiveDate: '2026-03-01T00:00:00',
    ExpirationDate: '2026-09-01T00:00:00',
    PaymentDate: '2026-03-01T00:00:00',
    SiteId: -99,
    Action: 'None',
  },
  clientSchedule: [
    { Id: 7101, ClassId: 201, Name: 'Teacher Training Module 1', StaffId: 42, LocationId: 1, StartDateTime: '2026-03-10T18:00:00', EndDateTime: '2026-03-10T20:00:00', SignedIn: true, LateCancelled: false, Missed: false },
    { Id: 7102, AppointmentId: 8001, Name: 'Personal Training', StaffId: 42, LocationId: 1, StartDateTime: '2026-03-11T10:00:00', EndDateTime: '2026-03-11T11:00:00', SignedIn: false, LateCancelled: false, Missed: false },
    { Id: 7103, ClassId: 202, Name: 'Teacher Training Module 2', StaffId: 42, LocationId: 2, StartDateTime: '2026-03-17T18:00:00', EndDateTime: '2026-03-17T20:00:00', SignedIn: false, LateCancelled: false, Missed: false, WaitlistInfo: { WaitlistId: 5502, WaitlistOrderNumber: 1 } },
  ],

  location: {
    Id: 1,
    Name: 'E2E Main Studio',
    Description: 'The main room',
    HasClasses: true,
    Address: '1 Loopback Lane',
    City: 'Localhost',
    StateProvCode: 'CA',
    PostalCode: '90000',
    Phone: '555-0100',
    AdditionalImageURLs: ['https://example.invalid/studio.jpg'],
    Amenities: [{ Id: 1, Name: 'Showers' }],
  },
  location2: {
    Id: 2,
    Name: 'E2E Annex',
    Description: 'The annex room',
    HasClasses: true,
    Address: '2 Loopback Lane',
    City: 'Localhost',
    StateProvCode: 'CA',
    PostalCode: '90000',
    Phone: '555-0101',
  },
  program: { Id: 3, Name: 'Yoga', ScheduleType: 'Class', CancelOffset: 12, ContentFormats: ['InPerson'] },
} as const;

export const STUB_CLASSES: ReadonlyArray<UntypedFixture> = Array.from({ length: 7 }, (_, i) => {
  const day = `2026-03-${String(9 + i).padStart(2, '0')}`;
  const staff = i === 3 ? STUB_FIXTURES.staff[0] : STUB_FIXTURES.staff[1];
  return {
    Id: 101 + i,
    ClassDescription: { Id: 10, Name: 'Vinyasa Flow', Description: 'A dynamic class' },
    Staff: { Id: staff.Id, Name: staff.Name, FirstName: staff.FirstName, LastName: staff.LastName },
    Location: { Id: 1, Name: 'E2E Main Studio' },
    StartDateTime: `${day}T09:00:00`,
    EndDateTime: `${day}T10:00:00`,
    MaxCapacity: 20,
    TotalBooked: 5 + i,
    IsWaitlistAvailable: true,
    IsCanceled: false,
    Substitute: false,
  };
});

function lateCancelClassAt(id: number, hoursFromNow: number): UntypedFixture {
  const startMs = Date.now() + hoursFromNow * 3_600_000;
  const staff = STUB_FIXTURES.staff[1];
  return {
    Id: id,
    ClassDescription: { Id: 10, Name: 'Vinyasa Flow', Description: 'A dynamic class' },
    Staff: { Id: staff.Id, Name: staff.Name, FirstName: staff.FirstName, LastName: staff.LastName },
    Location: { Id: 1, Name: 'E2E Main Studio' },
    StartDateTime: epochMsToSiteLocal(startMs, STUB_FIXTURES.siteTimeZone),
    EndDateTime: epochMsToSiteLocal(startMs + 3_600_000, STUB_FIXTURES.siteTimeZone),
    MaxCapacity: 20,
    TotalBooked: 5,
    IsWaitlistAvailable: true,
    IsCanceled: false,
    Substitute: false,
  };
}

const LATE_CANCEL_CLASSES = [lateCancelClassAt(1101, 2), lateCancelClassAt(1102, 48)];

export const LATE_CANCEL_FIXTURES = {
  insideWindowClassId: 1101,
  outsideWindowClassId: 1102,
  classes: LATE_CANCEL_CLASSES,
  visits: [
    {
      Id: 110201,
      ClassId: 1102,
      ClientId: STUB_FIXTURES.clientId,
      Name: 'Vinyasa Flow',
      StaffId: LATE_CANCEL_CLASSES[1].Staff.Id,
      LocationId: 1,
      StartDateTime: LATE_CANCEL_CLASSES[1].StartDateTime,
      EndDateTime: LATE_CANCEL_CLASSES[1].EndDateTime,
      SignedIn: false,
      LateCancelled: false,
      Missed: false,
      AppointmentId: 0,
      WaitlistInfo: { WaitlistId: null, WaitlistOrderNumber: null },
    },
    {
      Id: 110101,
      ClassId: 1101,
      ClientId: STUB_FIXTURES.clientId,
      Name: 'Vinyasa Flow',
      StaffId: LATE_CANCEL_CLASSES[0].Staff.Id,
      LocationId: 1,
      StartDateTime: LATE_CANCEL_CLASSES[0].StartDateTime,
      EndDateTime: LATE_CANCEL_CLASSES[0].EndDateTime,
      SignedIn: false,
      LateCancelled: false,
      Missed: false,
      AppointmentId: 0,
      WaitlistInfo: { WaitlistId: null, WaitlistOrderNumber: null },
    },
  ] as ReadonlyArray<UntypedFixture>,
} as const;

function appointmentAt(
  id: number,
  clientId: string,
  status: string,
  days: number
): Record<string, unknown> {
  const day = siteDateStringPlusDays(new Date(), STUB_FIXTURES.siteTimeZone, days);
  return {
    Id: id,
    Status: status,
    StaffId: 42,
    Staff: { Id: 42, Name: 'Ada Lovelace' },
    SessionTypeId: 9,
    SessionType: { Id: 9, Name: 'Personal Training' },
    LocationId: 1,
    Location: { Id: 1, Name: 'E2E Main Studio' },
    StartDateTime: `${day}T10:00:00`,
    EndDateTime: `${day}T11:00:00`,
    ClientId: clientId,
    Duration: 60,
    StaffRequested: false,
    FirstAppointment: false,
  };
}

export const CANCELLATION_FIXTURES = {
  clientId: 'C-100',
  otherClientId: 'C-200',
  futureBookedA: 9001,
  futureBookedB: 9002,
  futureConfirmed: 9003,
  futureBookedC: 9004,
  past: 9005,
  futureCancelled: 9006,
  otherClientFutureBooked: 9101,
  appointments: [
    appointmentAt(9001, 'C-100', 'Booked', 3),
    appointmentAt(9002, 'C-100', 'Booked', 4),
    appointmentAt(9003, 'C-100', 'Confirmed', 5),
    appointmentAt(9004, 'C-100', 'Booked', 6),
    appointmentAt(9005, 'C-100', 'Booked', -3),
    appointmentAt(9006, 'C-100', 'Cancelled', 7),
    appointmentAt(9101, 'C-200', 'Booked', 3),
  ] as ReadonlyArray<Record<string, unknown>>,
} as const;

const FLAT_UPDATE_CLIENT_BODY_ERROR_D6 = { Code: 'MissingRequiredFields', Message: 'Client' };

const CROSS_REGIONAL_REFUSAL_OBSERVED_MESSAGE_D6 = 'The current site does not belong to a region';
const CROSS_REGIONAL_REFUSAL_CODE_STUB_CHOICE_NOT_OBSERVED = 'InvalidParameter';
const CROSS_REGIONAL_UPDATE_REFUSAL_D6 = {
  Code: CROSS_REGIONAL_REFUSAL_CODE_STUB_CHOICE_NOT_OBSERVED,
  Message: CROSS_REGIONAL_REFUSAL_OBSERVED_MESSAGE_D6,
};

const CLIENT_COMPLETE_INFO_FROZEN_TODAY = '2026-03-15';
const CLIENT_COMPLETE_INFO_REQUIRED_DATA_VALUES_F3 = ['Services', 'Contracts', 'Memberships', 'ArrivalPrograms'];
const REQUIRED_CLIENT_DATA_KEY_SPELLINGS_F3 = [
  'RequiredClientData[]',
  'RequiredClientData',
  'requiredClientData[]',
  'requiredClientData',
];

const EXECUTE_TO_RESULTING_STATUS: Record<string, string> = {
  cancel: 'Cancelled',
  latecancel: 'LateCancelled',
  arrive: 'Arrived',
  unarrive: 'Booked',
  confirm: 'Confirmed',
  unconfirm: 'Booked',
  complete: 'Completed',
};

function allStubAppointments(): ReadonlyArray<Record<string, unknown>> {
  return [STUB_FIXTURES.staffAppointment, ...CANCELLATION_FIXTURES.appointments];
}

const ENROLLMENT_PROGRAM = { Id: 10, Name: 'Boot Camp', ScheduleType: 'Enrollment', CancelOffset: 0, ContentFormats: ['InPerson'] };

function enrollmentSessionAt(classId: number, classScheduleId: number, days: number): UntypedFixture {
  const day = siteDateStringPlusDays(new Date(), STUB_FIXTURES.siteTimeZone, days);
  return {
    Id: classId,
    ClassScheduleId: classScheduleId,
    ClassDescription: { Id: 307, Name: 'Six Week Boot Camp', Description: 'Six weeks of training', Program: ENROLLMENT_PROGRAM, SessionType: { Id: 208, Name: 'Bootcamp', Type: 'All' } },
    Staff: { Id: 42, Name: 'Ada Lovelace', FirstName: 'Ada', LastName: 'Lovelace' },
    Location: { Id: 1, Name: 'E2E Main Studio' },
    StartDateTime: `${day}T18:00:00`,
    EndDateTime: `${day}T19:30:00`,
    MaxCapacity: 13,
    WebCapacity: 13,
    TotalBooked: 4,
    SemesterId: null,
    IsCanceled: false,
    IsAvailable: true,
    IsWaitlistAvailable: true,
    IsEnrolled: null,
  };
}

function enrollmentVisit(
  visitId: number,
  session: UntypedFixture,
  clientId: string,
  overrides: Record<string, unknown> = {}
): UntypedFixture {
  return {
    Id: visitId,
    ClassId: session.Id,
    ClientId: clientId,
    Name: session.ClassDescription.Name,
    StaffId: session.Staff.Id,
    LocationId: session.Location.Id,
    StartDateTime: session.StartDateTime,
    EndDateTime: session.EndDateTime,
    SignedIn: false,
    LateCancelled: false,
    Missed: false,
    MakeUp: false,
    WebSignup: false,
    AppointmentId: 0,
    VisitType: 208,
    TypeGroup: 10,
    TypeTaken: 'Unpaid Boot Camp',
    Action: 'None',
    WaitlistInfo: { WaitlistId: null, WaitlistOrderNumber: null },
    ...overrides,
  };
}

const ENROLLMENT_SESSIONS = [
  enrollmentSessionAt(25201, 2256, -7),
  enrollmentSessionAt(25202, 2256, 3),
  enrollmentSessionAt(25203, 2256, 10),
  enrollmentSessionAt(25204, 2256, 17),
  enrollmentSessionAt(25205, 2256, 24),
] as const;

export const ENROLLMENT_FIXTURES = {
  clientId: STUB_FIXTURES.clientId,
  classScheduleId: 2256,
  pastVisit: 100001,
  futureVisitA: 100002,
  futureVisitB: 100003,
  futureVisitC: 100004,
  waitlistedVisit: 100005,
  lateCancelledVisit: 100006,
  dropInVisit: 100007,
  sessions: ENROLLMENT_SESSIONS as ReadonlyArray<UntypedFixture>,
  schedule: {
    Id: 2256,
    Classes: null,
    Clients: null,
    Course: null,
    SemesterId: null,
    IsAvailable: true,
    ClassDescription: ENROLLMENT_SESSIONS[1].ClassDescription,
    DaySunday: false, DayMonday: false, DayTuesday: true, DayWednesday: false, DayThursday: false, DayFriday: false, DaySaturday: false,
    AllowOpenEnrollment: true,
    AllowDateForwardEnrollment: true,
    StartTime: '1899-12-30T18:00:00',
    EndTime: '1899-12-30T19:30:00',
    StartDate: `${ENROLLMENT_SESSIONS[0].StartDateTime.slice(0, 10)}T00:00:00`,
    EndDate: `${ENROLLMENT_SESSIONS[4].StartDateTime.slice(0, 10)}T00:00:00`,
    Staff: ENROLLMENT_SESSIONS[1].Staff,
    Location: ENROLLMENT_SESSIONS[1].Location,
    FrequencyType: null,
    FrequencyInterval: null,
  } as UntypedFixture,
  visits: [
    enrollmentVisit(100001, ENROLLMENT_SESSIONS[0], STUB_FIXTURES.clientId, { SignedIn: true }),
    enrollmentVisit(100002, ENROLLMENT_SESSIONS[1], STUB_FIXTURES.clientId),
    enrollmentVisit(100003, ENROLLMENT_SESSIONS[2], STUB_FIXTURES.clientId),
    enrollmentVisit(100004, ENROLLMENT_SESSIONS[3], STUB_FIXTURES.clientId),
    enrollmentVisit(100005, ENROLLMENT_SESSIONS[4], STUB_FIXTURES.clientId, { WaitlistInfo: { WaitlistId: 5601, WaitlistOrderNumber: 2 } }),
    enrollmentVisit(100006, ENROLLMENT_SESSIONS[3], STUB_FIXTURES.clientId, { LateCancelled: true }),
    { ...enrollmentVisit(100007, ENROLLMENT_SESSIONS[2], STUB_FIXTURES.clientId), ClassId: 101, Name: 'Vinyasa Flow' },
  ] as ReadonlyArray<UntypedFixture>,
} as const;

const CONTACT_LOG_STAFF = {
  42: { Id: 42, Name: 'Ada Lovelace', FirstName: 'Ada', LastName: 'Lovelace', DisplayName: 'Ada Lovelace' },
  43: { Id: 43, Name: 'Charles Babbage', FirstName: 'Charles', LastName: 'Babbage', DisplayName: 'Charles Babbage' },
} as const;

function contactLogFixture(
  id: number,
  clientId: string,
  clientName: { FirstName: string; LastName: string },
  staffId: 42 | 43,
  overrides: Record<string, unknown> = {}
): UntypedFixture {
  return {
    Id: id,
    Text: `Contact log ${id}`,
    ContactMethod: 'Email',
    ContactName: `${clientName.FirstName} ${clientName.LastName}`,
    CreatedDateTime: `2026-03-0${id - 6100}T09:00:00`,
    FollowupByDate: `2026-03-1${id - 6100}T09:00:00`,
    Client: { Id: clientId, ...clientName },
    CreatedBy: CONTACT_LOG_STAFF[staffId],
    AssignedTo: CONTACT_LOG_STAFF[42],
    Comments: [],
    Types: [],
    ...overrides,
  };
}

export const CONTACT_LOG_FIXTURES = {
  clientId: STUB_FIXTURES.clientId,
  otherClientId: STUB_FIXTURES.prospectId,
  ids: [6101, 6102, 6103] as const,
  otherClientLogId: 6104,
  logs: [
    contactLogFixture(6101, STUB_FIXTURES.clientId, STUB_FIXTURES.client, 42),
    contactLogFixture(6102, STUB_FIXTURES.clientId, STUB_FIXTURES.client, 43),
    contactLogFixture(6103, STUB_FIXTURES.clientId, STUB_FIXTURES.client, 42),
    contactLogFixture(6104, STUB_FIXTURES.prospectId, STUB_FIXTURES.prospect, 42),
  ] as ReadonlyArray<UntypedFixture>,
} as const;

const OS_CHOSEN_FREE_PORT = 0;

export class MindbodyStub {
  readonly origin: string;
  readonly apiUrl: string;
  readonly port: number;

  private readonly server: Server;
  private readonly routes: Route[] = [];
  private readonly log: StubRequest[] = [];
  private readonly tokenLog: StubRequest[] = [];
  private readonly sessionLog: StubRequest[] = [];
  private readonly faults = new Map<string, StubResponse>();
  private tokenResponder: TokenResponder;
  private listening = false;
  sites: Array<Record<string, unknown>> = [STUB_FIXTURES.site];
  private readonly contactLogs: Array<Record<string, unknown>> = CONTACT_LOG_FIXTURES.logs.map((log) => ({ ...log }));
  private nextContactLogId: number = Math.max(...CONTACT_LOG_FIXTURES.logs.map((log) => Number(log.Id))) + 1;

  private constructor() {
    this.server = createServer();
    this.tokenResponder = MindbodyStub.defaultTokenResponder;
    this.registerDefaults();
    this.port = 0;
    this.origin = '';
    this.apiUrl = '';
  }

  static async start(): Promise<MindbodyStub> {
    const stub = new MindbodyStub();
    stub.server.on('request', (req, res) => {
      void stub.handle(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      stub.server.once('error', reject);
      stub.server.listen(OS_CHOSEN_FREE_PORT, '127.0.0.1', () => resolve());
    });

    stub.listening = true;
    const address = stub.server.address() as AddressInfo;
    stub.port = address.port;
    stub.origin = `http://127.0.0.1:${address.port}`;
    stub.apiUrl = `${stub.origin}${API_PREFIX}`;
    return stub;
  }

  get requests(): readonly StubRequest[] {
    return this.log;
  }

  requestsTo(suffix: string, method?: string): StubRequest[] {
    return this.log.filter(
      (request) =>
        request.path.endsWith(suffix) && (method === undefined || request.method === method)
    );
  }

  countTo(suffix: string, method?: string): number {
    return this.requestsTo(suffix, method).length;
  }

  get sessionRequests(): readonly StubRequest[] {
    return this.sessionLog;
  }

  get tokenRequests(): readonly StubRequest[] {
    return this.tokenLog;
  }

  get implementedPaths(): readonly string[] {
    return this.routes.map((route) => `${API_PREFIX}${route.path}`);
  }

  resetLog(): void {
    this.log.length = 0;
  }

  setTokenResponder(responder: TokenResponder | null): void {
    this.tokenResponder = responder ?? MindbodyStub.defaultTokenResponder;
  }

  setFault(method: string, path: string, response: StubResponse | null): void {
    const key = `${method} ${path}`;
    if (response === null) {
      this.faults.delete(key);
    } else {
      this.faults.set(key, response);
    }
  }

  clearFaults(): void {
    this.faults.clear();
  }

  async close(): Promise<void> {
    if (!this.listening) return;
    this.listening = false;
    await new Promise<void>((resolve) => {
      this.server.closeAllConnections?.();
      this.server.close(() => resolve());
    });
  }

  private static defaultTokenResponder(): StubResponse {
    return {
      status: 200,
      body: {
        TokenType: 'Bearer',
        AccessToken: STUB_FIXTURES.accessToken,
        Expires: STUB_FIXTURES.accessTokenExpiry,
      },
    };
  }

  private key(method: string, path: string): string {
    return `${method} ${path}`;
  }

  private registerDefaults(): void {
    this.route('POST', '/usertoken/issue', () =>
      this.tokenResponder(this.tokenLog.length)
    );

    this.route('GET', '/site/activationcode', () => ({ status: 200, body: { ActivationCode: 'stub-code' } }));

    this.route('GET', '/client/clients', (request) => {
      const search = request.query.SearchText?.toLowerCase() ?? '';
      const prospectsOnly = request.query.IsProspect === 'true';
      const matches = [STUB_FIXTURES.client, STUB_FIXTURES.prospect].filter((client) => {
        if (prospectsOnly && !client.IsProspect) return false;
        return (
          search === '' ||
          client.FirstName.toLowerCase().includes(search) ||
          client.LastName.toLowerCase().includes(search)
        );
      });
      return listResponse('Clients', matches, request.query);
    });

    this.route('POST', '/client/addclient', (request) => {
      const body = (request.body ?? {}) as Record<string, unknown>;
      return {
        status: 200,
        body: {
          Client: {
            Id: 'c-2001',
            FirstName: body.FirstName,
            LastName: body.LastName,
            Email: body.Email,
          },
        },
      };
    });

    this.route('POST', '/client/updateclient', (request) => {
      const body = (request.body ?? {}) as Record<string, unknown>;
      const updated = body.Client;
      const fieldsNotNestedUnderClient = updated === null || typeof updated !== 'object' || Array.isArray(updated);
      if (fieldsNotNestedUnderClient) {
        return { status: 400, body: { Error: FLAT_UPDATE_CLIENT_BODY_ERROR_D6 } };
      }
      if (body.CrossRegionalUpdate !== false) {
        return { status: 400, body: { Error: CROSS_REGIONAL_UPDATE_REFUSAL_D6 } };
      }
      const fields = updated as Record<string, unknown>;
      return {
        status: 200,
        body: {
          Client: {
            Id: fields.Id,
            FirstName: fields.FirstName ?? STUB_FIXTURES.client.FirstName,
            LastName: fields.LastName ?? STUB_FIXTURES.client.LastName,
            Email: fields.Email ?? STUB_FIXTURES.client.Email,
          },
        },
      };
    });

    this.route('GET', '/client/contactlogs', (request) => {
      const clientId = request.query.ClientId;
      if (!clientId) {
        return {
          status: 400,
          body: { Error: { Code: 'InvalidParameter', Message: 'ClientId is required' } },
        };
      }
      const startDate = request.query.StartDate?.slice(0, 10);
      const endDate = request.query.EndDate?.slice(0, 10);
      const matches = this.contactLogs.filter((log) => {
        const logClient = log.Client as { Id?: unknown } | undefined;
        if (String(logClient?.Id) !== clientId) return false;
        const day = String(log.CreatedDateTime ?? '').slice(0, 10);
        if (startDate !== undefined && day < startDate) return false;
        if (endDate !== undefined && day > endDate) return false;
        return true;
      });
      return listResponse('ContactLogs', matches, request.query, STUB_PAGE_CAPS.contactLogs);
    });

    this.route('POST', '/client/addcontactlog', (request) => {
      const body = (request.body ?? {}) as Record<string, unknown>;
      const missingRequired =
        typeof body.ClientId !== 'string' ||
        body.ClientId.trim() === '' ||
        typeof body.ContactMethod !== 'string' ||
        body.ContactMethod.trim() === '';
      if (missingRequired) {
        return {
          status: 400,
          body: { Error: { Code: 'InvalidParameter', Message: 'ClientId and ContactMethod are required' } },
        };
      }
      if (body.Test === true) {
        return {
          status: 200,
          body: { Id: 0, Client: { Id: body.ClientId }, Text: body.Text, ContactMethod: body.ContactMethod },
        };
      }
      const created = {
        Id: this.nextContactLogId,
        Text: body.Text,
        ContactMethod: body.ContactMethod,
        ContactName: body.ContactName,
        IsComplete: body.IsComplete,
        CreatedDateTime: '2026-03-05T09:00:00',
        Client: { Id: body.ClientId },
        CreatedBy: CONTACT_LOG_STAFF[42],
        Comments: [],
        Types: [],
      };
      this.nextContactLogId += 1;
      this.contactLogs.push(created);
      return { status: 200, body: created };
    });

    this.route('DELETE', '/client/deletecontactlog', (request) => {
      const clientId = request.query.ClientId;
      const contactLogId = Number(request.query.ContactLogId);
      if (!clientId || !Number.isInteger(contactLogId)) {
        return {
          status: 400,
          body: { Error: { Code: 'InvalidParameter', Message: 'ClientId and ContactLogId are required' } },
        };
      }
      const index = this.contactLogs.findIndex((log) => {
        const logClient = log.Client as { Id?: unknown } | undefined;
        return Number(log.Id) === contactLogId && String(logClient?.Id) === clientId;
      });
      if (index < 0) {
        return {
          status: 404,
          body: { Error: { Code: 'NotFound', Message: `Contact log ${contactLogId} was not found for client ${clientId}` } },
        };
      }
      this.contactLogs.splice(index, 1);
      return { status: 200, body: {} };
    });

    this.route('GET', '/client/clientvisits', (request) => {
      if (!request.query.ClientId) {
        return {
          status: 400,
          body: { Error: { Code: 'InvalidParameter', Message: 'ClientId is required' } },
        };
      }
      return listResponse('Visits', [STUB_FIXTURES.visitAttended, STUB_FIXTURES.visitLateCancelled], request.query);
    });

    this.route('GET', '/client/activeclientmemberships', (request) => {
      if (!request.query.ClientId) {
        return {
          status: 400,
          body: { Error: { Code: 'InvalidParameter', Message: 'ClientId is required' } },
        };
      }
      const memberships = request.query.ClientId === STUB_FIXTURES.clientId ? [STUB_FIXTURES.clientMembership] : [];
      return listResponse('ClientMemberships', memberships, request.query);
    });

    this.route('GET', '/client/clientcompleteinfo', (request) => this.clientCompleteInfoAsObservedF3(request));

    this.route('GET', '/client/clientschedule', (request) => {
      const from = request.query.StartDate;
      const to = request.query.EndDate;
      const rows = [...STUB_FIXTURES.clientSchedule, ...ENROLLMENT_FIXTURES.visits, ...LATE_CANCEL_FIXTURES.visits].filter((visit: any) => {
        const waitlisted = visit.WaitlistInfo?.WaitlistId != null;
        if (waitlisted && request.query.IncludeWaitlistEntries !== 'true') return false;
        const day = String(visit.StartDateTime).slice(0, 10);
        if (from !== undefined && day < from.slice(0, 10)) return false;
        if (to !== undefined && day > to.slice(0, 10)) return false;
        return true;
      });
      return listResponse('Visits', request.query.ClientId === STUB_FIXTURES.clientId ? rows : [], request.query);
    });

    this.route('POST', '/client/addarrival', (request) => {
      const body = (request.body ?? {}) as Record<string, unknown>;
      if (!body.ClientId || body.LocationId === undefined) {
        return {
          status: 400,
          body: { Error: { Code: 'InvalidParameter', Message: 'ClientId and LocationId are required' } },
        };
      }
      return {
        status: 200,
        body: { ArrivalAdded: true, ClientService: { Id: 1, Name: 'Stub Service', Remaining: 4 } },
      };
    });

    this.route('GET', '/client/clientaccountbalances', (request) => {
      const wanted = request.query['ClientIds[]'];
      const clients = STUB_FIXTURES.accountBalances.Clients.filter(
        (entry) => wanted === undefined || entry.Id === wanted
      );
      if (clients.length === 0) {
        return { status: 404, body: { Error: { Code: 'NotFound', Message: 'No such client' } } };
      }
      return listResponse('Clients', clients, request.query);
    });

    this.route('GET', '/class/classes', (request) => {
      const classIds = (request.queryAll['ClassIds[]'] ?? []).map(Number);
      if (classIds.length > 0) {
        const byId = [...STUB_CLASSES, ...ENROLLMENT_FIXTURES.sessions, ...LATE_CANCEL_FIXTURES.classes].filter((cls) => classIds.includes(cls.Id));
        return listResponse('Classes', byId, request.query, STUB_PAGE_CAPS.classes);
      }
      const staffIds = (request.queryAll['StaffIds[]'] ?? []).map(Number);
      const from = request.query.StartDateTime;
      const to = request.query.EndDateTime;
      const matches = STUB_CLASSES.filter((cls) => {
        if (staffIds.length > 0 && !staffIds.includes(cls.Staff.Id)) return false;
        if (from !== undefined && cls.StartDateTime < from) return false;
        if (to !== undefined && cls.StartDateTime > to) return false;
        return true;
      });
      return listResponse('Classes', matches, request.query, STUB_PAGE_CAPS.classes);
    });

    this.route('GET', '/class/classdescriptions', (request) =>
      listResponse('ClassDescriptions', STUB_FIXTURES.classDescriptions, request.query)
    );

    this.route('GET', '/enrollment/enrollments', (request) => {
      const scheduleIds = (request.queryAll['ClassScheduleIds[]'] ?? []).map(Number);
      const programIds = (request.queryAll['ProgramIds[]'] ?? []).map(Number);
      const schedule = ENROLLMENT_FIXTURES.schedule;
      const matches =
        (scheduleIds.length === 0 || scheduleIds.includes(schedule.Id)) &&
        (programIds.length === 0 || programIds.includes(schedule.ClassDescription.Program.Id))
          ? [schedule]
          : [];
      return listResponse('Enrollments', matches, request.query);
    });

    this.route('POST', '/enrollment/addclienttoenrollment', (request) => {
      const body = (request.body ?? {}) as UntypedFixture;
      if (!body.ClientId || body.ClassScheduleId === undefined) {
        return {
          status: 400,
          body: { Error: { Code: 'MissingRequiredFields', Message: 'ClassScheduleId is a required parameter.' } },
        };
      }
      if (Number(body.ClassScheduleId) !== ENROLLMENT_FIXTURES.classScheduleId) {
        return { status: 404, body: { Error: { Code: 'NotFound', Message: 'Enrollment not found' } } };
      }
      const open: string[] | undefined = Array.isArray(body.EnrollOpen) ? body.EnrollOpen : undefined;
      const forward: string | undefined = body.EnrollDateForward;
      const classes = ENROLLMENT_FIXTURES.sessions.filter((session) => {
        if (forward !== undefined) return session.StartDateTime >= forward;
        if (open !== undefined) return open.includes(session.StartDateTime);
        return true;
      });
      return {
        status: 200,
        body: { ...ENROLLMENT_FIXTURES.schedule, Classes: classes.map((session) => ({ ...session, TotalBooked: session.TotalBooked + 1 })), Clients: [] },
      };
    });

    this.route('POST', '/class/removeclientfromclass', (request) => {
      const body = (request.body ?? {}) as UntypedFixture;
      if (body.ClassId === undefined) {
        return { status: 400, body: { Error: { Code: 'MissingRequiredFields', Message: 'ClassId is a required parameter.' } } };
      }
      const known = [...STUB_CLASSES, ...ENROLLMENT_FIXTURES.sessions, ...LATE_CANCEL_FIXTURES.classes].find((cls) => cls.Id === Number(body.ClassId));
      if (!known) {
        return { status: 404, body: { Error: { Code: 'NotFound', Message: `Class ${body.ClassId} not found` } } };
      }
      return { status: 200, body: { Class: { ...known, Visits: [], Clients: [] } } };
    });

    this.route('GET', '/class/waitlistentries', (request) =>
      listResponse('WaitlistEntries', [STUB_FIXTURES.waitlistEntry], request.query)
    );

    this.route('GET', '/class/classschedules', (request) =>
      listResponse('ClassSchedules', [STUB_FIXTURES.classSchedule], request.query)
    );

    this.route('GET', '/staff/staff', (request) =>
      listResponse('StaffMembers', STUB_FIXTURES.staff, request.query, STUB_PAGE_CAPS.staff)
    );

    this.route('GET', '/sale/services', (request) =>
      listResponse('Services', [STUB_FIXTURES.service], request.query)
    );

    this.route('GET', '/site/sites', (request) => {
      const wanted = request.queryAll['SiteIds[]'] ?? [];
      const sites = this.sites.filter((site) => wanted.length === 0 || wanted.includes(String(site.Id)));
      return listResponse('Sites', sites, request.query);
    });

    this.route('GET', '/site/sessiontypes', (request) =>
      listResponse('SessionTypes', [STUB_FIXTURES.sessionType], request.query)
    );

    this.route('GET', '/site/locations', (request) =>
      listResponse('Locations', [STUB_FIXTURES.location, STUB_FIXTURES.location2], request.query)
    );

    this.route('GET', '/site/programs', (request) =>
      listResponse('Programs', [STUB_FIXTURES.program], request.query)
    );

    this.route('GET', '/sale/packages', (request) =>
      listResponse('Packages', [STUB_FIXTURES.package], request.query)
    );

    this.route('GET', '/sale/products', (request) => {
      const search = request.query.SearchText?.toLowerCase() ?? '';
      const products = [STUB_FIXTURES.product].filter(
        (product) => search === '' || product.Name.toLowerCase().includes(search)
      );
      return listResponse('Products', products, request.query);
    });

    this.route('GET', '/sale/contracts', (request) =>
      listResponse('Contracts', [STUB_FIXTURES.contract], request.query)
    );

    this.route('GET', '/sale/custompaymentmethods', (request) =>
      listResponse('PaymentMethods', STUB_FIXTURES.customPaymentMethods, request.query)
    );

    this.route('POST', '/sale/checkoutshoppingcart', (request) => {
      const body = (request.body ?? {}) as { Items?: Array<UntypedFixture> };
      const items = Array.isArray(body.Items) ? body.Items : [];
      const reconciling = items.some((item) => Array.isArray(item.AppointmentIds));
      if (!reconciling) {
        return { status: 200, body: STUB_FIXTURES.shoppingCart };
      }

      const known = allStubAppointments();
      const reconciled: Array<Record<string, unknown>> = [];
      const cartItems: Array<Record<string, unknown>> = [];
      for (const item of items) {
        const id = item.Item?.Metadata?.Id;
        const sold = STUB_FIXTURES.shoppingCart.ShoppingCart.CartItems.find((entry) => entry.Item.Id === id);
        if (id !== undefined && !sold) {
          return { status: 400, body: { Error: { Code: 'InvalidParameter', Message: `Item ${id} not found` } } };
        }
        const base = sold ?? STUB_FIXTURES.shoppingCart.ShoppingCart.CartItems[0];
        const cartItem: Record<string, unknown> = { ...base, Quantity: item.Quantity ?? base.Quantity };
        if (Array.isArray(item.AppointmentIds)) {
          const appointments: Array<Record<string, unknown>> = [];
          for (const appointmentId of item.AppointmentIds) {
            const match = known.find((appointment) => appointment.Id === appointmentId);
            if (!match) {
              return {
                status: 400,
                body: { Error: { Code: 'InvalidParameter', Message: `Appointment ${appointmentId} not found` } },
              };
            }
            appointments.push(match);
          }
          cartItem.AppointmentIds = item.AppointmentIds;
          cartItem.Appointments = appointments;
          reconciled.push(...appointments);
        }
        cartItems.push(cartItem);
      }
      return {
        status: 200,
        body: {
          ShoppingCart: { ...STUB_FIXTURES.shoppingCart.ShoppingCart, CartItems: cartItems },
          Appointments: reconciled,
        },
      };
    });

    this.route('POST', '/sale/purchasecontract', (request) => {
      const body = (request.body ?? {}) as Record<string, unknown>;
      return {
        status: 200,
        body: {
          ...STUB_FIXTURES.clientContract,
          ClientId: body.ClientId,
          ContractId: body.ContractId,
          LocationId: body.LocationId,
        },
      };
    });

    this.route('GET', '/appointment/staffappointments', (request) => {
      const wantedIds = (request.queryAll['AppointmentIds[]'] ?? []).map(Number);
      const clientId = request.query.ClientId;
      const startDate = request.query.StartDate;
      const endDate = request.query.EndDate ?? startDate;
      const matches = allStubAppointments().filter((appointment) => {
        const day = String(appointment.StartDateTime).slice(0, 10);
        if (wantedIds.length > 0 && !wantedIds.includes(Number(appointment.Id))) return false;
        if (clientId !== undefined && String(appointment.ClientId) !== clientId) return false;
        if (startDate !== undefined && day < startDate) return false;
        if (endDate !== undefined && day > endDate) return false;
        return true;
      });
      return listResponse('Appointments', matches, request.query);
    });

    this.route('GET', '/appointment/bookableitems', (request) =>
      listResponse('Availabilities', [STUB_FIXTURES.bookableItem], request.query)
    );

    this.route('GET', '/appointment/activesessiontimes', (request) => {
      const { page, PaginationResponse } = paginate(STUB_FIXTURES.activeSessionTimes.ActiveSessionTimes, request.query);
      return {
        status: 200,
        body: {
          PaginationResponse,
          ActiveSessionTimes: page,
          SessionTypeActiveSessionTimes: STUB_FIXTURES.activeSessionTimes.SessionTypeActiveSessionTimes,
        },
      };
    });

    this.route('POST', '/appointment/addappointment', (request) => {
      const body = (request.body ?? {}) as Record<string, unknown>;
      return {
        status: 200,
        body: {
          ...STUB_FIXTURES.addedAppointment,
          Appointment: {
            ...STUB_FIXTURES.addedAppointment.Appointment,
            StartDateTime: body.StartDateTime ?? STUB_FIXTURES.addedAppointment.Appointment.StartDateTime,
          },
        },
      };
    });

    this.route('POST', '/appointment/updateappointment', (request) => {
      const body = (request.body ?? {}) as Record<string, unknown>;
      let status: string | undefined;
      if (body.Execute !== undefined) {
        status = EXECUTE_TO_RESULTING_STATUS[String(body.Execute)];
        if (status === undefined) {
          return {
            status: 400,
            body: {
              Error: { Code: 'InvalidParameter', Message: `Invalid Execute value: ${String(body.Execute)}` },
            },
          };
        }
      }
      const known = CANCELLATION_FIXTURES.appointments.find(
        (appointment) => appointment.Id === body.AppointmentId
      );
      const base = known ?? STUB_FIXTURES.updatedAppointment.Appointment;
      return {
        status: 200,
        body: {
          Appointment: {
            ...base,
            Status: status ?? base.Status,
            StartDateTime: body.StartDateTime ?? base.StartDateTime,
          },
        },
      };
    });
  }

  private clientCompleteInfoAsObservedF3(request: StubRequest): StubResponse {
    const byClientId = request.query.ClientId;
    const byUniqueId = request.query.UniqueClientId;
    if (byClientId === undefined && byUniqueId === undefined) {
      return {
        status: 400,
        body: {
          Error: {
            Code: 'MissingRequiredFields',
            Message: 'At least one of the following parameters must be passed: ClientId, UniqueClientId',
          },
        },
      };
    }
    const known =
      byClientId !== undefined
        ? byClientId === STUB_FIXTURES.clientId
        : byUniqueId === String(STUB_FIXTURES.clientUniqueId);
    if (!known) {
      return {
        status: 400,
        body: {
          Error: {
            Code: 'ClientNotFound',
            Message:
              byClientId !== undefined
                ? `Client with Custom ID ${byClientId} does not exist.`
                : `Client with unique ID ${byUniqueId} does not exist.`,
          },
        },
      };
    }

    const rcdRaw = REQUIRED_CLIENT_DATA_KEY_SPELLINGS_F3.flatMap((key) => request.queryAll[key] ?? []);
    const rcdValid = rcdRaw.filter((value) => CLIENT_COMPLETE_INFO_REQUIRED_DATA_VALUES_F3.includes(value));
    const noRecognisedValueSoEveryCollection = rcdValid.length === 0;
    const wants = noRecognisedValueSoEveryCollection
      ? { ClientServices: true, ClientContracts: true, ClientMemberships: true, ClientArrivals: true }
      : {
          ClientServices: rcdValid.includes('Services'),
          ClientContracts: rcdValid.includes('Contracts'),
          ClientMemberships: rcdValid.includes('Memberships'),
          ClientArrivals: rcdValid.includes('ArrivalPrograms'),
        };

    const expiringOnOrAfter = (request.query.StartDate ?? request.query.startDate ?? CLIENT_COMPLETE_INFO_FROZEN_TODAY).slice(0, 10);
    let services = STUB_FIXTURES.clientCompleteInfo.ClientServices.filter(
      (service: { ExpirationDate?: string }) => String(service.ExpirationDate).slice(0, 10) >= expiringOnOrAfter
    );
    if (request.query.ShowActiveOnly === 'true' || request.query.showActiveOnly === 'true') {
      services = services.filter((service: { Current?: boolean }) => service.Current === true);
    }

    const body: Record<string, unknown> = {
      Client: STUB_FIXTURES.clientCompleteInfo.Client,
      ClientServices: wants.ClientServices ? services : null,
      ClientContracts: wants.ClientContracts ? STUB_FIXTURES.clientCompleteInfo.ClientContracts : null,
      ClientMemberships: wants.ClientMemberships ? [STUB_FIXTURES.clientMembership] : null,
      ClientArrivals: wants.ClientArrivals ? STUB_FIXTURES.clientCompleteInfo.ClientArrivals : null,
    };
    return { status: 200, body };
  }

  private route(method: string, path: string, handler: RouteHandler): void {
    this.routes.push({ method, path, handler });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', this.origin);
    const query: Record<string, string> = {};
    const queryAll: Record<string, string[]> = {};
    url.searchParams.forEach((value, key) => {
      query[key] = value;
      (queryAll[key] ??= []).push(value);
    });

    const body = await this.readBody(req);
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      headers[key.toLowerCase()] = Array.isArray(value) ? value.join(', ') : value;
    }

    const record: StubRequest = {
      method: req.method ?? 'GET',
      path: url.pathname,
      query,
      queryAll,
      headers,
      body,
      host: req.headers.host,
    };
    this.log.push(record);
    this.sessionLog.push(record);
    if (record.path === `${API_PREFIX}/usertoken/issue`) {
      this.tokenLog.push(record);
    }

    const match = this.routes.find(
      (candidate) =>
        candidate.method === record.method &&
        `${API_PREFIX}${candidate.path}` === record.path
    );

    let response: StubResponse;
    if (!match) {
      response = {
        status: 404,
        body: {
          Error: {
            Code: 'NotFound',
            Message: `Stub has no route for ${record.method} ${record.path}`,
          },
        },
      };
    } else {
      const fault = this.faults.get(this.key(record.method, record.path));
      response = fault ?? match.handler(record);
    }

    const payload =
      response.rawBody !== undefined ? response.rawBody : JSON.stringify(response.body) ?? '';
    res.writeHead(response.status ?? 200, {
      'Content-Type': response.contentType ?? 'application/json',
      'Content-Length': Buffer.byteLength(payload).toString(),
    });
    res.end(payload);
  }

  private readBody(req: IncomingMessage): Promise<unknown> {
    return new Promise((resolve) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf-8').trim();
        if (!raw) {
          resolve(undefined);
          return;
        }
        try {
          resolve(JSON.parse(raw));
        } catch {
          resolve(raw);
        }
      });
      req.on('error', () => resolve(undefined));
    });
  }
}

export interface StubEnvOptions {
  apiUrl: string;
  scratchDir: string;
  omitRequired?: string;
  omit?: string[];
  lateCancelWindowHours?: number;
}

const EGRESS_TRAP_DEAD_LOOPBACK_PROXY = 'http://127.0.0.1:1';
const LOOPBACK_BYPASSES_EGRESS_TRAP = '127.0.0.1,localhost';

export function buildStubEnv(options: StubEnvOptions): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: options.scratchDir,
    TMPDIR: options.scratchDir,
    NODE_ENV: 'test',
    HTTP_PROXY: EGRESS_TRAP_DEAD_LOOPBACK_PROXY,
    HTTPS_PROXY: EGRESS_TRAP_DEAD_LOOPBACK_PROXY,
    NO_PROXY: LOOPBACK_BYPASSES_EGRESS_TRAP,
    MINDBODY_API_URL: options.apiUrl,
    MINDBODY_API_KEY: STUB_FIXTURES.apiKey,
    MINDBODY_SITE_ID: STUB_FIXTURES.siteId,
    MINDBODY_SOURCE_NAME: STUB_FIXTURES.sourceName,
    MINDBODY_SOURCE_PASSWORD: STUB_FIXTURES.sourcePassword,
    MCP_READ_ONLY: 'false',
  };

  if (options.omitRequired) {
    delete env[options.omitRequired];
  }

  if (options.lateCancelWindowHours !== undefined) {
    env.MINDBODY_LATE_CANCEL_WINDOW_HOURS = String(options.lateCancelWindowHours);
  }

  for (const key of options.omit ?? []) {
    delete env[key];
  }

  return env;
}