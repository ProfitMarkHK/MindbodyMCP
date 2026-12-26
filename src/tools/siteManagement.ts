import { fetchAllPages, mindbodyClient, type IMindbodyClient } from '../api/client.js';
import { classCache, SimpleCache } from '../cache/index.js';
import { configuredSiteId, getSelectedSite, SiteSelectionError, type SiteSummary } from '../utils/siteTime.js';

function locationsAreReadFrom(site: any): boolean {
  const configured = configuredSiteId();
  return configured === undefined || String(site.Id) === configured;
}

async function locationCount(client: IMindbodyClient, cache: SimpleCache): Promise<number | undefined> {
  try {
    return (await getLocationsTool(client, cache)).totalLocations;
  } catch {
    return undefined;
  }
}

export async function getSitesTool(
  siteId?: string | number,
  client: IMindbodyClient = mindbodyClient,
  cache: SimpleCache = classCache
): Promise<{
  error?: string;
  availableSites?: SiteSummary[];
  site?: {
    id: number;
    name: string;
    description?: string;
    logoUrl?: string;
    pageColor1?: string;
    pageColor2?: string;
    pageColor3?: string;
    pageColor4?: string;
    acceptsVisa: boolean;
    acceptsMasterCard: boolean;
    acceptsDiscover: boolean;
    acceptsAmex: boolean;
    contactEmail?: string;
    taxInclusivePrices: boolean;
    currency: string;
    countryCode: string;
    timeZone?: string;
    totalLocations?: number;
  };
}> {
  let site: any;
  try {
    site = await getSelectedSite(client, cache, siteId);
  } catch (error) {
    if (error instanceof SiteSelectionError) {
      return { error: error.message, availableSites: error.availableSites };
    }
    throw error;
  }

  const totalLocations = locationsAreReadFrom(site) ? await locationCount(client, cache) : undefined;

  return {
    site: {
      id: site.Id,
      name: site.Name,
      description: site.Description,
      logoUrl: site.LogoUrl,
      pageColor1: site.PageColor1,
      pageColor2: site.PageColor2,
      pageColor3: site.PageColor3,
      pageColor4: site.PageColor4,
      acceptsVisa: site.AcceptsVisa,
      acceptsMasterCard: site.AcceptsMasterCard,
      acceptsDiscover: site.AcceptsDiscover,
      acceptsAmex: site.AcceptsAmericanExpress,
      contactEmail: site.ContactEmail,
      taxInclusivePrices: site.TaxInclusivePrices,
      currency: site.CurrencyIsoCode,
      countryCode: site.CountryCode,
      timeZone: site.TimeZone,
      totalLocations,
    },
  };
}

interface SiteLocation {
  id: number;
  name: string;
  description?: string;
  hasClasses: boolean;
  phoneExtension?: string;
  address?: string;
  address2?: string;
  city?: string;
  state?: string;
  postalCode?: string;
  latitude?: number;
  longitude?: number;
  phone?: string;
  imageUrls?: string[];
  amenities?: Array<{
    id: number;
    name: string;
  }>;
}

export async function getLocationsTool(
  client: IMindbodyClient = mindbodyClient,
  cache: SimpleCache = classCache
): Promise<{
  locations: SiteLocation[];
  totalLocations: number;
}> {
  const cacheKey = 'locations';
  let cached = cache.getSiteWide<any>(cacheKey);

  if (!cached) {
    cached = await fetchAllPages<any>(client, '/site/locations', {}, 'Locations');
    cache.setSiteWide(cacheKey, cached, 60);
  }

  const locations = (cached.items ?? cached.Locations ?? []).map((location: any): SiteLocation => ({
    id: location.Id,
    name: location.Name,
    description: location.Description,
    hasClasses: location.HasClasses,
    phoneExtension: location.PhoneExtension,
    address: location.Address,
    address2: location.Address2,
    city: location.City,
    state: location.StateProvCode,
    postalCode: location.PostalCode,
    latitude: location.Latitude,
    longitude: location.Longitude,
    phone: location.Phone,
    imageUrls: location.AdditionalImageURLs,
    amenities: location.Amenities?.map((a: any) => ({
      id: a.Id,
      name: a.Name,
    })),
  }));

  return {
    locations,
    totalLocations: cached.totalResults ?? cached.PaginationResponse?.TotalResults ?? locations.length,
  };
}

export async function getProgramsTool(
  scheduleType?: 'All' | 'Class' | 'Enrollment' | 'Appointment',
  onlineOnly: boolean = false,
  client: IMindbodyClient = mindbodyClient
): Promise<{
  programs: Array<{
    id: number;
    name: string;
    scheduleType: string;
    cancelOffset?: number;
    contentFormats?: string[];
  }>;
  totalPrograms: number;
}> {
  const { items: programRows, totalResults } = await fetchAllPages<any>(
    client,
    '/site/programs',
    {
      ScheduleType: scheduleType || 'All',
      OnlineOnly: onlineOnly,
    },
    'Programs'
  );

  const programs = programRows.map((program: any) => ({
    id: program.Id,
    name: program.Name,
    scheduleType: program.ScheduleType,
    cancelOffset: program.CancelOffset,
    contentFormats: program.ContentFormats,
  }));

  return {
    programs,
    totalPrograms: totalResults || programs.length,
  };
}

export async function getResourcesTool(
  locationIds?: number[],
  programIds?: number[],
  resourceIds?: number[],
  scheduleTypes?: string[],
  includeInactive?: boolean,
  client: IMindbodyClient = mindbodyClient
): Promise<{
  resources: Array<{
    id: number;
    name: string;
  }>;
  totalResources: number;
}> {
  const { items: resourceRows, totalResults } = await fetchAllPages<any>(
    client,
    '/site/resources',
    {
      LocationIds: locationIds,
      ProgramIds: programIds,
      ResourceIds: resourceIds,
      ScheduleTypes: scheduleTypes,
      IncludeInactive: includeInactive,
    },
    'Resources'
  );

  const resources = resourceRows.map((resource: any) => ({
    id: resource.Id,
    name: resource.Name,
  }));

  return {
    resources,
    totalResources: totalResults || resources.length,
  };
}

interface SiteSessionType {
  id: number;
  name: string;
  defaultDuration?: number;
  staffTimeLength?: number;
  resourceRequired?: boolean;
  numDeducted?: number;
  programId: number;
  category?: string;
  categoryId?: number;
  subcategory?: string;
  subcategoryId?: number;
  type: string;
}

export async function getSessionTypesTool(
  programIds?: number[],
  onlineOnly: boolean = false,
  client: IMindbodyClient = mindbodyClient
): Promise<{
  sessionTypes: SiteSessionType[];
  totalSessionTypes: number;
}> {
  const { items: sessionRows, totalResults } = await fetchAllPages<any>(
    client,
    '/site/sessiontypes',
    {
      ProgramIds: programIds,
      OnlineOnly: onlineOnly,
    },
    'SessionTypes'
  );

  const sessionTypes = sessionRows.map((session: any): SiteSessionType => ({
    id: session.Id,
    name: session.Name,
    defaultDuration: session.DefaultTimeLength,
    staffTimeLength: session.StaffTimeLength,
    resourceRequired: session.ResourceRequired,
    numDeducted: session.NumDeducted,
    programId: session.ProgramId,
    category: session.Category,
    categoryId: session.CategoryId,
    subcategory: session.Subcategory,
    subcategoryId: session.SubcategoryId,
    type: session.Type,
  }));

  return {
    sessionTypes,
    totalSessionTypes: totalResults || sessionTypes.length,
  };
}

export async function getStaffTool(
  staffIds?: number[],
  filters?: string[],
  sessionTypeId?: number,
  locationId?: number,
  startDateTime?: string,
  client: IMindbodyClient = mindbodyClient
): Promise<{
  staff: Array<{
    id: number;
    firstName: string;
    lastName: string;
    name: string;
    email?: string;
    mobilePhone?: string;
    homePhone?: string;
    workPhone?: string;
    address?: string;
    city?: string;
    state?: string;
    postalCode?: string;
    country?: string;
    imageUrl?: string;
    bio?: string;
    isMale?: boolean;
    appointmentInstructor?: boolean;
    alwaysAllowDoubleBooking?: boolean;
    independentContractor?: boolean;
    employmentStart?: string;
    employmentEnd?: string;
  }>;
  totalStaff: number;
}> {
  const { items: staffMembers, totalResults } = await fetchAllPages<any>(
    client,
    '/staff/staff',
    {
      StaffIds: staffIds,
      Filters: filters,
      SessionTypeId: sessionTypeId,
      LocationId: locationId,
      StartDateTime: startDateTime,
    },
    'StaffMembers'
  );

  const staff = staffMembers.map((member: any) => ({
    id: member.Id,
    firstName: member.FirstName,
    lastName: member.LastName,
    name: member.Name,
    email: member.Email,
    mobilePhone: member.MobilePhone,
    homePhone: member.HomePhone,
    workPhone: member.WorkPhone,
    address: member.Address,
    city: member.City,
    state: member.State,
    postalCode: member.PostalCode,
    country: member.Country,
    imageUrl: member.ImageUrl,
    bio: member.Bio,
    isMale: member.IsMale,
    appointmentInstructor: member.AppointmentInstructor,
    alwaysAllowDoubleBooking: member.AlwaysAllowDoubleBooking,
    independentContractor: member.IndependentContractor,
    employmentStart: member.EmploymentStart,
    employmentEnd: member.EmploymentEnd,
  }));

  return {
    staff,
    totalStaff: totalResults,
  };
}

export async function getActivationCodeTool(
  client: IMindbodyClient = mindbodyClient
): Promise<{
  activationCode: string;
  activationLink: string;
}> {
  const response = await client.get<any>('/site/activationcode');

  return {
    activationCode: response.ActivationCode,
    activationLink: response.ActivationLink,
  };
}