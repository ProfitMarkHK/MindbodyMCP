type Minutes = number;
type SiteDateWithUtcTimeOfDay = string;

export interface PaginationResponse {
  PaginationResponse: {
    RequestedLimit: number;
    RequestedOffset: number;
    PageSize: number;
    TotalResults: number;
  };
}

export interface Staff {
  Id: number;
  FirstName: string;
  LastName: string;
  Name: string;
  DisplayName?: string;
  Email?: string;
  MobilePhone?: string;
  ImageUrl?: string;
  Bio?: string;
  isMale?: boolean;
}

export interface Location {
  Id: number;
  Name: string;
  Description?: string;
  Address?: string;
  Address2?: string;
  City?: string;
  State?: string;
  PostalCode?: string;
}

export interface ClassDescription {
  Id: number;
  Name: string;
  Description?: string;
  ImageUrl?: string;
}

export interface Class {
  Id: number;
  ClassScheduleId: number;
  Location: Location;
  ClassDescription: ClassDescription;
  Staff: Staff;
  StartDateTime: string;
  EndDateTime: string;
  IsCanceled: boolean;
  IsWaitlistAvailable: boolean;
  IsAvailable: boolean;
  Substitute: boolean;
  MaxCapacity: number;
  TotalBooked: number;
  WebCapacity: number;
  TotalBookedWaitlist: number;
}

export interface GetClassesRequest {
  ClassDescriptionIds?: number[];
  ClassIds?: number[];
  StaffIds?: number[];
  StartDateTime?: string;
  EndDateTime?: string;
  LocationIds?: number[];
  Limit?: number;
  Offset?: number;
}

export interface GetClassesResponse extends PaginationResponse {
  Classes: Class[];
}

export interface GetStaffResponse extends PaginationResponse {
  StaffMembers: Staff[];
}

export interface TeacherSchedule {
  teacher: {
    id: number;
    name: string;
    email?: string;
  };
  dateRange: {
    start: string;
    end: string;
  };
  totalClasses: number;
  classes: Array<{
    id: number;
    name: string;
    startTime: string;
    endTime: string;
    duration: Minutes;
    location: string;
    substitute: boolean;
    isCanceled: boolean;
    spotsAvailable: number;
    totalSpots: number;
  }>;
  summary: {
    byDay: Record<string, number>;
    byLocation: Record<string, number>;
    byClassType: Record<string, number>;
  };
}

export interface Liability {
  AgreementDate: string;
  IsReleased: boolean;
  ReleasedBy?: number;
}

export interface ClientCreditCard {
  CardType?: string;
  LastFour?: string;
}

export interface Program {
  Id?: number;
  Name?: string;
  ScheduleType?: string;
}

export interface Client {
  Id: string;
  FirstName: string;
  LastName: string;
  Email?: string;
  MobilePhone?: string;
  HomePhone?: string;
  BirthDate?: string;
  AddressLine1?: string;
  City?: string;
  State?: string;
  PostalCode?: string;
  Country?: string;
  IsProspect?: boolean;
  SendAccountEmails?: boolean;
  Liability?: Liability;
  EmergencyContactInfoName?: string;
  EmergencyContactInfoPhone?: string;
  EmergencyContactInfoRelationship?: string;
  CreationDate: string;
  Status: string;
  MembershipIcon?: number;
  AccountBalance?: number;
  ClientCreditCard?: ClientCreditCard;
}

export interface ClientSuspensionInfo {
  BookingSuspended?: boolean;
  SuspensionStartDate?: string;
  SuspensionEndDate?: string;
}

export interface ClientWithSuspensionInfo extends Client {
  SuspensionInfo?: ClientSuspensionInfo;
}

export interface Visit {
  Id: number;
  ClassId: number;
  Name: string;
  StartDateTime: string;
  EndDateTime: string;
  LocationId?: number;
  StaffId?: number;
  SignedIn: boolean;
  WebSignup: boolean;
  LateCancelled: boolean;
  ServiceId?: number;
  ServiceName?: string;
}

export interface ClientMembership {
  Id: number;
  Name: string;
  Remaining?: number;
  ActiveDate: string;
  ExpirationDate?: string;
  PaymentDate?: string;
  Program?: Program;
  SiteId: number;
  IconCode?: string;
  Action?: string;
}

export interface ClientContract {
  Id: number;
  ContractID?: number;
  ContractName: string;
  AgreementDate?: string;
  StartDate: string;
  EndDate?: string;
  AutopayStatus?: string;
  AutoRenewing?: boolean;
  IsMonthToMonth?: boolean;
  TerminationDate?: string;
  SiteId: number;
}

export interface ClientFormulaNote {
  Id: number;
  ClientId?: string;
  AppointmentId?: number;
  EntryDate?: string;
  Note?: string;
  SiteId?: number;
  SiteName?: string;
  StaffFirstName?: string;
  StaffLastName?: string;
  StaffDisplayName?: string;
}

export interface ContactLog {
  Id: number;
  Text?: string;
  CreatedDateTime?: string;
  FollowupByDate?: string;
  ContactMethod?: string;
  ContactName?: string;
  CreatedBy?: Staff;
  AssignedTo?: Staff;
  Comments?: unknown[];
  Types?: unknown[];
  Client?: Client;
}

export interface AddContactLogRequest {
  ClientId: string;
  ContactMethod: string;
  Text?: string;
  FollowupByDate?: string;
  ContactName?: string;
  IsComplete?: boolean;
  AssignedToStaffId?: number;
  Comments?: string[];
  Types?: AddContactLogType[];
  Test?: boolean;
}

export interface AddContactLogType {
  Id?: number;
  SubTypes?: number[];
}

export interface ClientServiceWithActivationType {
  Id: number;
  ProductId?: number;
  Name: string;
  Count?: number;
  Remaining?: number;
  Current?: boolean;
  ActiveDate?: string;
  ExpirationDate?: string;
  PaymentDate?: string;
  Program?: Program;
  SiteId: number;
  ActivationType?: string;
  CannotPayForClassesBeforeActivation?: boolean;
}

export interface ClientArrival {
  ArrivalProgramID: number;
  ArrivalProgramName?: string;
  CanAccess: boolean;
  LocationsIDs?: number[];
}

export interface GetClientCompleteInfoResponse {
  Client?: ClientWithSuspensionInfo;
  ClientServices?: ClientServiceWithActivationType[];
  ClientContracts?: ClientContract[];
  ClientMemberships?: ClientMembership[];
  ClientArrivals?: ClientArrival[];
}

export interface AddClientResponse {
  Client: Client;
  Status?: string;
}

export interface UpdateClientResponse {
  Client: ClientWithSuspensionInfo;
}

export interface AddArrivalResponse {
  ArrivalAdded?: boolean | null;
  ClientService?: unknown;
}

export interface PurchasedItem {
  Id: number;
  IsService?: boolean;
  Description?: string;
  CategoryId?: number;
  ContractId?: number;
  UnitPrice?: number;
  Quantity?: number;
  TotalAmount?: number;
  Returned?: boolean;
}

export interface SalePayment {
  Id: number;
  Amount?: number;
  Method?: number;
  Type?: string;
}

export interface Sale {
  Id: number;
  SaleDateTime?: SiteDateWithUtcTimeOfDay;
  SalesRepId?: number;
  ClientId?: string;
  LocationId?: number;
  PurchasedItems?: PurchasedItem[];
  Payments?: SalePayment[];
}

export interface ClientPurchaseItem extends PurchasedItem {
  ExpDate?: string;
  ActiveDate?: string;
}

export interface ClientPurchasePayment extends SalePayment {
  TransactionId?: number;
}

export interface ClientPurchaseRecord {
  Sale?: Omit<Sale, 'PurchasedItems' | 'Payments'> & {
    PurchasedItems?: ClientPurchaseItem[];
    Payments?: ClientPurchasePayment[];
  };
  Description?: string;
  AccountPayment?: boolean;
  Price?: number;
  AmountPaid?: number;
  Discount?: number;
  Tax?: number;
  Returned?: boolean;
  Quantity?: number;
}
